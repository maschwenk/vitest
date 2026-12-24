#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'

const DEFAULT_VITEST_REPO = 'https://github.com/vitest-dev/vitest.git'

// Pinned public projects for reproducible A/B Vitest benchmarks.
// nativePool records what the project's own Vitest config selects when --pool is not passed.
const PROJECTS = {
  zod: {
    repo: 'https://github.com/colinhacks/zod.git',
    sha: 'e330964',
    pm: 'pnpm',
    nativePool: 'forks',
    note: 'Node environment, ~197 test files (Vitest default pool = forks)',
    prepareProject(dir) {
      unpinPackageManager(dir, 'pnpm')
      const pkgPath = join(dir, 'package.json')
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
      if (pkg.scripts?.prepare) delete pkg.scripts.prepare
      writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
      writeFileSync(
        join(dir, 'pnpm-workspace.yaml'),
        'packages:\n  - packages/zod\nstrictStorePkgContentCheck: false\nstrictDepBuilds: false\n',
      )
    },
    vitestArgs: ['packages/zod/src/', '--config', 'vitest.root.mjs', '--typecheck.enabled=false'],
  },
  vueuse: {
    repo: 'https://github.com/vueuse/vueuse.git',
    sha: '51bd204',
    pm: 'pnpm',
    nativePool: 'forks',
    note: 'jsdom environment, ~132 test files (Vitest default pool = forks)',
    env: { TZ: 'UTC-1' },
    vitestArgs: ['--project', 'unit', '--coverage.enabled=false'],
  },
  'vue-core': {
    repo: 'https://github.com/vuejs/core.git',
    sha: '82ff518935300ae62411c7c9e89ebb648ee3b61f',
    pm: 'pnpm',
    nativePool: 'threads',
    note: 'Native pool: threads in vitest.config.ts (unit + unit-jsdom, ~195 files)',
    vitestArgs: ['--project', 'unit', '--project', 'unit-jsdom'],
  },
  medplum: {
    repo: 'https://github.com/medplum/medplum.git',
    sha: '85423ea0a42e199a6f04e9158559cf8c6f4af6fa',
    pm: 'npm',
    nativePool: 'threads',
    note: 'Native pool: threads in packages/core/vite.config.ts (jsdom, 81 files)',
    cwd: 'packages/core',
    vitestArgs: ['--project', '@medplum/core'],
  },
  vuetify: {
    repo: 'https://github.com/vuetifyjs/vuetify.git',
    sha: 'f607e153ab06201e2f856c64e5413737bef9aba6',
    pm: 'pnpm',
    nativePool: 'forks',
    note: 'jsdom environment, ~81 unit test files (Vitest default pool = forks)',
    cwd: 'packages/vuetify',
    vitestArgs: ['--project', 'unit'],
  },
  formbricks: {
    repo: 'https://github.com/formbricks/formbricks.git',
    sha: '6fa661f909cd415a33710fdefb5af78097fd0672',
    pm: 'pnpm',
    nativePool: 'forks',
    note: 'apps/web unit + components + rsc (~1,483 files, node + jsdom)',
    cwd: 'apps/web',
    prepareProject(dir) {
      unpinPackageManager(dir, 'pnpm')
    },
    postInstall(dir, env) {
      if (existsSync(join(dir, 'scripts/setup-dev-env.sh'))) {
        run('bash', ['scripts/setup-dev-env.sh'], { cwd: dir, env })
      } else if (existsSync(join(dir, '.env.example')) && !existsSync(join(dir, '.env'))) {
        cpSync(join(dir, '.env.example'), join(dir, '.env'))
      }
      const envPath = join(dir, '.env')
      if (existsSync(envPath)) {
        const text = readFileSync(envPath, 'utf8').replace(/^REDIS_URL=.*$/gm, 'REDIS_URL=')
        writeFileSync(envPath, text)
      }
      run(
        'pnpm',
        [
          'exec',
          'turbo',
          'run',
          'build',
          '--filter=@formbricks/ai',
          '--filter=@formbricks/logger',
          '--filter=@formbricks/database',
          '--filter=@formbricks/storage',
          '--filter=@formbricks/cache',
          '--filter=@formbricks/jobs',
          '--filter=@formbricks/surveys',
          '--filter=@formbricks/redis-config',
        ],
        { cwd: dir, env },
      )
    },
    vitestArgs: [],
  },
  kliveide: {
    repo: 'https://github.com/dotneteer/kliveide.git',
    sha: '3296ae2a79c20d0ffe3600243bb013bce8745cc7',
    pm: 'npm',
    nativePool: 'forks',
    note: 'unit projects node + jsdom (~1,108 files)',
    vitestArgs: ['--config', 'build/vitest.config.ts', '--project=node', '--project=jsdom'],
  },
  competition: {
    repo: 'https://github.com/ubugeeei-reproductions/js-test-runner-competition.git',
    sha: 'fb868f3754aecfa995d252e78992f6331d6617e5',
    pm: 'pnpm',
    nativePool: 'forks',
    note: 'happy-dom, 500 test files (fixture/tests/nomock)',
    env: { REPRO_ENV: 'happy-dom' },
    vitestArgs: ['fixture/tests/nomock'],
  },
  'nuxt-ui': {
    repo: 'https://github.com/nuxt/ui.git',
    sha: 'e60f9a066a297b16790b2682d44feb94decb4dcf',
    pm: 'pnpm',
    nativePool: 'forks',
    note: 'happy-dom, --project vue',
    postInstall(dir, env) {
      run('pnpm', ['exec', 'nuxt-module-build', 'prepare'], { cwd: dir, env })
    },
    vitestArgs: ['--project', 'vue'],
  },
  pinia: {
    repo: 'https://github.com/vuejs/pinia.git',
    sha: '8eba58fea52e91cb21cf2b7b4427e397153feae1',
    pm: 'pnpm',
    nativePool: 'forks',
    note: 'happy-dom, small suite (~34 files; tests below-threshold / no-change behavior)',
    postInstall(dir, env) {
      run('pnpm', ['run', '-r', 'dev:prepare'], { cwd: dir, env })
    },
    vitestArgs: ['--no-typecheck', '--coverage.enabled=false'],
  },
}

function usage() {
  console.log(`Usage:
  node bench.mjs --base <ref> --candidate <ref> --project <name> [options]

Required:
  --base <ref|url#ref|dir>       Base Vitest git ref (default repo: vitest-dev/vitest)
  --candidate <ref|url#ref|dir>  Candidate Vitest git ref (supports fork URLs via url#ref)
  --project <name>               Pinned public project (use --list-projects to see all)

Options:
  --base-repo <url>              Override git repo URL for --base
  --candidate-repo <url>         Override git repo URL for --candidate
  --pool <name>                  default | threads | forks | vmThreads (default: default)
  --workers <N|default>          Worker count passed as --maxWorkers (default: default)
  --pairs <N>                    Number of alternating pairs (default: 7)
  --fs-cache <cold|warm|off>     Vitest fsModuleCache mode (default: cold)
  --compile-cache <default|off>  Host compile cache env mode (default: default)
  --work-dir <dir>               Scratch directory for builds and clones (default: $TMPDIR/vitest-bench)
  --json-out <file>              Also write raw JSON report to this file
  --extra-arg <arg>              Extra CLI arg passed to Vitest (repeatable)
  --timeout <sec>                Per-run timeout in seconds (default: 600)
  --clean                        Re-clone and reinstall the project from scratch
  --list-projects                List built-in pinned projects and exit
  --help                         Show this help`)
}

function parseArgs(argv) {
  const opts = {
    base: null,
    candidate: null,
    baseRepo: null,
    candidateRepo: null,
    project: null,
    pool: 'default',
    workers: 'default',
    pairs: 7,
    fsCache: 'cold',
    compileCache: 'default',
    workDir: join(os.tmpdir(), 'vitest-bench'),
    jsonOut: null,
    extraArgs: [],
    timeout: 600,
    clean: false,
    listProjects: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`)
      return argv[++i]
    }
    if (arg === '--help' || arg === '-h') {
      usage()
      process.exit(0)
    } else if (arg === '--list-projects') opts.listProjects = true
    else if (arg === '--clean') opts.clean = true
    else if (arg === '--base') opts.base = next()
    else if (arg === '--candidate') opts.candidate = next()
    else if (arg === '--base-repo') opts.baseRepo = next()
    else if (arg === '--candidate-repo') opts.candidateRepo = next()
    else if (arg === '--project') opts.project = next()
    else if (arg === '--pool') opts.pool = next()
    else if (arg === '--workers') opts.workers = next()
    else if (arg === '--pairs') opts.pairs = Number(next())
    else if (arg === '--fs-cache') opts.fsCache = next()
    else if (arg === '--compile-cache') opts.compileCache = next()
    else if (arg === '--work-dir') opts.workDir = resolve(next())
    else if (arg === '--json-out') opts.jsonOut = resolve(next())
    else if (arg === '--extra-arg') opts.extraArgs.push(next())
    else if (arg === '--timeout') opts.timeout = Number(next())
    else throw new Error(`Unknown option: ${arg}`)
  }
  return opts
}

function parseRefSpec(spec, repoOverride) {
  if (repoOverride) return { repo: repoOverride, ref: spec }
  const hashIdx = spec.indexOf('#')
  if (hashIdx !== -1) {
    return { repo: spec.slice(0, hashIdx), ref: spec.slice(hashIdx + 1) }
  }
  if (existsSync(spec) && existsSync(join(spec, '.git'))) {
    return { repo: resolve(spec), ref: 'HEAD' }
  }
  return { repo: DEFAULT_VITEST_REPO, ref: spec }
}

function baseInstallEnv() {
  return {
    ...process.env,
    CI: 'true',
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    COREPACK_ENABLE_PROJECT_SPEC: '0',
    COREPACK_ENABLE_STRICT: '0',
    PUPPETEER_SKIP_DOWNLOAD: '1',
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1',
    CYPRESS_INSTALL_BINARY: '0',
    HUSKY: '0',
    NX_DAEMON: 'false',
  }
}

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    stdio: opts.capture ? ['ignore', 'pipe', 'pipe'] : ['ignore', process.stderr, process.stderr],
    ...opts,
  })
  if (res.error) throw res.error
  if (res.status !== 0) {
    const detail = opts.capture ? `\n${res.stdout || ''}\n${res.stderr || ''}` : ''
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(' ')}${detail}`)
  }
  return res.stdout ?? ''
}

function sha256(s) {
  return createHash('sha256').update(s).digest('hex').slice(0, 12)
}

function unpinPackageManager(dir, pm) {
  const pkgPath = join(dir, 'package.json')
  if (!existsSync(pkgPath)) return
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  delete pkg.devEngines
  if (pm === 'pnpm') {
    const ver = run('pnpm', ['--version'], { capture: true, env: baseInstallEnv() }).trim()
    pkg.packageManager = `pnpm@${ver}`
  } else {
    delete pkg.packageManager
  }
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
}

function resolveAndBuildVitest(spec, workDir) {
  const reposDir = join(workDir, 'vitest-repos')
  const buildsDir = join(workDir, 'vitest-builds')
  mkdirSync(reposDir, { recursive: true })
  mkdirSync(buildsDir, { recursive: true })

  const repoKey = sha256(spec.repo)
  const mirrorDir = join(reposDir, repoKey)

  if (!existsSync(mirrorDir)) {
    console.error(`[vitest] cloning ${spec.repo}...`)
    const cloneArgs = existsSync(spec.repo)
      ? ['clone', '--bare', spec.repo, mirrorDir]
      : ['clone', '--bare', '--filter=blob:none', spec.repo, mirrorDir]
    run('git', cloneArgs)
  }

  console.error(`[vitest] resolving ${spec.ref} from ${spec.repo}...`)
  let sha = null
  const isHexSha = /^[0-9a-f]{7,40}$/i.test(spec.ref)
  if (isHexSha) {
    const check = spawnSync('git', ['-C', mirrorDir, 'rev-parse', '--verify', `${spec.ref}^{commit}`], {
      encoding: 'utf8',
    })
    if (check.status === 0) {
      sha = check.stdout.trim()
    }
  }
  if (!sha) {
    const fetchRes = spawnSync('git', ['-C', mirrorDir, 'fetch', '--force', spec.repo, spec.ref], {
      encoding: 'utf8',
      stdio: ['ignore', 'inherit', 'inherit'],
    })
    if (fetchRes.status === 0) {
      sha = run('git', ['-C', mirrorDir, 'rev-parse', 'FETCH_HEAD^{commit}'], {
        capture: true,
      }).trim()
    } else {
      // Short SHAs cannot be fetched by ref directly on GitHub; update all refs and resolve locally.
      run('git', ['-C', mirrorDir, 'fetch', '--force', spec.repo, '+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*'])
      sha = run('git', ['-C', mirrorDir, 'rev-parse', '--verify', `${spec.ref}^{commit}`], {
        capture: true,
      }).trim()
    }
  }
  const buildDir = join(buildsDir, sha)
  const manifestPath = join(buildDir, 'tarballs', 'manifest.json')

  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    console.error(`[vitest] reusing built ${sha.slice(0, 10)} (v${manifest.version})`)
    return { ...manifest, sha, buildDir }
  }

  const srcDir = join(buildDir, 'src')
  const tarballsDir = join(buildDir, 'tarballs')
  rmSync(buildDir, { recursive: true, force: true })
  mkdirSync(srcDir, { recursive: true })
  mkdirSync(tarballsDir, { recursive: true })

  console.error(`[vitest] checking out ${sha.slice(0, 10)}...`)
  run('git', ['-C', mirrorDir, 'worktree', 'prune'])
  run('git', ['-C', mirrorDir, 'worktree', 'add', '--force', '--detach', srcDir, sha])

  const env = baseInstallEnv()
  console.error(`[vitest] installing dependencies for ${sha.slice(0, 10)}...`)
  run('pnpm', ['install', '--frozen-lockfile'], { cwd: srcDir, env })

  console.error(`[vitest] building packages for ${sha.slice(0, 10)}...`)
  run('pnpm', ['run', 'build'], { cwd: srcDir, env })

  console.error(`[vitest] packing workspace packages for ${sha.slice(0, 10)}...`)
  const packagesDir = join(srcDir, 'packages')
  const packages = {}
  let vitestVersion = null

  for (const entry of readdirSync(packagesDir)) {
    const pkgDir = join(packagesDir, entry)
    const pkgJsonPath = join(pkgDir, 'package.json')
    if (!existsSync(pkgJsonPath)) continue
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
    if (pkg.private || !pkg.name) continue
    if (pkg.name === 'vitest') vitestVersion = pkg.version

    const packOut = run('pnpm', ['pack', '--pack-destination', tarballsDir], {
      cwd: pkgDir,
      env,
      capture: true,
    })
    const lines = packOut
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.endsWith('.tgz'))
    const tgzPath = lines.at(-1)
    if (!tgzPath || !existsSync(tgzPath)) {
      throw new Error(`pnpm pack did not produce a .tgz for ${pkg.name}: ${packOut}`)
    }
    packages[pkg.name] = { version: pkg.version, tarball: tgzPath }
  }

  if (!packages.vitest) throw new Error('Failed to pack vitest package')
  const manifest = { sha, version: vitestVersion, packages }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  console.error(
    `[vitest] packed ${Object.keys(packages).length} packages for ${sha.slice(0, 10)} (v${vitestVersion})`,
  )
  return { ...manifest, buildDir }
}

function applyPnpmOverrides(projectDir, build) {
  unpinPackageManager(projectDir, 'pnpm')
  const overrides = {}
  for (const [name, info] of Object.entries(build.packages)) {
    overrides[name] = `file:${info.tarball}`
  }

  const wsPath = join(projectDir, 'pnpm-workspace.yaml')
  if (existsSync(wsPath)) {
    let ws = readFileSync(wsPath, 'utf8')
    // Remove minimumReleaseAge restrictions and allow unused patches when overriding Vitest version
    ws = ws.replace(/^minimumReleaseAge:.*\n/gm, '')
    ws = ws.replace(/^[ \t]+['"]?(?:vitest|@vitest\/[^'":\s]+)(?:@[^'":\s]+)?['"]?:[ \t]*patches\/.*$\n?/gm, '')
    // Merge into top-level overrides: block or append one (keep catalog entries as valid semver)
    const overrideLines = Object.entries(overrides)
      .map(([k, v]) => `  '${k}': '${v}'`)
      .join('\n')
    if (/^overrides:\s*$/m.test(ws)) {
      // Remove existing vitest / @vitest/* lines inside overrides and insert ours right after `overrides:`
      ws = ws.replace(/^overrides:\s*\n/m, `overrides:\n${overrideLines}\n`)
    } else {
      ws = `${ws.trimEnd()}\n\noverrides:\n${overrideLines}\n`
    }
    writeFileSync(wsPath, ws)
  } else {
    const pkgPath = join(projectDir, 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    pkg.pnpm = pkg.pnpm || {}
    pkg.pnpm.overrides = { ...(pkg.pnpm.overrides || {}), ...overrides }
    if (pkg.pnpm.patchedDependencies) {
      for (const k of Object.keys(pkg.pnpm.patchedDependencies)) {
        if (k === 'vitest' || k.startsWith('vitest@') || k.startsWith('@vitest/')) {
          delete pkg.pnpm.patchedDependencies[k]
        }
      }
    }
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
  }

  // Also ensure root package.json doesn't conflict with overrides if it lists pnpm.overrides alongside pnpm-workspace.yaml
  const rootPkgPath = join(projectDir, 'package.json')
  if (existsSync(wsPath) && existsSync(rootPkgPath)) {
    const pkg = JSON.parse(readFileSync(rootPkgPath, 'utf8'))
    if (pkg.pnpm?.overrides) {
      delete pkg.pnpm.overrides
      writeFileSync(rootPkgPath, JSON.stringify(pkg, null, 2) + '\n')
    }
  }
}

function applyNpmOverrides(projectDir, build) {
  unpinPackageManager(projectDir)
  const pkgPath = join(projectDir, 'package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  pkg.overrides = pkg.overrides || {}
  for (const [name, info] of Object.entries(build.packages)) {
    pkg.overrides[name] = `file:${info.tarball}`
    if (pkg.devDependencies?.[name]) pkg.devDependencies[name] = `file:${info.tarball}`
    if (pkg.dependencies?.[name]) pkg.dependencies[name] = `file:${info.tarball}`
  }
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
}

function findInstalledVitestDirs(rootDir, pkgNames) {
  const found = []
  const seenReal = new Set()

  function inspectNodeModules(nmDir) {
    if (!existsSync(nmDir)) return
    // Direct package: node_modules/vitest
    const vitestDir = join(nmDir, 'vitest')
    if (existsSync(vitestDir) && !lstatSync(vitestDir).isSymbolicLink()) {
      found.push({ name: 'vitest', dir: vitestDir })
    }
    // Scoped @vitest/*
    const scopeDir = join(nmDir, '@vitest')
    if (existsSync(scopeDir) && !lstatSync(scopeDir).isSymbolicLink()) {
      for (const sub of readdirSync(scopeDir)) {
        const fullName = `@vitest/${sub}`
        if (!pkgNames.has(fullName)) continue
        const target = join(scopeDir, sub)
        if (!lstatSync(target).isSymbolicLink()) {
          found.push({ name: fullName, dir: target })
        }
      }
    }
    // pnpm virtual store: node_modules/.pnpm/*/node_modules/...
    const pnpmDir = join(nmDir, '.pnpm')
    if (existsSync(pnpmDir)) {
      for (const entry of readdirSync(pnpmDir)) {
        if (!entry.startsWith('vitest@') && !entry.startsWith('@vitest+')) continue
        const innerNm = join(pnpmDir, entry, 'node_modules')
        if (existsSync(innerNm)) inspectNodeModules(innerNm)
      }
    }
  }

  // Walk root and workspace package directories (up to depth 3) for node_modules
  function walk(dir, depth) {
    if (depth > 3) return
    const nm = join(dir, 'node_modules')
    if (existsSync(nm) && !lstatSync(nm).isSymbolicLink()) {
      inspectNodeModules(nm)
    }
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === '.git' || entry.startsWith('.')) continue
      const child = join(dir, entry)
      try {
        if (lstatSync(child).isDirectory()) walk(child, depth + 1)
      } catch {}
    }
  }

  walk(rootDir, 0)
  return found.filter((item) => {
    if (seenReal.has(item.dir)) return false
    seenReal.add(item.dir)
    return true
  })
}

function swapVitestPackages(projectDir, build) {
  const pkgNames = new Set(Object.keys(build.packages))
  const targets = findInstalledVitestDirs(projectDir, pkgNames)
  if (targets.length === 0) {
    throw new Error(`No installed vitest packages found under ${projectDir}`)
  }
  for (const { name, dir } of targets) {
    const info = build.packages[name]
    if (!info) continue
    // Preserve nested node_modules if npm placed one inside this package dir
    const nestedNm = join(dir, 'node_modules')
    const savedNm = `${dir}.__saved_nm`
    const hasNested = existsSync(nestedNm)
    if (hasNested) renameSync(nestedNm, savedNm)
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    run('tar', ['-xzf', info.tarball, '--strip-components=1', '-C', dir])
    if (hasNested) renameSync(savedNm, nestedNm)
  }
  return targets.length
}

function resolveVitestBin(armDir, subCwd) {
  const candidates = [
    subCwd ? join(armDir, subCwd, 'node_modules/vitest/vitest.mjs') : null,
    join(armDir, 'node_modules/vitest/vitest.mjs'),
  ].filter(Boolean)
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  throw new Error(`Could not find vitest.mjs in ${armDir} (checked: ${candidates.join(', ')})`)
}

function prepareProjectArms(projectName, proj, baseBuild, candBuild, workDir, clean) {
  const key = `${projectName}-${proj.sha.slice(0, 10)}-${baseBuild.sha.slice(0, 8)}-${candBuild.sha.slice(0, 8)}`
  const projRoot = join(workDir, 'projects', key)
  const armA = join(projRoot, 'arm-a')
  const armB = join(projRoot, 'arm-b')
  const readyPath = join(projRoot, '.ready')

  if (!clean && existsSync(readyPath) && existsSync(armA) && existsSync(armB)) {
    console.error(`[project] reusing prepared arms for ${projectName} at ${projRoot}`)
    return { armA, armB }
  }

  rmSync(projRoot, { recursive: true, force: true })
  mkdirSync(projRoot, { recursive: true })

  console.error(`[project] cloning ${proj.repo} @ ${proj.sha}...`)
  run('git', ['clone', '--filter=blob:none', proj.repo, armA])
  run('git', ['-C', armA, 'checkout', '--detach', proj.sha])

  if (proj.prepareProject) {
    proj.prepareProject(armA)
  }

  const env = baseInstallEnv()
  if (proj.pm === 'pnpm') {
    applyPnpmOverrides(armA, baseBuild)
    console.error(`[project] installing ${projectName} with pnpm (vitest ${baseBuild.sha.slice(0, 10)})...`)
    run(
      'pnpm',
      ['install', '--no-frozen-lockfile', '--config.allowUnusedPatches=true', '--config.strictDepBuilds=false'],
      { cwd: armA, env },
    )
  } else {
    applyNpmOverrides(armA, baseBuild)
    console.error(`[project] installing ${projectName} with npm (vitest ${baseBuild.sha.slice(0, 10)})...`)
    const npmRes = spawnSync('npm', ['install', '--no-audit', '--no-fund'], {
      cwd: armA,
      env,
      stdio: ['ignore', process.stderr, process.stderr],
    })
    if (npmRes.status !== 0) {
      run('npm', ['install', '--no-audit', '--no-fund', '--legacy-peer-deps'], { cwd: armA, env })
    }
  }

  if (proj.postInstall) {
    console.error(`[project] running post-install setup for ${projectName}...`)
    proj.postInstall(armA, env)
  }

  console.error(`[project] cloning installed tree to arm-b and unpacking exact tarballs...`)
  run('cp', ['-a', armA, armB])

  const countA = swapVitestPackages(armA, baseBuild)
  const countB = swapVitestPackages(armB, candBuild)
  console.error(`[project] unpacked ${countA} packages in arm-a, ${countB} packages in arm-b`)

  writeFileSync(
    readyPath,
    JSON.stringify({
      project: projectName,
      sha: proj.sha,
      baseSha: baseBuild.sha,
      candSha: candBuild.sha,
    }) + '\n',
  )
  return { armA, armB }
}

function wipeFsCache(armDir, subCwd) {
  const dirs = [armDir, subCwd ? join(armDir, subCwd) : null].filter(Boolean)
  for (const d of dirs) {
    for (const rel of [
      'node_modules/.vitest-cache',
      'node_modules/.vite',
      'node_modules/.vitest',
      '.vitest-cache',
    ]) {
      rmSync(join(d, rel), { recursive: true, force: true })
    }
  }
}

function detectTimerTools() {
  const hasGnuTime =
    existsSync('/usr/bin/time') &&
    spawnSync('/usr/bin/time', ['-f', '%U %S %M', 'true'], { encoding: 'utf8' }).status === 0

  let hasPerf = false
  const perfCheck = spawnSync(
    'perf',
    ['stat', '-j', '-e', 'instructions:u,instructions:k,user_time,system_time,duration_time', '--', 'true'],
    { encoding: 'utf8' },
  )
  if (perfCheck.status === 0 && (perfCheck.stderr || '').includes('duration_time')) {
    hasPerf = true
  }
  return { hasGnuTime, hasPerf }
}

function saveFailureArtifacts(tmpDir, tag, opts, meta) {
  const failDir = opts.jsonOut
    ? `${opts.jsonOut.replace(/\.json$/, '')}.failed-${tag}`
    : join(opts.workDir, 'failures', `${opts.project}-${tag}-${Date.now()}`)
  mkdirSync(failDir, { recursive: true })
  for (const suffix of ['.log', '.vitest.json', '.time', '.perf']) {
    const src = join(tmpDir, `${tag}${suffix}`)
    if (existsSync(src)) cpSync(src, join(failDir, `${tag}${suffix}`))
  }
  writeFileSync(join(failDir, 'failure.json'), JSON.stringify(meta, null, 2) + '\n')
  return failDir
}

function runSingleMeasurement({
  armDir,
  proj,
  opts,
  tools,
  tmpDir,
  tag,
}) {
  if (opts.fsCache === 'cold' || opts.fsCache === 'off') {
    wipeFsCache(armDir, proj.cwd)
  }

  const vitestBin = resolveVitestBin(armDir, proj.cwd)
  const runCwd = proj.cwd ? join(armDir, proj.cwd) : armDir
  const reportJson = join(tmpDir, `${tag}.vitest.json`)
  const logFile = join(tmpDir, `${tag}.log`)
  const timeFile = join(tmpDir, `${tag}.time`)
  const perfFile = join(tmpDir, `${tag}.perf`)
  rmSync(reportJson, { force: true })
  rmSync(timeFile, { force: true })
  rmSync(perfFile, { force: true })

  const vitestArgs = [vitestBin, 'run', ...proj.vitestArgs]
  if (opts.pool !== 'default') vitestArgs.push(`--pool=${opts.pool}`)
  if (opts.workers !== 'default') vitestArgs.push(`--maxWorkers=${opts.workers}`)
  vitestArgs.push('--reporter=json', `--outputFile=${reportJson}`)
  vitestArgs.push(...opts.extraArgs)

  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR || os.tmpdir(),
    CI: 'true',
    NO_COLOR: '1',
    LC_ALL: 'C',
    ...(proj.env || {}),
  }
  if (opts.fsCache === 'off') {
    env.VITEST_FS_MODULE_CACHE = 'false'
  }
  if (opts.compileCache === 'off') {
    env.NODE_DISABLE_COMPILE_CACHE = '1'
  }

  // Build wrapper command: measure wall (hrtime), CPU user+sys & maxRss (/usr/bin/time or bash TIMEFORMAT), and optional perf instructions.
  let cmd = process.execPath
  let args = vitestArgs

  if (tools.hasGnuTime) {
    args = ['-f', '%U %S %M', '-o', timeFile, cmd, ...args]
    cmd = '/usr/bin/time'
  }
  if (tools.hasPerf) {
    args = [
      'stat',
      '-j',
      '-o',
      perfFile,
      '-e',
      'instructions:u,instructions:k,user_time,system_time,duration_time',
      '--',
      cmd,
      ...args,
    ]
    cmd = 'perf'
  }

  const startNs = process.hrtime.bigint()
  let res
  if (!tools.hasGnuTime && !tools.hasPerf) {
    // Portable bash fallback for CPU user + sys via wait4/times
    res = spawnSync(
      'bash',
      [
        '-c',
        `TIMEFORMAT='%U %S'; { time "$@" > "$LOG" 2>&1; } 2> "$TIMEFILE"`,
        '--',
        cmd,
        ...args,
      ],
      {
        cwd: runCwd,
        env: { ...env, LOG: logFile, TIMEFILE: timeFile },
        timeout: opts.timeout * 1000,
      },
    )
  } else {
    res = spawnSync(
      'bash',
      ['-c', 'exec "$@" > "$LOG" 2>&1', '--', cmd, ...args],
      {
        cwd: runCwd,
        env: { ...env, LOG: logFile },
        timeout: opts.timeout * 1000,
      },
    )
  }
  const wallSec = Number(process.hrtime.bigint() - startNs) / 1e9

  if (res.error) throw res.error
  if (res.status !== 0) {
    const tail = existsSync(logFile) ? readFileSync(logFile, 'utf8').slice(-4000) : ''
    let failInfo = ''
    let reportSummary = null
    if (existsSync(reportJson)) {
      try {
        const rep = JSON.parse(readFileSync(reportJson, 'utf8'))
        reportSummary = {
          success: rep.success,
          numTotalTestSuites: rep.numTotalTestSuites,
          numFailedTestSuites: rep.numFailedTestSuites,
          numPassedTests: rep.numPassedTests,
          numFailedTests: rep.numFailedTests,
        }
        const failed = (rep.testResults || [])
          .filter((r) => r.status === 'failed')
          .slice(0, 5)
          .map((r) => `  - ${r.name}: ${(r.message || r.assertionResults?.find((a) => a.status === 'failed')?.failureMessages?.[0] || '').slice(0, 300)}`)
        if (failed.length) failInfo = `\nFailed suites (${rep.numFailedTestSuites}):\n${failed.join('\n')}`
      } catch {}
    }
    const failDir = saveFailureArtifacts(tmpDir, tag, opts, {
      tag,
      exitCode: res.status,
      signal: res.signal,
      wallSec,
      reportSummary,
    })
    throw new Error(`Vitest failed (exit ${res.status}) for ${tag} (saved artifacts to ${failDir}):\n${tail}${failInfo}`)
  }
  if (!existsSync(reportJson)) {
    const tail = existsSync(logFile) ? readFileSync(logFile, 'utf8').slice(-4000) : ''
    const failDir = saveFailureArtifacts(tmpDir, tag, opts, {
      tag,
      exitCode: res.status,
      signal: res.signal,
      wallSec,
      reason: 'missing JSON report',
    })
    throw new Error(`Vitest did not write JSON report ${reportJson} (saved artifacts to ${failDir}):\n${tail}`)
  }

  const report = JSON.parse(readFileSync(reportJson, 'utf8'))
  if (!report.success || report.numFailedTests > 0 || report.numFailedTestSuites > 0) {
    const failDir = saveFailureArtifacts(tmpDir, tag, opts, {
      tag,
      exitCode: res.status,
      wallSec,
      numPassedTests: report.numPassedTests,
      numFailedTests: report.numFailedTests,
      numFailedTestSuites: report.numFailedTestSuites,
    })
    throw new Error(
      `Vitest run had failures for ${tag} (saved artifacts to ${failDir}): passed=${report.numPassedTests} failed=${report.numFailedTests} failedSuites=${report.numFailedTestSuites}`,
    )
  }

  let userSec = null
  let sysSec = null
  let maxRssKb = null
  let perfWallSec = null
  let perfCpuSec = null
  let instructions = null

  if (existsSync(timeFile)) {
    const parts = readFileSync(timeFile, 'utf8').trim().split(/\s+/).map(Number)
    if (parts.length >= 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
      userSec = parts[0]
      sysSec = parts[1]
      if (parts.length >= 3 && Number.isFinite(parts[2])) maxRssKb = parts[2]
    }
  }

  if (tools.hasPerf && existsSync(perfFile)) {
    const m = {}
    for (const line of readFileSync(perfFile, 'utf8').split('\n')) {
      if (!line.startsWith('{')) continue
      try {
        const j = JSON.parse(line)
        if (j.event) m[j.event] = Number(j['counter-value'])
      } catch {}
    }
    if (Number.isFinite(m.duration_time)) perfWallSec = m.duration_time / 1e9
    if (Number.isFinite(m.user_time) && Number.isFinite(m.system_time)) {
      perfCpuSec = (m.user_time + m.system_time) / 1e9
      if (userSec == null) {
        userSec = m.user_time / 1e9
        sysSec = m.system_time / 1e9
      }
    }
    if (Number.isFinite(m['instructions:u']) && Number.isFinite(m['instructions:k'])) {
      instructions = m['instructions:u'] + m['instructions:k']
    }
  }

  const finalWall = perfWallSec ?? wallSec
  const finalCpu = perfCpuSec ?? (userSec != null && sysSec != null ? userSec + sysSec : null)

  return {
    wallSec: finalWall,
    cpuSec: finalCpu,
    userSec,
    sysSec,
    maxRssMb: maxRssKb != null ? maxRssKb / 1024 : null,
    ginsn: instructions != null ? instructions / 1e9 : null,
    counts: {
      files: Array.isArray(report.testResults) ? report.testResults.length : report.numPassedTestSuites,
      suites: report.numPassedTestSuites,
      passed: report.numPassedTests,
      pending: report.numPendingTests,
      todo: report.numTodoTests,
    },
  }
}

function median(arr) {
  const s = [...arr].sort((a, b) => a - b)
  const n = s.length
  return n % 2 ? s[n >> 1] : (s[n / 2 - 1] + s[n / 2]) / 2
}

function summarizeMetric(pairs, key) {
  const baseVals = pairs.map((p) => p.base[key]).filter((v) => v != null)
  const candVals = pairs.map((p) => p.candidate[key]).filter((v) => v != null)
  if (baseVals.length !== pairs.length || candVals.length !== pairs.length || pairs.length === 0) {
    return null
  }
  const pctChanges = pairs.map((p) => ((p.candidate[key] - p.base[key]) / p.base[key]) * 100)
  return {
    baseMedian: median(baseVals),
    baseMin: Math.min(...baseVals),
    baseMax: Math.max(...baseVals),
    candMedian: median(candVals),
    candMin: Math.min(...candVals),
    candMax: Math.max(...candVals),
    deltaMedianPct: median(pctChanges),
    deltaMinPct: Math.min(...pctChanges),
    deltaMaxPct: Math.max(...pctChanges),
    pctChanges,
  }
}

function fmtSec(n) {
  return `${n.toFixed(2)}s`
}

function fmtPct(n) {
  return `${n >= 0 ? '+' : ''}${n.toFixed(1)}%`
}

function main() {
  const opts = parseArgs(process.argv.slice(2))

  if (opts.listProjects) {
    console.log('| Project | Repo | Pinned SHA | Native pool | Notes |')
    console.log('| --- | --- | --- | --- | --- |')
    for (const [name, p] of Object.entries(PROJECTS)) {
      const shortRepo = p.repo.replace('https://github.com/', '').replace(/\.git$/, '')
      console.log(`| ${name} | ${shortRepo} | \`${p.sha.slice(0, 10)}\` | ${p.nativePool} | ${p.note} |`)
    }
    return
  }

  if (!opts.base || !opts.candidate || !opts.project) {
    usage()
    process.exit(1)
  }
  const proj = PROJECTS[opts.project]
  if (!proj) {
    throw new Error(`Unknown project "${opts.project}". Use --list-projects to see supported names.`)
  }
  if (!Number.isInteger(opts.pairs) || opts.pairs < 1) {
    throw new Error(`--pairs must be a positive integer, got ${opts.pairs}`)
  }

  const baseSpec = parseRefSpec(opts.base, opts.baseRepo)
  const candSpec = parseRefSpec(opts.candidate, opts.candidateRepo)
  const tools = detectTimerTools()

  const baseBuild = resolveAndBuildVitest(baseSpec, opts.workDir)
  const candBuild = resolveAndBuildVitest(candSpec, opts.workDir)

  const { armA, armB } = prepareProjectArms(
    opts.project,
    proj,
    baseBuild,
    candBuild,
    opts.workDir,
    opts.clean,
  )

  const runTmp = join(opts.workDir, 'tmp', `${opts.project}-${Date.now()}`)
  mkdirSync(runTmp, { recursive: true })

  if (opts.fsCache === 'warm') {
    console.error('[bench] priming warm fsModuleCache for both arms...')
    wipeFsCache(armA, proj.cwd)
    wipeFsCache(armB, proj.cwd)
    runSingleMeasurement({ armDir: armA, proj, opts, tools, tmpDir: runTmp, tag: 'prime-base' })
    runSingleMeasurement({ armDir: armB, proj, opts, tools, tmpDir: runTmp, tag: 'prime-cand' })
  }

  // Flush pending disk writes from project install/copy before the first timed run
  spawnSync('sync', [], { stdio: 'ignore' })

  const pairs = []
  let expectedCounts = null

  try {
    for (let i = 0; i < opts.pairs; i++) {
      const order = i % 2 === 0 ? ['base', 'candidate'] : ['candidate', 'base']
      const rec = { pair: i + 1, order }
      for (const arm of order) {
        const armDir = arm === 'base' ? armA : armB
        const m = runSingleMeasurement({
          armDir,
          proj,
          opts,
          tools,
          tmpDir: runTmp,
          tag: `pair-${i + 1}-${arm}`,
        })
        const countKey = JSON.stringify(m.counts)
        if (!expectedCounts) {
          expectedCounts = m.counts
        } else if (JSON.stringify(expectedCounts) !== countKey) {
          throw new Error(
            `Test count mismatch on pair ${i + 1} (${arm}): expected ${JSON.stringify(expectedCounts)}, got ${countKey}`,
          )
        }
        rec[arm] = m
        console.error(
          `[pair ${i + 1}/${opts.pairs}] ${arm.padEnd(9)} wall=${fmtSec(m.wallSec)} cpu=${m.cpuSec != null ? fmtSec(m.cpuSec) : 'n/a'} rss=${m.maxRssMb != null ? `${m.maxRssMb.toFixed(0)}MB` : 'n/a'} files=${m.counts.files} tests=${m.counts.passed}`,
        )
      }
      pairs.push(rec)
    }
  } catch (err) {
    if (opts.jsonOut) {
      mkdirSync(dirname(opts.jsonOut), { recursive: true })
      writeFileSync(
        opts.jsonOut,
        JSON.stringify(
          {
            project: opts.project,
            failed: true,
            error: String(err?.message || err),
            completedPairs: pairs,
          },
          null,
          2,
        ) + '\n',
      )
    }
    throw err
  }

  const summary = {
    wall: summarizeMetric(pairs, 'wallSec'),
    cpu: summarizeMetric(pairs, 'cpuSec'),
    maxRssMb: summarizeMetric(pairs, 'maxRssMb'),
    ginsn: summarizeMetric(pairs, 'ginsn'),
  }

  const envInfo = {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpus: os.cpus().length,
    cpuModel: os.cpus()[0]?.model || 'unknown',
    totalMemGb: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
  }

  const result = {
    project: opts.project,
    repo: proj.repo,
    projectSha: proj.sha,
    nativePool: proj.nativePool,
    pool: opts.pool === 'default' ? `${proj.nativePool} (config default)` : opts.pool,
    workers: opts.workers,
    fsCache: opts.fsCache,
    compileCacheEnv: opts.compileCache,
    pairsCount: opts.pairs,
    base: { repo: baseSpec.repo, ref: baseSpec.ref, sha: baseBuild.sha, version: baseBuild.version },
    candidate: {
      repo: candSpec.repo,
      ref: candSpec.ref,
      sha: candBuild.sha,
      version: candBuild.version,
    },
    counts: expectedCounts,
    environment: envInfo,
    summary,
    pairs,
  }

  if (opts.jsonOut) {
    mkdirSync(dirname(opts.jsonOut), { recursive: true })
    writeFileSync(opts.jsonOut, JSON.stringify(result, null, 2) + '\n')
  }

  // Print Markdown table (wall time first, then CPU, then memory/instructions if collected)
  const w = summary.wall
  const c = summary.cpu
  const r = summary.maxRssMb
  const g = summary.ginsn

  console.log('')
  console.log(
    `### ${opts.project} (\`${proj.sha.slice(0, 10)}\`) — pool: \`${result.pool}\`, maxWorkers: \`${opts.workers}\`, fsModuleCache: \`${opts.fsCache}\`, compileCache env: \`${opts.compileCache}\`, pairs: ${opts.pairs}`,
  )
  console.log(
    `Base: \`${baseBuild.sha.slice(0, 10)}\` vs Candidate: \`${candBuild.sha.slice(0, 10)}\` | Tests: ${expectedCounts.files} files, ${expectedCounts.passed} passed, ${expectedCounts.pending} skipped, ${expectedCounts.todo} todo | Node ${envInfo.node} (${envInfo.arch}, ${envInfo.cpus} CPUs)`,
  )
  console.log('')
  console.log('| Metric | Base median (range) | Candidate median (range) | Paired delta median (range) |')
  console.log('| --- | ---: | ---: | ---: |')
  console.log(
    `| **Wall time** | ${fmtSec(w.baseMedian)} (${fmtSec(w.baseMin)}–${fmtSec(w.baseMax)}) | ${fmtSec(w.candMedian)} (${fmtSec(w.candMin)}–${fmtSec(w.candMax)}) | **${fmtPct(w.deltaMedianPct)}** (${fmtPct(w.deltaMinPct)} to ${fmtPct(w.deltaMaxPct)}) |`,
  )
  if (c) {
    console.log(
      `| CPU time | ${fmtSec(c.baseMedian)} (${fmtSec(c.baseMin)}–${fmtSec(c.baseMax)}) | ${fmtSec(c.candMedian)} (${fmtSec(c.candMin)}–${fmtSec(c.candMax)}) | ${fmtPct(c.deltaMedianPct)} (${fmtPct(c.deltaMinPct)} to ${fmtPct(c.deltaMaxPct)}) |`,
    )
  }
  if (r) {
    console.log(
      `| Peak RSS | ${r.baseMedian.toFixed(0)} MB (${r.baseMin.toFixed(0)}–${r.baseMax.toFixed(0)}) | ${r.candMedian.toFixed(0)} MB (${r.candMin.toFixed(0)}–${r.candMax.toFixed(0)}) | ${fmtPct(r.deltaMedianPct)} (${fmtPct(r.deltaMinPct)} to ${fmtPct(r.deltaMaxPct)}) |`,
    )
  }
  if (g) {
    console.log(
      `| Instructions | ${g.baseMedian.toFixed(1)}G | ${g.candMedian.toFixed(1)}G | ${fmtPct(g.deltaMedianPct)} (${fmtPct(g.deltaMinPct)} to ${fmtPct(g.deltaMaxPct)}) |`,
    )
  }
  console.log('')
  console.log('```json')
  console.log(JSON.stringify(result, null, 2))
  console.log('```')
}

main()
