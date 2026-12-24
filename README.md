# Compare two Vitest builds

`bench.mjs` builds two Vitest commits from source, runs a public project's test suite with each one, and prints the change in wall time, CPU time and peak memory.

It needs Node 22 or newer, `git` and `pnpm`, on Linux or macOS. Peak memory is only reported on Linux with GNU `time` installed at `/usr/bin/time`.

```bash
node bench.mjs \
  --base 6dcac14e55 \
  --candidate https://github.com/maschwenk/vitest#perf/no-hoisted-worker-imports \
  --project zod \
  --pool forks \
  --workers 4 \
  --pairs 7
```

`node bench.mjs --list-projects` prints the projects and the commit each one is pinned to. `node bench.mjs --help` prints all options.

## What it does

1. Builds and packs both Vitest commits with the same steps.
2. Installs the project once, copies it, and unpacks one Vitest build into each copy.
3. Runs the two copies in turn, swapping which goes first on every pair. It stops if a run fails or the test counts differ.

By default Vitest's `fsModuleCache` is deleted before every run, like a fresh CI checkout. Use `--fs-cache warm` to prime it once and keep it.

Builds and clones go in `$TMPDIR/vitest-bench`. Use `--work-dir` to change that.
