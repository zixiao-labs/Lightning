/**
 * Shared types for Lightning's test layer.
 *
 * The collector builds a tree of {@link Suite} / {@link Test} nodes (a "task tree"),
 * the runner walks it producing {@link TestResult}s, and the reporter renders them.
 */
import type { NastiConfig } from "@nasti-toolchain/nasti";

/** How a task was marked at collection time. */
export type TaskMode = "run" | "skip" | "todo" | "only";

/** Final state of an executed task. */
export type TaskState = "pass" | "fail" | "skip" | "todo";

/** Supported execution pools. */
export type TestPool = "threads" | "forks" | "inline";

/** Runtime environment installed before a test file is evaluated. */
export type TestEnvironment = "node" | "jsdom" | "happy-dom" | "edge-runtime";

/** Driver used to control real browsers in browser mode. */
export type BrowserProviderName = "playwright" | "webdriverio";

/** Real browsers a browser-mode run can target. */
export type BrowserName = "chromium" | "firefox" | "webkit";

export interface BrowserInstanceOptions {
  browser: BrowserName;
  name?: string;
  viewport?: { width: number; height: number };
  headless?: boolean;
}

/** Browser-mode options (ROADMAP Phase 5): run spec files in real browsers. */
export interface BrowserOptions {
  /** Run tests in a real browser instead of a Node pool. Also `--browser`. */
  enabled?: boolean;
  /** Browser driver. Only `playwright` is implemented today. */
  provider?: BrowserProviderName;
  /** Legacy shorthand for instances. Default `["chromium"]`. */
  browsers?: BrowserName[];
  /** Run every file in each named browser setup. */
  instances?: BrowserInstanceOptions[];
  viewport?: BrowserInstanceOptions["viewport"];
  /** Launch without a visible window. Default true; `--headed` flips it. */
  headless?: boolean;
  /** Capture native Playwright traces (opt-in). */
  traceView?: boolean | "off" | "on" | "failure-only";
}

/** Built-in reporter names. Custom strings are resolved as reporter module ids. */
export type BuiltinReporter =
  | "default"
  | "verbose"
  | "dot"
  | "json"
  | "junit"
  | "tap"
  | "github-actions";

export type ReporterConfig = BuiltinReporter | string | Reporter;

export interface PoolOptions {
  /** Maximum number of files executing at once. Defaults to `max(1, cpus - 1)`. */
  maxWorkers?: number;
}

export interface CoverageThresholds {
  lines?: number;
  functions?: number;
  branches?: number;
  statements?: number;
}

export interface V8CoverageRange {
  startOffset: number;
  endOffset: number;
  count: number;
}

export interface V8CoverageFunction {
  functionName: string;
  ranges: V8CoverageRange[];
  isBlockCoverage: boolean;
}

export interface V8CoverageScript {
  scriptId: string;
  url: string;
  functions: V8CoverageFunction[];
  /** Exact evaluated JavaScript, never the original TypeScript text. */
  source?: string;
  /** Raw source map for the evaluated JavaScript. */
  sourceMap?: { version: number; sources: string[]; names: string[]; mappings: string; sourcesContent?: (string | null)[]; sourceRoot?: string };
}

export type CoverageProvider = "v8" | "istanbul";
export type CoverageReporter = "text" | "html" | "lcov" | "json";

export interface CoverageOptions {
  /** Enable coverage collection. Can also be enabled with `--coverage`. */
  enabled?: boolean;
  /** Coverage provider. Phase 4 starts with V8 provider semantics. */
  provider?: CoverageProvider;
  /** Reporters to emit. Defaults to `["text"]`. */
  reporter?: CoverageReporter[];
  /** Output directory for file-based reports. Default `coverage`. */
  reportsDirectory?: string;
  /** Globs of source files to include in reports. */
  include?: string[];
  /** Globs of files to exclude from reports. */
  exclude?: string[];
  /** Minimum required percentages. */
  thresholds?: CoverageThresholds;
}

export interface ShardOptions {
  /** 1-based shard index. */
  index: number;
  /** Total shard count. */
  count: number;
}

export interface ProjectConfig extends NastiConfig {
  /** Optional display name used by reporters. */
  name?: string;
  /** Inline projects inherit by default; false opts out of root defaults. */
  extends?: boolean;
  projects?: ProjectEntry[];
  test?: TestOptions;
}
export type ProjectEntry = ProjectConfig | string;
export type ProjectName = string | { label: string; color?: string };

export type HookReturn = void | (() => void | Promise<void>);
export type Hook =
  | { type: "beforeAll" | "afterAll"; fn: () => HookReturn | Promise<HookReturn> }
  | { type: "beforeEach" | "afterEach"; fn: (context: import("./runtime/context.ts").TestContext) => HookReturn | Promise<HookReturn> };

export interface RunnableOptions {
  skip?: boolean;
  only?: boolean;
  todo?: boolean;
  fails?: boolean;
  /** Run this suite/test in the concurrent lane when possible. */
  concurrent?: boolean;
  /** Force sequential execution even under a concurrent parent suite. */
  sequential?: boolean;
  /** Per-test timeout in ms (falls back to the suite/config default). */
  timeout?: number;
  /** Number of retries after a failing attempt. */
  retry?: number;
  /** Number of times to repeat the test. */
  repeats?: number;
}

export interface Test extends RunnableOptions {
  type: "test";
  name: string;
  mode: TaskMode;
  fn: (context: import("./runtime/context.ts").TestContext) => void | Promise<void>;
  suite: Suite;
}

export interface Suite extends RunnableOptions {
  type: "suite";
  /** Empty string for the implicit file-root suite. */
  name: string;
  mode: TaskMode;
  /** null for the file-root suite. */
  parent: Suite | null;
  tasks: Array<Suite | Test>;
  hooks: Hook[];
}

export type Task = Suite | Test;

export interface TestResult {
  /** Full dotted path, e.g. `math > adds > handles negatives`. */
  fullName: string;
  state: TaskState;
  durationMs: number;
  error?: TestError;
  /** Number of failed attempts before the final passing/failing result. */
  retryCount?: number;
  /** 1-based repeat index when a repeated test emits multiple results. */
  repeatIndex?: number;
  /** All executed attempts for this result, including failures before a retry passed. */
  attempts?: TestAttempt[];
}

export interface TestAttempt {
  state: "pass" | "fail";
  error?: Pick<TestError, "message" | "stack">;
  durationMs: number;
  startTime: number;
  retryIndex: number;
  repeatIndex: number;
}

export interface TestError {
  message: string;
  stack?: string;
  /** Present for assertion errors so the reporter can render a diff. */
  diff?: { actual: unknown; expected: unknown };
}

/** Aggregated outcome for a single test file. */
export interface FileResult {
  /** Absolute path to the spec file. */
  filepath: string;
  results: TestResult[];
  /** Only a focused or name-filtered subset of this file's tests could run. */
  partial?: boolean;
  /** Errors that escaped test/hook promises; these always fail the file. */
  unhandledErrors?: TestError[];
  /** A collection/import-time error (file failed before any test ran). */
  error?: TestError;
  durationMs: number;
  /** Environment active while this file ran. */
  environment?: TestEnvironment;
  /** Browser this file ran in (browser mode only). */
  browser?: BrowserName;
  browserInstance?: string;
  /** Path to a native Playwright trace, when captured. */
  browserTrace?: string;
  /** Project display name when running a multi-project config. */
  projectName?: string;
  /** Per-file phase timings used by the default duration summary. */
  durationBreakdown?: DurationBreakdown;
  /** Opt-in module timings during test collection. */
  importDurations?: ImportDuration[];
  /** Raw V8 script coverage collected for this file, when coverage is enabled. */
  coverage?: V8CoverageScript[];
  /** Instrumented original-source counters from the optional Istanbul provider. */
  istanbulCoverage?: Record<string, unknown>;
}

/** Accumulated phase times; phases overlap and parallel work may exceed wall time. */
export interface DurationBreakdown {
  /** Launching an isolated worker and preparing its server. */
  workerMs?: number;
  transformMs: number;
  setupMs: number;
  importMs: number;
  testsMs: number;
  environmentMs: number;
}

export interface ImportDuration {
  id: string;
  selfMs: number;
  totalMs: number;
  transformMs: number;
}

export interface OpenTelemetryOptions {
  enabled?: boolean;
  /** Native Node module exporting a started SDK with shutdown(). */
  sdkPath?: string;
  /** Optional browser SDK module served by the project's dev server. */
  browserSdkPath?: string;
}

export interface ExperimentalOptions {
  /** Show phase shares and performance suggestions in the default reporter. */
  diagnostics?: boolean;
  /** Collect module timings. Set print to show the slowest modules. */
  importDurations?: boolean | { print?: boolean; limit?: number };
  /** One SDK configuration for the entire workspace. */
  openTelemetry?: OpenTelemetryOptions;
}

export interface RunSummary {
  totalFiles: number;
  failedFiles: number;
  passedTests: number;
  failedTests: number;
  skippedTests: number;
  todoTests: number;
  durationMs: number;
  durationBreakdown?: DurationBreakdown;
}

export interface Reporter {
  onStart?(fileCount: number, root: string): void | Promise<void>;
  onFileDone?(file: FileResult): void | Promise<void>;
  /** Print/emit the final summary and optionally return aggregate stats. */
  onFinished?(files: FileResult[], summary: RunSummary): void | Promise<void>;
}

/** Lightning-specific test options layered on top of the Nasti config. */
export interface TestOptions {
  /** Base directory for test discovery, relative to the project root. */
  dir?: string;
  /** Glob(s) for discovering spec files. */
  include?: string[];
  /** Glob(s) excluded from discovery. */
  exclude?: string[];
  /** Display name and inline projects, matching Vitest's current config shape. */
  name?: ProjectName;
  projects?: ProjectEntry[];
  /** Maximum files executing concurrently. poolOptions remains a legacy alias. */
  maxWorkers?: number;
  /** Set false to run one file at a time without giving up isolation. */
  fileParallelism?: boolean;
  /** Node arguments for isolated threads and forks. */
  execArgv?: string[];
  experimental?: ExperimentalOptions;
  /** Run declaration test files through TypeScript, never through the runtime. */
  typecheck?: { enabled?: boolean; tsconfig?: string };
  /** Benchmark JSON baseline paths and maximum allowed throughput regression (%). */
  benchmark?: { baseline?: string; compare?: string; threshold?: number };
  /** Output file for machine-readable reporters, or a path per reporter. */
  outputFile?: string | Partial<Record<BuiltinReporter, string>>;
  /** Inject `test`/`expect`/... onto `globalThis` (Vitest `globals`). Default false. */
  globals?: boolean;
  /** Enable the live Test UI in watch mode. */
  ui?: boolean;
  /** Milliseconds to batch filesystem events before a watch rerun (workspace root, default 100). */
  watchDebounce?: number;
  /** Open the Test UI in the default browser. Defaults to true in an interactive terminal. */
  open?: boolean;
  /** Default per-test timeout in ms. Default 5000. */
  testTimeout?: number;
  /** Only run tests whose full name matches this substring/pattern. */
  testNamePattern?: string | RegExp;
  /** Reporter ids or custom reporter instances. */
  reporters?: ReporterConfig[];
  /** Execution pool. Defaults to worker threads. */
  pool?: TestPool;
  /** Worker pool options. */
  poolOptions?: PoolOptions;
  /** File-level process/thread isolation. Default true. */
  isolate?: boolean;
  /** Default retry count for failing tests. */
  retry?: number;
  /** Default repeat count for tests. */
  repeats?: number;
  /** Update mismatched snapshots. */
  update?: boolean;
  /** Directory name for colocated snapshots. Default `__snapshots__`. */
  snapshotDir?: string;
  /** Runtime environment for test files. Default `node`. */
  environment?: TestEnvironment;
  /** Browser mode (run spec files in real browsers via Playwright). */
  browser?: BrowserOptions;
  /** V8/Istanbul-compatible coverage options. */
  coverage?: CoverageOptions;
  /** CI sharding, e.g. `{ index: 1, count: 4 }` for `--shard=1/4`. */
  shard?: ShardOptions;
}

/** User-facing Lightning config: a Nasti config with a `test` block. */
export interface LightningConfig extends NastiConfig {
  test?: TestOptions;
  /** Multi-project config. Each project is resolved and run with inherited defaults. */
  projects?: ProjectEntry[];
}

/** Fully-resolved config the orchestrator runs against. */
export interface ResolvedLightningConfig {
  root: string;
  dir: string;
  fileParallelism: boolean;
  execArgv?: string[];
  experimental: {
    diagnostics: boolean;
    suggestSharedRunner: boolean;
    importDurations?: { print: boolean; limit: number };
    openTelemetry?: { sdkPath: string; browserSdkPath?: string };
  };
  include: string[];
  exclude: string[];
  typecheck: { enabled: boolean; tsconfig?: string };
  benchmark: { baseline?: string; compare?: string; threshold?: number };
  outputFile?: string | Partial<Record<BuiltinReporter, string>>;
  globals: boolean;
  ui: boolean;
  watchDebounce: number;
  open: boolean;
  testTimeout: number;
  testNamePattern?: RegExp;
  reporters: ReporterConfig[];
  pool: TestPool;
  poolOptions: Required<PoolOptions>;
  isolate: boolean;
  retry: number;
  repeats: number;
  updateSnapshots: boolean;
  snapshotDir: string;
  environment: TestEnvironment;
  browser: {
    enabled: boolean;
    provider: BrowserProviderName;
    instances: Array<BrowserInstanceOptions & { name: string; headless: boolean }>;
    trace: "off" | "on" | "failure-only";
  };
  coverage: Required<Omit<CoverageOptions, "thresholds">> & {
    thresholds?: CoverageThresholds;
  };
  shard?: ShardOptions;
  projectName?: string;
  /** The inline Nasti config forwarded to `createServer`. */
  nasti: NastiConfig;
}
