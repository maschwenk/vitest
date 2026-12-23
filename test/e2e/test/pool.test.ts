import type { SerializedConfig } from 'vitest'
import type { PoolOptions, TestUserConfig } from 'vitest/node'
import { normalize } from 'pathe'
import { assert, describe, expect, test, vi } from 'vitest'
import { ForksPoolWorker } from 'vitest/node'
import { runInlineTests, runVitest, StableTestFileOrderSorter } from '../../test-utils'

describe.each(['forks', 'threads', 'vmThreads', 'vmForks'])('%s', async (pool) => {
  test('resolves top-level pool', async () => {
    const config = await getConfig({ pool })

    expect(config.pool).toBe(pool)
  })

  test("can capture worker's stdout and stderr", async () => {
    const { stdout, stderr } = await runVitest({
      root: './fixtures/pool',
      include: ['write-to-stdout-and-stderr.test.ts'],
      pool,
    })

    expect(stderr).toContain('Worker writing to stderr')
    expect(stdout).toContain('Worker writing to stdout')
    expect(stderr).toContain(
      'MaxListenersExceededWarning: Possible EventEmitter memory leak detected. 3 message listeners added to [TestFixturesCustomEmitter]',
    )
  })
})

test('extended project inherits top-level pool related options', async () => {
  const config = await getConfig(
    {
      projects: [
        {
          extends: true,
          test: { name: 'example' },
        },
      ],
    },
    // project.extends works weirdly with runVitest(). Need to pass it here in cli options instead.
    { pool: 'threads', isolate: false },
  )

  expect(config.pool).toBe('threads')
  expect(config.isolate).toBe(false)
})

test('project level pool options overwrites top-level', async () => {
  const config = await getConfig({
    pool: 'vmForks',
    maxWorkers: 4,
    fileParallelism: true,
    projects: [
      {
        extends: true,
        test: { pool: 'vmThreads', fileParallelism: false },
      },
    ],
  })

  expect(config.pool).toBe('vmThreads')
  expect(config.maxWorkers).toBe(1)
})

test('serialized config includes slowTestThreshold', async () => {
  const config = await getConfig({})

  expect(config.slowTestThreshold).toBe(300)
})

test('isolated single worker pool receives single testfile at once', async () => {
  const files = await getConfig<string[]>(
    {
      maxWorkers: 1,
      isolate: true,
      sequence: { sequencer: StableTestFileOrderSorter },
    },
    { include: ['print-testfiles.test.ts', 'a.test.ts', 'b.test.ts', 'c.test.ts'] },
  )

  expect(files.map(normalizeFilename)).toMatchInlineSnapshot(`
    [
      "<process-cwd>/fixtures/pool/print-testfiles.test.ts",
    ]
  `)
})

test('non-isolated single worker pool receives all testfiles at once', async () => {
  const files = await getConfig<string[]>(
    {
      maxWorkers: 1,
      isolate: false,
      sequence: { sequencer: StableTestFileOrderSorter },
    },
    { include: ['print-testfiles.test.ts', 'a.test.ts', 'b.test.ts', 'c.test.ts'] },
  )

  expect(files.map(normalizeFilename)).toMatchInlineSnapshot(`
    [
      "<process-cwd>/fixtures/pool/a.test.ts",
      "<process-cwd>/fixtures/pool/b.test.ts",
      "<process-cwd>/fixtures/pool/c.test.ts",
      "<process-cwd>/fixtures/pool/print-testfiles.test.ts",
    ]
  `)
})

test('non-isolated happy-dom worker pool receives all testfiles at once', async () => {
  const files = await getConfig<string[]>(
    {
      fileParallelism: false,
      isolate: false,
      environment: 'happy-dom',
      sequence: { sequencer: StableTestFileOrderSorter },
    },
    { include: ['print-testfiles.test.ts', 'a.test.ts', 'b.test.ts', 'c.test.ts'] },
  )

  expect(files.map(normalizeFilename)).toMatchInlineSnapshot(`
    [
      "<process-cwd>/fixtures/pool/a.test.ts",
      "<process-cwd>/fixtures/pool/b.test.ts",
      "<process-cwd>/fixtures/pool/c.test.ts",
      "<process-cwd>/fixtures/pool/print-testfiles.test.ts",
    ]
  `)
})

test('worker start failure should not hang', async () => {
  const stop = vi.fn()

  const { stdout, stderr } = await runVitest({
    root: './fixtures/pool',
    include: ['a.test.ts'],
    pool: {
      name: 'pool-with-crashing-workers',
      // @ts-expect-error -- intentional
      createPoolWorker: () => ({
        start: () => Promise.reject(new Error('Mock')),
        stop,
        on() {},
        off() {},
        send() {},
      }),
    },
  })

  expect(stderr).toContain(
    'Error: [vitest-pool]: Failed to start pool-with-crashing-workers worker for test files',
  )
  expect(stderr).toContain('a.test.ts')
  expect(stderr).toContain('Caused by: Error: Mock')
  expect(stdout).toContain('Errors  1 error')

  expect(stop).toHaveBeenCalled()
})

test('worker stop failure is not reported as a teardown timeout', async () => {
  const teardownTimeout = 100

  const { vitest } = await runVitest({
    root: './fixtures/pool',
    include: ['a.test.ts'],
    teardownTimeout,
    pool: {
      name: 'pool-with-failing-stop',
      // @ts-expect-error -- intentional
      createPoolWorker: () => ({
        start: () => Promise.reject(new Error('Start failure')),
        stop: () => Promise.reject(new Error('Stop failure')),
        on() {},
        off() {},
        send() {},
      }),
    },
  })

  await new Promise((resolve) => setTimeout(resolve, teardownTimeout * 2))

  const errors = vitest.stderr
    .split('\n')
    .filter((line) => line.includes('[vitest-pool]'))
    .map((line) => line.replace(/ for test files \S+/, ' for test files <file>'))

  expect(errors).toMatchInlineSnapshot(`
    [
      "Error: [vitest-pool]: Failed to start pool-with-failing-stop worker for test files <file>",
      "[vitest-pool]: Failed to terminate pool-with-failing-stop worker for test files <file> Error: Stop failure",
    ]
  `)
})

test('worker that fails to start is not re-used', async () => {
  const workerStartups = new Map<number, number>()
  let counter = 0

  class CustomWorkers extends ForksPoolWorker {
    private id = 0
    private starts = 0
    override name = 'custom-forks'

    constructor(options: PoolOptions) {
      super(options)
      this.id = counter++
    }

    override async start() {
      this.starts++
      workerStartups.set(this.id, this.starts)

      await super.start()

      if (this.id === 1) {
        throw new Error('Intentional failure on first worker start')
      }
    }
  }

  const { stderr } = await runVitest({
    root: './fixtures/pool',
    include: ['a.test.ts', 'b.test.ts', 'c.test.ts'],
    maxWorkers: 2,
    isolate: false,
    pool: {
      name: 'custom-forks',
      createPoolWorker: (options) => new CustomWorkers(options),
    },
  })

  // Three workers should each have started just once:
  expect(workerStartups).toMatchInlineSnapshot(`
    Map {
      0 => 1,
      1 => 1,
      2 => 1,
    }
  `)

  const errors = stderr
    .split('\n')
    .filter((line) => /^(Error|Caused by):/.test(line))
    .map((line) => line.replace(/ for test files .+$/, ' for test files <file>.'))

  expect(errors).toMatchInlineSnapshot(`
    [
      "Error: [vitest-pool]: Failed to start custom-forks worker for test files <file>.",
      "Caused by: Error: Intentional failure on first worker start",
    ]
  `)
})

test('limits concurrent stopping workers when stop is slow', async () => {
  let active = 0
  let stopping = 0
  let maxLive = 0
  let maxStopping = 0
  const pendingStops: Array<() => void> = []
  let releaseTimer: ReturnType<typeof setTimeout> | undefined

  const scheduleRelease = () => {
    if (releaseTimer) {
      return
    }
    releaseTimer = setTimeout(() => {
      releaseTimer = undefined
      pendingStops.shift()?.()
      if (active === 0 && pendingStops.length > 0) {
        scheduleRelease()
      }
    }, 80)
  }

  class SlowStopWorkers extends ForksPoolWorker {
    override name = 'slow-stop-forks'

    override async start() {
      active++
      maxLive = Math.max(maxLive, active + stopping)
      await super.start()
    }

    override async stop() {
      active--
      stopping++
      maxStopping = Math.max(maxStopping, stopping)
      maxLive = Math.max(maxLive, active + stopping)

      await new Promise<void>((resolve) => {
        pendingStops.push(resolve)
        if (active === 0) {
          scheduleRelease()
        }
      })

      stopping--
      await super.stop()
    }
  }

  const files = Object.fromEntries(
    Array.from({ length: 6 }, (_, i) => [
      `slow-${i}.test.js`,
      `import { expect, test } from 'vitest'\ntest('ok', () => { expect(${i}).toBe(${i}) })\n`,
    ]),
  )

  try {
    const { stderr, results } = await runInlineTests(files, {
      maxWorkers: 2,
      pool: {
        name: 'slow-stop-forks',
        createPoolWorker: (options) => new SlowStopWorkers(options),
      },
    })

    expect(stderr).toBe('')
    expect(results).toHaveLength(6)
    // With maxWorkers: 2 and maxStopping: 1, at most 3 workers (running + stopping) exist at once.
    expect(maxLive).toBeLessThanOrEqual(3)
    expect(maxStopping).toBeLessThanOrEqual(3)
  } finally {
    if (releaseTimer) {
      clearTimeout(releaseTimer)
    }
    while (pendingStops.length) {
      pendingStops.shift()?.()
    }
  }
})

test('worker whose stop never settles does not stall remaining test files', async () => {
  // Part 1: a single hung worker does not even wait for teardownTimeout.
  {
    let counter = 0
    let releaseHung: (() => void) | undefined
    const startedIds: number[] = []

    class HungFirstStopWorkers extends ForksPoolWorker {
      private id = counter++
      override name = 'hung-first-stop'

      override async start() {
        startedIds.push(this.id)
        if (this.id === 3) {
          releaseHung?.()
        }
        await super.start()
      }

      override async stop() {
        if (this.id === 0) {
          await new Promise<void>((resolve) => {
            releaseHung = resolve
          })
        }
        await super.stop()
      }
    }

    const files = Object.fromEntries(
      Array.from({ length: 4 }, (_, i) => [
        `hung1-${i}.test.js`,
        `import { expect, test } from 'vitest'\ntest('ok', () => { expect(${i}).toBe(${i}) })\n`,
      ]),
    )

    try {
      const { stderr, results } = await runInlineTests(files, {
        maxWorkers: 1,
        teardownTimeout: 5000,
        pool: {
          name: 'hung-first-stop',
          createPoolWorker: (options) => new HungFirstStopWorkers(options),
        },
      })

      expect(stderr).toBe('')
      expect(results).toHaveLength(4)
      expect(startedIds).toEqual([0, 1, 2, 3])
    } finally {
      releaseHung?.()
    }
  }

  // Part 2: even when more than maxStopping workers hang simultaneously,
  // teardownTimeout releases the slot so remaining test files still run.
  {
    let counter = 0
    const releaseHung: Array<() => void> = []
    const startedIds: number[] = []

    class HungTwoStopsWorkers extends ForksPoolWorker {
      private id = counter++
      override name = 'hung-two-stops'

      override async start() {
        startedIds.push(this.id)
        if (this.id === 2) {
          while (releaseHung.length) {
            releaseHung.shift()?.()
          }
        }
        await super.start()
      }

      override async stop() {
        if (this.id < 2) {
          await new Promise<void>((resolve) => {
            releaseHung.push(resolve)
          })
        }
        await super.stop()
      }
    }

    const files = Object.fromEntries(
      Array.from({ length: 3 }, (_, i) => [
        `hung2-${i}.test.js`,
        `import { expect, test } from 'vitest'\ntest('ok', () => { expect(${i}).toBe(${i}) })\n`,
      ]),
    )

    try {
      const { stderr, results } = await runInlineTests(files, {
        maxWorkers: 1,
        teardownTimeout: 100,
        pool: {
          name: 'hung-two-stops',
          createPoolWorker: (options) => new HungTwoStopsWorkers(options),
        },
      })

      expect(results).toHaveLength(3)
      expect(startedIds).toEqual([0, 1, 2])
      expect(stderr).toContain('[vitest-pool]: Timeout terminating hung-two-stops worker')
    } finally {
      while (releaseHung.length) {
        releaseHung.shift()?.()
      }
    }
  }
})

async function getConfig<T = SerializedConfig>(
  options: Partial<TestUserConfig>,
  cliOptions: Partial<TestUserConfig> = {},
): Promise<T> {
  let config: T | undefined

  await runVitest({
    root: './fixtures/pool',
    include: ['print-config.test.ts'],
    $cliOptions: cliOptions,
    onConsoleLog(log) {
      config = JSON.parse(log)
    },
    ...options,
  })

  assert(config)
  return config
}

function normalizeFilename(filename: string) {
  return normalize(filename).replace(normalize(process.cwd()), '<process-cwd>')
}
