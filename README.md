<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/lightning-logo-dark.svg">
    <img src="docs/brand/lightning-logo-light.svg" alt="Lightning" width="284" height="64">
  </picture>
</h1>

A Nasti-native testing framework for Node.js, DOM emulators and real browsers.
Lightning reuses Nasti's TypeScript/JSX, ESM and module pipeline; Playwright powers
its optional browser mode.

**Requires Node.js >=22.12.0.** The compatibility target is Vitest **5.1.2**.
This is a supported API subset, not an implementation of every Vitest/Jest feature.
See [migration and compatibility](docs/migration.mdx), [路线图](ROADMAP.md), and the
[English / 中文 documentation site](website/index.html).
See also the [quickstart](docs/quickstart.mdx), [API reference](docs/api.mdx),
[configuration guide](docs/configuration.mdx), and [examples cookbook](docs/examples.mdx).

## Quick start

```sh
pnpm add -D @lightning-js/lightning
pnpm exec lightning run
pnpm exec lightning watch
```

```ts
import { test, expect } from "@lightning-js/lightning";

test("adds numbers", () => {
  expect(1 + 2).toBe(3);
});

test.for([[1, 2, 3], [2, 3, 5]] as const)("sum %i + %i", ([a, b, sum], { expect }) => {
  expect(a + b).toBe(sum);
});
```

Bare `lightning` watches when standard input is a terminal and runs once otherwise.
Use `run`, `watch`, `--watch` or `--no-watch` to choose explicitly.

### Test UI

In a project that has `@lightning-js/lightning` installed:

```sh
pnpm exec lightning --ui            # start a live watch session
pnpm exec lightning --ui --no-open  # print the URL without opening a browser
pnpm exec lightning --ui --browser  # inspect Browser Mode results in the same UI
```

Open the full loopback URL printed by Lightning. Search files or test names,
filter by status, inspect errors and retry attempts, and rerun all, failed, or
selected files. You can also explicitly update snapshots. The UI ships with
Lightning and supports all seven [Zixiao UI Kits](https://github.com/zixiao-labs/ui-kit)
styles, all nine palette presets (plus Zixiao's optimized dark variant), and
light, dark, or system mode. No extra UI package or Playwright installation
is needed for Node tests.

From a fresh checkout of this repository, preview the UI with the bundled
example instead. `pnpm exec lightning` does not find the repository's own CLI:

```sh
pnpm install --frozen-lockfile
pnpm dev:ui --no-open
```

The example includes one intentionally failing test to demonstrate the failure
view. To run the locally built CLI against a different root, use
`node bin/lightning.mjs --root <path> --ui`.

### Agent skill

On pnpm **12.11.0 or newer**, install a release that includes the bundled
[`lightning` skill](skills/lightning/SKILL.md) as a direct dependency, then run
`pnpm approve` and review the skill for `@lightning-js/lightning`. Once approved,
pnpm links it into your project's agent skill directories, such as `.agents/skills`.
If no directory is detected, configure `skills.dirs` in `pnpm-workspace.yaml`.
See [pnpm Agent Skills](https://pnpm.io/agent-skills) for details.

## Configuration and projects

```ts
import { defineConfig } from "@lightning-js/lightning/config";

export default defineConfig({
  test: {
    maxWorkers: 2,
    projects: [
      { test: { name: "unit", include: ["test/unit/**/*.test.ts"] } },
      { test: { name: "dom", environment: "jsdom", include: ["test/dom/**/*.test.ts"] } },
      "packages/*/lightning.config.ts",
    ],
  },
});
```

Projects accept inline objects, config files, directories and positive glob
patterns. Defaults are inherited; `extends: false` opts out. Referenced configs can
contain nested projects. `--project unit` / `-p unit` selects a project; parent
names select nested children. Legacy top-level `projects` and
`poolOptions.maxWorkers` remain accepted.

Lightning expands project globs and bundles each TypeScript config with its
local helpers once per run. Isolated threads and forks evaluate the root config
and the branch leading to their project, not sibling config files. Workers share
compiled source, not plugin instances or test state. Edits to bundled helpers
and changes to the list of projects take effect on the next invocation.

Reporters run once for the whole invocation, so multi-project JSON is one valid
document and JUnit contains all project results. Configure reporters/output paths
at the root. Coverage reports remain project-root-relative. Benchmark comparison
and baseline output paths use the root config's `root`; one baseline contains
results from all projects.
Watch can run multiple Node and Browser Mode projects in one session. Use
`--project` to restrict the scope. Node watch keeps a warm module runner and
does not provide the process/thread isolation of a one-shot run.
Watch batches filesystem changes for 100 ms by default. For faster feedback on
single saves, set `test.watchDebounce` at the workspace root or run
`lightning watch --watch-debounce 20`. The CLI flag takes precedence. A shorter
delay can split a multi-file save into several runs; `0` schedules the next turn.

## Test performance and OpenTelemetry

```sh
pnpm exec lightning run --profile
pnpm exec lightning --ui --profile
pnpm exec lightning run --dir tests --no-file-parallelism
```

`Duration` separates worker startup, environment, setup, transform, import and
test time. `--profile` shows the phase shares for each project and ranks slow
imports by module. Open **Timing breakdown** in the Test UI to inspect an
individual file. Use `--diagnostics` for phase shares without module probes.
Serial files keep their isolation; `--no-isolate` instead shares the inline
runner and module state. Compare wall time without profiling before adopting a change.

For distributed traces, set `test.experimental.openTelemetry` to
`{ enabled: true, sdkPath: "./otel.mjs" }` in the workspace config. The module
must start and default-export your SDK. Lightning does not load the optional
OpenTelemetry API or send traces by default. See the [configuration guide](docs/configuration.mdx#opentelemetry)
for a working SDK, browser setup, and [CPU/heap profiling](docs/configuration.mdx#test-performance).

## Runtime

- `test` / `it`, `describe`, hooks, `.each`, `.for`, `.skip`, `.only`, `.todo`,
  `.skipIf`, `.runIf`, `.fails`, `.concurrent`, `.sequential`, timeout/retry/repeats.
- Both `test(name, fn, timeout)` and `test(name, options, fn)` are supported.
- Test context provides `expect`, `task`, `onTestFinished` and `onTestFailed`.
  Hook-returned cleanup functions also run after failures.
- Node concurrent tests use async-local assertion and snapshot state.
  Browsers run test attempts serially because they lack async-local storage.
- Unawaited asynchronous assertions fail the test. `expect.poll` receives
  `{ signal }` and aborts hanging callbacks at its deadline.
- File-scoped capture reports unhandled rejections and uncaught exceptions.
- Pools: `threads` (default), `forks`, `inline`. `isolate: false` uses the
  shared inline runner and deliberately shares imported module state.
- Core Jest-style, asymmetric, soft, custom and promise matchers; snapshots with
  `--update`; `vi.fn`, spies, basic fake timers, stubs and factory module mocks.
- Vitest 5 conditional mocks: `vi.when(mock).calledWith(...).thenReturn(...)`,
  promise/throw actions, finite actions, disposal, and `toHaveBeenExhausted`.
- `vi.waitFor` and `vi.waitUntil` accept a timeout, interval, and diagnostic message.
- `lightning run --last-failed` selects files that failed in their most recent
  recorded one-shot run. Retrying a selected file runs the whole file.

With `globals: true`, APIs are installed for a file and previous descriptors are
restored afterwards. For editor type support:

```json
{ "compilerOptions": { "types": ["node", "@lightning-js/lightning/globals"] } }
```

## Environments and browser mode

Install DOM environments only when needed:

```sh
pnpm add -D jsdom
# or: pnpm add -D happy-dom
pnpm add -D playwright
pnpm exec playwright install chromium
pnpm exec lightning run --browser
pnpm exec lightning watch --browser
```

Set `test.environment` to `node`, `jsdom`, `happy-dom` or `edge-runtime`.
`// @lightning-environment jsdom` overrides the environment for one file.

Configure `test.browser.instances` for named setups with individual viewports
and headless settings. The `browsers: ["chromium"]` shorthand still works.
Chromium, Firefox and WebKit can be selected with `--browser-name`; corresponding
browser binaries must be installed. Set `traceView: "failure-only"` to write
native Playwright trace archives for failed files. Open them with
`pnpm exec playwright show-trace <file.zip>`.

`render`, `cleanup` and asynchronous `userEvent` come from
`@lightning-js/lightning/browser`. **Always await interactions.** Browser mode
uses trusted Playwright input, including real `:hover`; DOM emulators use a
synthetic-event fallback. Browser watch reruns affected dependencies in fresh pages
and queues changes that arrive during a run.

See `playground/browser` and `playground/frameworks` for vanilla, React/jsdom and
Vue/happy-dom examples.

## Coverage and CI reports

```sh
pnpm exec lightning run --coverage --coverage-provider v8
pnpm exec lightning run --coverage --coverage-provider istanbul
pnpm exec lightning run --reporter junit --output-file artifacts/junit.xml
pnpm exec lightning run --reporter json --output-file artifacts/results.json
pnpm exec lightning run --shard 1/4
```

Configure `test.coverage` with `include`, `exclude`, `reporter`,
`reportsDirectory` and `thresholds` (`lines`, `functions`, `branches`,
`statements`). Reporters support `text`, `html`, `lcov` and standard Istanbul
`coverage-final.json`; unexecuted included files receive zero hits.

- **V8:** captures evaluated JavaScript, validates/restores Nasti source maps and
  merges V8 ranges. Its metrics have V8-to-Istanbul semantics, not instrumented
  AST-level equivalence. Unknown transform map chains fail instead of reporting
  generated offsets against original TypeScript.
- **Istanbul:** instruments original JS/TS/JSX for AST statement/branch counters,
  including browser mode. Prefer it when instrumentation-level metrics are needed.
- Browser V8 coverage requires **Chromium**. Firefox/WebKit reject V8 coverage
  explicitly; use Istanbul instead.
- Coverage thresholds and reporter failures produce a non-zero exit status.

Test reporters: `default`, `verbose`, `dot`, `json`, `junit`, `tap`,
`github-actions`, or a custom object/module. `outputFile` accepts a path or a
per-reporter path map.

## Type tests

```sh
pnpm exec lightning run --typecheck
```

```ts
// value.test-d.ts
import { expectTypeOf, assertType } from "@lightning-js/lightning";

expectTypeOf<number>().toEqualTypeOf<number>();
assertType<string>("hello");
```

`*.test-d.ts` and `*.spec-d.ts` run through TypeScript **only**. Runtime discovery
rejects these files even with broad include globs. `test.typecheck.tsconfig` or
`--tsconfig` selects the config. Diagnostics retain file, line, column and TS code.
Migrated `vitest` imports are mapped to Lightning declarations; explicit user
`paths` take precedence. Type tests are currently run-only.

## Benchmarks

```ts
// parse.bench.ts — Vitest 5-style context API
import { test } from "@lightning-js/lightning";

test("JSON parsing", { timeout: 10_000 }, async ({ bench, expect }) => {
  const result = await bench("parse", () => JSON.parse("{}"), { time: 100 }).run();
  expect(result.throughput.mean).toBeGreaterThan(0);
});
```

`bench.compare(...)` returns a map of Tinybench results. Legacy top-level `bench`,
`.skip`, `.only` and `describe.bench` remain supported.

```sh
pnpm exec lightning bench --baseline artifacts/bench.json
pnpm exec lightning bench --compare artifacts/bench.json --regression-threshold 10
```

Measurements are serial. A throughput loss exceeding the threshold fails the run.
Compare on controlled hardware; normal timing noise is not a correctness guarantee.
This is not Vitest 5's full interleaved/custom-provider benchmark implementation.

### Compare test runners

To measure the CLI itself rather than a function under test, see the
[Lightning / Vitest / Jest runner benchmarks](benchmarks/README.md).
They check identical TypeScript workloads and report wall time and estimated
monthly CI and focused-rerun hours, including slowdowns.

```sh
pnpm install --frozen-lockfile
pnpm --dir benchmarks install --frozen-lockfile
pnpm bench:runners
```

## Releases

See the [v3.1.0 Release Notes](https://github.com/zixiao-labs/Lightning/blob/v3.1.0/docs/releases/v3.1.0.md)
for changes and upgrade instructions, or browse [all releases](https://github.com/zixiao-labs/Lightning/releases).

After a `v*` tag publishes successfully to npm, the release workflow requests a
refresh of [Lightning on Context7](https://context7.com/zixiao-labs/lightning).
Maintainers: store a [Context7 API key](https://context7.com/dashboard?tab=settings)
as the `CONTEXT7_API_KEY` Actions secret in `prod`. A missing key or failed
refresh produces a warning. Retry from Context7 rather than republishing the package.

## Development

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm test:runtime
pnpm test:integration
pnpm test:browser:integration   # requires installed Chromium
pnpm test:frameworks
pnpm test:types
pnpm test:bench
pnpm docs
```

Wuling DevOps integration is **postponed by project decision** while Wuling is
being rebuilt. No placeholder network endpoint or credential handling is shipped.

### Profile the runner

Use [Node's built-in profiler](https://nodejs.org/learn/getting-started/profiling)
on the built CLI, not on `pnpm` or the build. For example, from this checkout:

```sh
pnpm build
mkdir -p test-results
profiles=$(mktemp -d "$PWD/test-results/profile-XXXXXX")
node --cpu-prof --cpu-prof-dir="$profiles" bin/lightning.mjs run --root playground/basic math.test
(
  cd "$profiles" || exit 1
  node --prof ../../bin/lightning.mjs run --root ../../playground/basic math.test
  for log in isolate-*-v8.log; do node --prof-process "$log" > "$log.txt"; done
)
```

In `CPU.<date>.<time>.<pid>.<tid>.<seq>.cpuprofile`, thread 0 is the coordinator.
Inspect the other threads for module loading, collection and assertions. The
tick logs are also per isolate; look for `worker.mjs` in their bottom-up stacks.
Profiles can include source code and local paths. Keep them private and measure
wall time separately without profiling flags.
