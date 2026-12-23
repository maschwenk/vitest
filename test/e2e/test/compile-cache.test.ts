import type { TestModule } from 'vitest/node'
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { runInlineTests, runVitestCli } from '../../test-utils'

const fixture = resolve(import.meta.dirname, '../fixtures/compile-cache')
const cacheDir = resolve(fixture, 'node_modules/.cache/compile-cache-test')

function cacheEntries(dir = cacheDir): string[] {
  if (!existsSync(dir)) {
    return []
  }
  return readdirSync(dir, { recursive: true, encoding: 'utf-8' }).filter((file) =>
    statSync(join(dir, file)).isFile(),
  )
}

test('NODE_COMPILE_CACHE redirects the compile cache and the worker persists its graph', async () => {
  rmSync(cacheDir, { recursive: true, force: true })

  // the fixture test asserts that the worker sees this exact NODE_COMPILE_CACHE
  const { exitCode } = await runVitestCli(
    {
      nodeOptions: {
        env: {
          NODE_COMPILE_CACHE: cacheDir,
          EXPECTED_COMPILE_CACHE_DIR: cacheDir,
        },
      },
    },
    'run',
    '--root',
    fixture,
  )

  expect(exitCode).toBe(0)

  // jsdom is only loaded inside the worker, so its modules can reach the
  // cache only through the worker flush — the CLI graph alone is ~150 entries,
  // the worker graph pushes it past 1000
  expect(cacheEntries().length).toBeGreaterThan(300)
})

test('NODE_DISABLE_COMPILE_CACHE wins over NODE_COMPILE_CACHE', async () => {
  rmSync(cacheDir, { recursive: true, force: true })

  const { exitCode } = await runVitestCli(
    {
      nodeOptions: {
        env: {
          NODE_COMPILE_CACHE: cacheDir,
          NODE_DISABLE_COMPILE_CACHE: '1',
        },
      },
    },
    'run',
    '--root',
    fixture,
  )

  expect(exitCode).toBe(0)
  expect(existsSync(cacheDir)).toBe(false)
})

test('the cache is stripped from workers when v8 coverage is enabled', async () => {
  rmSync(cacheDir, { recursive: true, force: true })

  const { exitCode } = await runVitestCli(
    {
      nodeOptions: {
        env: {
          NODE_COMPILE_CACHE: cacheDir,
          EXPECT_COVERAGE_STRIPPED: '1',
        },
      },
    },
    'run',
    '--root',
    fixture,
    '--coverage.enabled',
    '--coverage.provider=v8',
    '--coverage.reporter=text',
  )

  expect(exitCode).toBe(0)

  // the CLI process itself still persists its own graph (Node enabled its
  // cache from the env var at startup, before coverage is known), but the
  // worker's jsdom graph must not reach the cache
  const entries = existsSync(cacheDir) ? cacheEntries() : []
  expect(entries.length).toBeLessThan(300)
})

const probe = `
import { spawnSync } from 'node:child_process'
import module from 'node:module'
import { test } from 'vitest'

test('probe', ({ task }) => {
  const cache = module.getCompileCacheDir() ? 'on' : 'off'
  const variables = [process.env.NODE_COMPILE_CACHE, process.env.VITEST_INTERNAL_COMPILE_CACHE].filter(Boolean)
  const child = spawnSync(
    process.execPath,
    ['-e', 'process.stdout.write(String([process.env.NODE_COMPILE_CACHE, process.env.VITEST_INTERNAL_COMPILE_CACHE].filter(Boolean).length))'],
    { encoding: 'utf8' },
  )
  task.meta.probe = 'cache ' + cache + ', variables ' + variables.length + ', child ' + child.stdout
})
`

function probeFiles(count: number, prefix = 'probe') {
  return Object.fromEntries(
    Array.from({ length: count }, (_, i) => [`${prefix}-${i}.test.js`, probe]),
  )
}

function probeResults(modules: readonly TestModule[]) {
  const results = modules.flatMap((module) =>
    Array.from(module.children.allTests(), (test) => (test.meta() as { probe?: string }).probe),
  )
  return [...new Set(results)]
}

async function rerunFirstProbe(result: Awaited<ReturnType<typeof runInlineTests>>) {
  const file = result.fs.resolveFile('probe-0.test.js')
  const { testModules } = await result.ctx!.runTestSpecifications(
    result.ctx!.getModuleSpecifications(file),
  )
  return probeResults(testModules.filter((module) => module.moduleId === file))
}

// the shared cache is used only on Linux
const cacheWithTenFiles = process.platform === 'linux' ? 'cache on' : 'cache off'

test.for([
  ['forks', 10, `${cacheWithTenFiles}, variables 0, child 0`],
  ['forks', 9, 'cache off, variables 0, child 0'],
  ['threads', 10, `${cacheWithTenFiles}, variables 0, child 0`],
  ['threads', 9, 'cache off, variables 0, child 0'],
] as const)(
  '%s: %i test files with maxWorkers 1 in watch mode: %s',
  async ([pool, count, expected]) => {
    const result = await runInlineTests(probeFiles(count), {
      pool,
      maxWorkers: 1,
      watch: true,
    })

    expect(result.stderr).toBe('')
    expect(probeResults(result.results)).toEqual([expected])

    const projectCompileCacheDir = join(result.ctx!.getRootProject().tmpDir, 'compile-cache')
    if (process.platform === 'linux' && count >= 10) {
      expect(cacheEntries(projectCompileCacheDir).length).toBeGreaterThan(0)
    } else {
      expect(existsSync(projectCompileCacheDir)).toBe(false)
    }

    // a rerun of one file uses the cache only if the previous run created it
    expect(await rerunFirstProbe(result)).toEqual([expected])

    await result.ctx!.close()
    expect(existsSync(projectCompileCacheDir)).toBe(false)
  },
)

test('type checking in the same project keeps the shared compile cache', async () => {
  vi.stubEnv('VITEST_DISABLE_EXPERIMENTAL_LOG', '1')
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  const { stderr, results } = await runInlineTests(
    {
      ...probeFiles(10),
      'types.test-d.ts': `
import { expectTypeOf, test } from 'vitest'

test('types', () => {
  expectTypeOf(1).toBeNumber()
})
`,
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: 'esnext',
          module: 'esnext',
          moduleResolution: 'bundler',
          skipLibCheck: true,
        },
        include: ['./*.test-d.ts'],
      }),
    },
    { pool: 'forks', maxWorkers: 1, typecheck: { enabled: true } },
  )

  expect(stderr).toBe('')
  const probes = results.filter((module) => module.moduleId.endsWith('.test.js'))
  expect(probeResults(probes)).toEqual([`${cacheWithTenFiles}, variables 0, child 0`])
})

test.for([
  ['forks + isolate: false', { pool: 'forks' as const, isolate: false }],
  ['threads + isolate: false', { pool: 'threads' as const, isolate: false }],
  [
    'forks + NODE_DISABLE_COMPILE_CACHE',
    { pool: 'forks' as const, env: { NODE_DISABLE_COMPILE_CACHE: '1' } },
  ],
  ['vmThreads', { pool: 'vmThreads' as const }],
] as const)('%s keeps the shared compile cache off', async ([, config]) => {
  const { stderr, results } = await runInlineTests(probeFiles(10), {
    maxWorkers: 1,
    ...config,
  })

  expect(stderr).toBe('')
  expect(probeResults(results)).toEqual(['cache off, variables 0, child 0'])
})

test('user NODE_COMPILE_CACHE wins over temporary cache in threads', async () => {
  const userCacheDir = resolve(fixture, 'node_modules/.cache/compile-cache-threads-user')
  rmSync(userCacheDir, { recursive: true, force: true })
  vi.stubEnv('NODE_COMPILE_CACHE', userCacheDir)
  onTestFinished(() => {
    vi.unstubAllEnvs()
    rmSync(userCacheDir, { recursive: true, force: true })
  })

  const { stderr, results } = await runInlineTests(
    Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [
        `user-${i}.test.js`,
        `
import module from 'node:module'
import { dirname } from 'node:path'
import { expect, test } from 'vitest'

test('uses user dir', () => {
  expect(process.env.NODE_COMPILE_CACHE).toBe(${JSON.stringify(userCacheDir)})
  expect(process.env.VITEST_INTERNAL_COMPILE_CACHE).toBeUndefined()
  expect(dirname(module.getCompileCacheDir() || '')).toBe(${JSON.stringify(userCacheDir)})
})
`,
      ]),
    ),
    {
      pool: 'threads',
      maxWorkers: 1,
    },
  )

  expect(stderr).toBe('')
  expect(results).toHaveLength(10)
  expect(cacheEntries(userCacheDir).length).toBeGreaterThan(0)
})

test('mixed forks, threads, and vmThreads projects enable the cache independently', async () => {
  const { stderr, results } = await runInlineTests(
    {
      ...probeFiles(10, 'forks-many'),
      ...probeFiles(10, 'threads-many'),
      ...probeFiles(9, 'threads-few'),
      ...probeFiles(10, 'vm-many'),
    },
    {
      maxWorkers: 1,
      projects: [
        { test: { name: 'forks-many', pool: 'forks', include: ['forks-many-*.test.js'] } },
        { test: { name: 'threads-many', pool: 'threads', include: ['threads-many-*.test.js'] } },
        { test: { name: 'threads-few', pool: 'threads', include: ['threads-few-*.test.js'] } },
        { test: { name: 'vm-many', pool: 'vmThreads', include: ['vm-many-*.test.js'] } },
      ],
    },
  )

  expect(stderr).toBe('')
  const byProject = (name: string) =>
    probeResults(results.filter((module) => module.project.name === name))

  expect(byProject('forks-many')).toEqual([`${cacheWithTenFiles}, variables 0, child 0`])
  expect(byProject('threads-many')).toEqual([`${cacheWithTenFiles}, variables 0, child 0`])
  expect(byProject('threads-few')).toEqual(['cache off, variables 0, child 0'])
  expect(byProject('vm-many')).toEqual(['cache off, variables 0, child 0'])
})

test('pending rejection in threads does not fail the run while the compile cache is written', async () => {
  const userCacheDir = resolve(fixture, 'node_modules/.cache/compile-cache-threads-pending')
  rmSync(userCacheDir, { recursive: true, force: true })
  vi.stubEnv('NODE_COMPILE_CACHE', userCacheDir)
  onTestFinished(() => {
    vi.unstubAllEnvs()
    rmSync(userCacheDir, { recursive: true, force: true })
  })

  const { exitCode, stderr, results } = await runInlineTests(
    {
      'a-pending.test.js': `
import { createRequire } from 'node:module'
import { expect, test, vi } from 'vitest'

test('leaves a pending waitFor', () => {
  const mod = createRequire(import.meta.url)('node:module')
  const originalFlush = mod.flushCompileCache
  if (originalFlush) {
    mod.flushCompileCache = () => {
      const end = performance.now() + 200
      while (performance.now() < end) {}
      return originalFlush.call(mod)
    }
  }
  void vi.waitFor(() => {
    throw new Error('late rejection during compile cache flush')
  }, { timeout: 50, interval: 10 })
  expect(1).toBe(1)
})
`,
      'b-keep-open.test.js': `
import { expect, test } from 'vitest'

test('runs after the first file', async () => {
  await new Promise((resolve) => setTimeout(resolve, 250))
  expect(1).toBe(1)
})
`,
    },
    {
      pool: 'threads',
      maxWorkers: 1,
    },
  )

  expect(stderr).toBe('')
  expect(exitCode).toBe(0)
  expect(results).toHaveLength(2)
  expect(cacheEntries(userCacheDir).length).toBeGreaterThan(0)
})
