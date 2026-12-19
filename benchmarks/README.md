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

## Reference measurements and optimization priorities

These are synthetic workloads, not a ranking for every project.
The initial measurements used Lightning 3.3.0, Vitest 5.1.2 with Vite 8.4.3
and Jest 30.5.2 with SWC 1.16.30. Times are **median milliseconds** with a
two-worker cap. Compare on the same machine before and after an optimization.

### Initial CI runner time (Lightning 3.3.0)

[GitHub Actions run 49294457552](https://github.com/zixiao-labs/Lightning/actions/runs/49294457552),
Ubuntu x64, AMD EPYC 9V74, Node 24.22.3, six samples per cell. The last two
columns are hours saved per 1,000 invocations. **All four cost extra time.**

| Scenario | Lightning | Vitest | Jest | vs Vitest | vs Jest |
| --- | ---: | ---: | ---: | ---: | ---: |
| `dense` | 761.2 | 396.6 | 376.8 | −0.101 h | −0.107 h |
| `spread` | 2,620.7 | 1,199.3 | 682.9 | −0.395 h | −0.538 h |
| `imports` | 2,667.3 | 1,256.3 | 696.9 | −0.392 h | −0.547 h |
| `assertions` | 803.7 | 460.5 | 673.6 | −0.095 h | −0.036 h |

For a volume example, 26 of this repository's 27 CI runs from 2026-11-14
through 2026-12-13 reached the primary test step on both Node versions.
Counting that step only gives 52 invocations. If each resembled `imports`,
Lightning would take **73 s more than Vitest** or **102 s more than Jest**
over those 30 days. This uses the Node 24 sample for both jobs; it is not a
replay of the repository's own tests or a change to its actual CI bill.

### Initial developer feedback (Lightning 3.3.0)

Apple M1 Pro, macOS arm64, Node 24.15.0, nine samples per cell. The last
two columns show minutes saved across 6,000 edits, **not per developer**.

| Workflow | Lightning | Vitest | Jest | vs Vitest | vs Jest |
| --- | ---: | ---: | ---: | ---: | ---: |
| `focused` | 555.3 | 293.4 | 271.4 | −26.2 min | −28.4 min |
| `watch` | 112.8 | 223.8 | 247.8 | +11.1 min | +13.5 min |

The same edit is faster in Lightning's live watcher but slower when restarting
the CLI. At 80% watch / 20% fresh CLI, that is about **3.6 min vs Vitest**
or **5.1 min vs Jest** saved per team per month. Ignoring session startup,
break-even requires about 70% watch use vs Vitest or 68% vs Jest.

### Original profiling priorities

1. **Profile per-file startup before changing matchers.** On the same Mac,
   `dense` → `spread` added 1,297 ms to Lightning; `spread` → `imports` added
   64 ms and `dense` → `assertions` added 39 ms. In a separate serial control
   (`spread`, `--maxWorkers=1`, six samples after warmup), Lightning took
   3,120 ms with `--pool threads` vs 423 ms with `--pool inline`. Inline has
   different isolation and is **not** used in the savings estimates.
   Instrument [worker creation and teardown](../src/node/pool.ts) and
   [per-worker config and server initialization](../src/runtime/worker.ts).
   Test whether setup can be amortized **without** leaking module or global
   state between files. Remeasure `spread` and `imports` together.
2. **Separate cold CLI cost from execution.** In `focused`, Lightning reported
   only 9.4 ms of import and 1.5 ms of test execution against 555 ms elapsed.
   Profile CLI imports and worker bootstrap before optimizing test bodies.
   Keep `watch` as a separate check on edit latency; it includes the
   [default 100 ms change debounce](../src/node/watch.ts), not just test execution.

### Follow-up: isolated startup and Nasti 3.2.3

Apple M1 Pro, macOS arm64, Node 24.15.0. The first column is the build from
`0214194` with Nasti 3.1.0. The other two use **the same optimized Lightning
build** with only the installed Nasti version changed. Compare those two to
isolate the dependency update; the difference from `0214194` includes the
runner optimizations too. These local numbers do not replace the Ubuntu CI data.

| Workload | `0214194` | Optimized + 3.2.2 | Optimized + 3.2.3 |
| --- | ---: | ---: | ---: |
| `dense` | 551.7 | 196.8 | 182.0 |
| `spread` | 1,881.0 | 966.5 | 886.6 |
| `imports` | 1,917.4 | 1,049.8 | 963.8 |
| `assertions` | 592.3 | 206.9 | 197.2 |
| `focused` | 545.5 | 197.8 | 185.6 |
| `watch` | 118.0 | 114.1 | 113.4 |

For this three-build comparison, run the Lightning command from `run.mjs`
against each installation, rotating the starting build each round. Use the
same fixture generator, report validation, two-worker cap, one warmup and nine
measured rounds, with no Chokidar overrides. Keep one watch process per build.
The small watch difference was inconsistent (3.2.3 was faster in 4 of 9 rounds).

A separate instrumented `imports` run counted 16 `process.report.getReport()`
calls with Nasti 3.2.2 (median 14.64 ms each) and none with 3.2.3. The default
coordinator does not start a Nasti server, so the 16 isolated workers each
still queried `getconf OPEN_MAX` (median 2.40 ms). Do not add these overlapping
times to the wall-time measurements. See the [profiling instructions](../README.md#profile-the-runner).

### Dependency refresh: Nasti 3.3.0 and Rolldown 1.5.1

We repeated the rotating comparison on the same Mac and Node version. These
are fresh medians in ms, not additional samples for the table above. Compare
`9492131` and the last column for the dependency refresh as a whole, **not**
Nasti alone. Both use isolated threads and the default 100 ms watch debounce.

| Workload | `0214194` (main) | `9492131` (optimized, Nasti 3.2.3) | Optimized, refreshed dependencies |
| --- | ---: | ---: | ---: |
| `dense` | 541.3 | 179.9 | 172.6 |
| `spread` | 1,826.3 | 865.4 | 830.5 |
| `imports` | 1,890.4 | 925.0 | 898.9 |
| `assertions` | 575.9 | 191.1 | 185.0 |
| `focused` | 551.9 | 187.5 | 182.4 |
| `watch` | 118.8 | 117.5 | 119.3 |

The five fresh-process medians fell another 2.7–4.1% after the dependency
refresh. Watch latency was essentially unchanged. A separate `imports` probe
still saw 16 `getconf` calls and no diagnostic reports on both optimized builds.
