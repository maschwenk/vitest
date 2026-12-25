// Linux only. Runs 300 test files with 4 forks workers under disk load, with and without the compile cache.
import { spawn } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

if (process.platform !== 'linux') {
  console.error('the compile cache is only on by default on linux')
  process.exit(1)
}

const children = new Set()

function cleanup() {
  for (const child of children) {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {}
  }
  rmSync('load', { recursive: true, force: true, maxRetries: 5 })
  rmSync('tmp', { recursive: true, force: true, maxRetries: 5 })
}

process.on('exit', cleanup)
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => process.exit(1))
}

function start(command, args, options) {
  const child = spawn(command, args, { detached: true, ...options })
  children.add(child)
  return child
}

function read(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

function sampleWorkers() {
  const pids = readdirSync('/proc').filter(
    (pid) => /^\d+$/.test(pid) && read(`/proc/${pid}/cmdline`).includes(resolve('node_modules/vitest/dist/workers/forks')),
  )
  const kb = pids.map((pid) => Number(read(`/proc/${pid}/smaps_rollup`).match(/^Pss:\s+(\d+)/m)?.[1] ?? 0))
  return { workers: pids.length, gb: kb.reduce((a, b) => a + b, 0) / 1024 / 1024 }
}

async function run(name, env) {
  rmSync('node_modules/.vitest-cache', { recursive: true, force: true })
  mkdirSync('load', { recursive: true })
  mkdirSync('tmp', { recursive: true })
  const load = 'while :; do for i in 1 2 3 4; do dd if=/dev/zero of=load/$i bs=1M count=1000 conv=fsync & done; wait; done'
  start('bash', ['-c', load], { stdio: 'ignore' })
  await new Promise((resolve) => setTimeout(resolve, 5000))

  const { NODE_COMPILE_CACHE, NODE_DISABLE_COMPILE_CACHE, ...inherited } = process.env
  const begin = Date.now()
  const vitest = start(process.execPath, ['node_modules/vitest/vitest.mjs', 'run'], {
    // put the compile cache on the same disk as dd
    env: { ...inherited, TMPDIR: resolve('tmp'), ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  vitest.stdout.on('data', (data) => (output += data))
  vitest.stderr.on('data', (data) => (output += data))
  const peak = { workers: 0, gb: 0 }
  const timer = setInterval(() => {
    const now = sampleWorkers()
    peak.workers = Math.max(peak.workers, now.workers)
    peak.gb = Math.max(peak.gb, now.gb)
  }, 200)
  const code = await new Promise((resolve) => vitest.on('exit', resolve))
  const seconds = (Date.now() - begin) / 1000
  clearInterval(timer)
  cleanup()
  children.clear()

  const timeouts = output.match(/Timeout terminating/g)?.length ?? 0
  console.log(
    `${name}: ${seconds.toFixed(1)} s, exit ${code}, peak ${peak.workers} workers, ` +
      `${peak.gb.toFixed(1)} GB, ${timeouts} "Timeout terminating"`,
  )
}

rmSync('tests', { recursive: true, force: true })
mkdirSync('tests')
for (let i = 0; i < 300; i++) {
  writeFileSync(`tests/${i}.test.js`, `import { test } from 'vitest'\ntest('passes', () => {})\n`)
}

await run('default', {})
await run('NODE_DISABLE_COMPILE_CACHE=1', { NODE_DISABLE_COMPILE_CACHE: '1' })
