import fs from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { distDir, rootDir } from 'vitest/node'

const vitestPkgDir = resolve(import.meta.dirname, '../../../packages/vitest')
const vitestDistDir = resolve(vitestPkgDir, 'dist')

function collectStaticGraph(entry: string) {
  const start = resolve(vitestDistDir, entry)
  const files = new Set<string>()
  const builtins = new Set<string>()
  const externals = new Set<string>()
  const queue = [start]
  let importLines = 0

  const importRe = /^\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/gm

  while (queue.length) {
    const file = queue.pop()!
    if (files.has(file)) {
      continue
    }
    files.add(file)
    const code = fs.readFileSync(file, 'utf8')
    let match: RegExpExecArray | null
    // oxlint-disable-next-line no-cond-assign
    while ((match = importRe.exec(code))) {
      importLines++
      const spec = match[1]
      if (spec.startsWith('.')) {
        const target = resolve(dirname(file), spec)
        if (fs.existsSync(target)) {
          queue.push(target)
        }
      } else if (isBuiltin(spec)) {
        builtins.add(spec)
      } else {
        externals.add(spec)
      }
    }
  }

  return { files, importLines, builtins, externals }
}

describe('worker dist bundle layout', () => {
  it('keeps worker startup chunks and static imports bounded', ({ skip, task }) => {
    skip(task.file.pool !== 'threads', 'run only once inside threads')

    for (const entry of ['workers/forks.js', 'workers/threads.js']) {
      const graph = collectStaticGraph(entry)
      expect(graph.files.size).toBeLessThanOrEqual(14)
      expect(graph.importLines).toBeLessThanOrEqual(65)
      expect(graph.externals.has('es-module-lexer')).toBe(false)
      expect(graph.builtins.has('node:v8')).toBe(false)
    }

    // Dynamic console chunk imported by base workers must stay separate from VM chunks
    const consoleChunks = fs
      .readdirSync(resolve(vitestDistDir, 'chunks'))
      .filter((name) => name.startsWith('console.') && name.endsWith('.js'))
    expect(consoleChunks).toHaveLength(1)
    const consoleGraph = collectStaticGraph(`chunks/${consoleChunks[0]}`)
    expect(consoleGraph.externals.has('es-module-lexer')).toBe(false)
    expect(consoleGraph.builtins.has('node:v8')).toBe(false)

    const runVm = collectStaticGraph('workers/runVmTests.js')
    expect(runVm.files.size).toBeLessThanOrEqual(12)
    expect(runVm.builtins.has('node:vm')).toBe(false)
    expect(runVm.externals.has('@vitest/mocker')).toBe(false)
  })

  it('keeps browser and lightweight entries isolated from worker chunks', ({ skip, task }) => {
    skip(task.file.pool !== 'threads', 'run only once inside threads')

    for (const entry of ['index.js', 'browser.js', 'traces.js']) {
      const graph = collectStaticGraph(entry)
      expect([...graph.builtins]).toEqual([])
    }

    expect(collectStaticGraph('traces.js').files.size).toBe(1)

    const cli = collectStaticGraph('cli.js')
    expect(cli.files.size).toBeLessThanOrEqual(8)
    expect(cli.externals.has('chai')).toBe(false)
    expect(cli.externals.has('vite/module-runner')).toBe(false)

    // Custom environments import `vitest/runtime` before worker state exists,
    // so it must not evaluate `chai`/`createExpect` at module load time.
    const runtime = collectStaticGraph('runtime.js')
    expect(runtime.externals.has('chai')).toBe(false)

    expect(rootDir).toBe(vitestPkgDir)
    expect(distDir).toBe(vitestDistDir)
  })
})
