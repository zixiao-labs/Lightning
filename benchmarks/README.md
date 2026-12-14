# Lightning vs Vitest vs Jest

Run from the repository root with Node 24 and pnpm 10 (as in CI):

```sh
pnpm install --frozen-lockfile
pnpm --dir benchmarks install --frozen-lockfile
pnpm bench:runners
# Re-measure one workload after a change, using your monthly volumes:
pnpm bench:runners --scenario imports --samples 9 --workers 2 --ci-runs 52
pnpm bench:runners --scenario watch --samples 9 --reruns 6000
```

The separate lockfile keeps the comparison tools out of normal installs.
`pnpm bench:runners` builds Lightning once. To reuse that build run
`node benchmarks/run.mjs` with the same flags. `--output` overrides
`test-results/runner-benchmarks.json`, which includes versions, hardware,
raw samples, medians and Lightning's phase timings. The **Runner benchmarks**
workflow also publishes this JSON and a job summary on manual runs and PRs
touching the harness. Timings are observations, not pass/fail thresholds.

## What to compare

| Scenario | Files run × tests | What changes |
| --- | ---: | --- |
| `dense` | 1 × 320 | One synchronous `toBe` per price calculation. |
| `spread` | 16 × 20 | Same 320 cases split across files. Compare to `dense` for file isolation and scheduling overhead. |
| `imports` | 16 × 20 | Same rates as `spread`, loaded through a shared TS module importing 16 leaves. Compare for resolution, transform and evaluation cost. |
| `assertions` | 1 × 320 | Replace the single assertion in `dense` with 32 nested `toEqual` checks per case (10,240 total). |
| `focused` | 1 × 20 | Select one file from `imports` by path. Change it before each fresh CLI run, retaining dependencies and on-disk caches. |
| `watch` | 1 × 20 | Same edits and file filter as `focused`, this time with the CLI already watching. |

Each runner gets the same generated sources, Node executable, globals, worker
cap (default 2), `CI=true` and JSON file reporting. For one-shot runs we keep default isolation:
Lightning threads, Vitest forks and Jest's own scheduling (which may run
in-band). Jest uses `@swc/jest` for TypeScript and no Watchman. No coverage,
type checking, DOM or network I/O is part of the fixture.

We time each fresh CLI process from launch to exit, including discovery,
reporting and teardown, not dependency installation, build, fixture generation
or report validation. We require a successful exit. The four full-suite scenarios
use a fresh project and runner cache per sample; this is **not** a cold OS filesystem.
Node's compile cache is disabled for all runners.

`watch` instead measures from writing the edit to observing a complete JSON
report (5 ms polling interval), including file notification and debounce but
excluding session startup. We use `watch` for Lightning and Vitest and
`--watchAll --runTestsByPath` for Jest. Lightning's watch runner shares a warm
module environment and does not provide the isolation of a fresh worker.
All scenarios verify file names, case counts and pass status, including warmup.
The two edit scenarios also check a new test name to reject stale results.

Runs are serial. One unscored round precedes six measured rounds; the starting
runner rotates, so prefer a multiple of three samples. Use the median and check
the range for noise. Lightning's `lightningPhaseMedians` are accumulated across
files and may overlap (e.g. transforms during imports). Do not add them or
subtract their sum from elapsed time.

## Estimating time saved

For each baseline independently, let `deltaMs = baselineMedianMs - lightningMedianMs`.
The percentage is `100 * deltaMs / baselineMedianMs`. **Negative means slower.**

- CI runner-hours/month = `deltaMs * --ci-runs / 3,600,000`. Default: 1,000
  suite invocations, counting each matrix job separately. The four CI rows are
  alternatives, not four savings to add together. For a mix, weight each by its
  actual invocation count. These are runner-seconds, not rounded billing units
  or the duration of a parallel pipeline.
- Developer wait-hours/month = `deltaMs * --reruns / 3,600,000`. Default:
  6,000 reruns (10 developers × 20 working days × 30 runs). Use `watch` for
  edits during a live session and `focused` for one-shot invocations. For a mix,
  multiply each by its share of reruns before summing. This estimates time
  waiting for feedback, **not** time spent debugging or guaranteed productive
  hours recovered.

Use timings from the target CI machine for CI estimates and from a developer
machine for focused reruns. Neither forecast measures a migration of an existing
suite; scale by observed run counts, not by assuming linear cost per test.
