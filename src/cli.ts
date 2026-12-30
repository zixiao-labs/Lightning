/**
 * Lightning CLI — mirrors Vitest's command/flag surface (via `cac`), with ⚡️ as the
 * only added branding.
 *
 *   lightning            # watch in a TTY, run-once in CI/non-TTY (like bare `vitest`)
 *   lightning watch      # always watch
 *   lightning run        # always run once and exit
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cac } from "cac";
import c from "tinyrainbow";
import type { ConfigOverrides } from "./config/resolve.ts";
import type {
  BrowserName,
  CoverageProvider,
  CoverageReporter,
  TestEnvironment,
  TestPool,
} from "./types.ts";

function readVersion(): string {
  try {
    const pkgUrl = new URL("../package.json", import.meta.url);
    const pkg = JSON.parse(readFileSync(fileURLToPath(pkgUrl), "utf-8")) as {
      version?: string;
    };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

interface CliFlags {
  root?: string;
  dir?: string;
  profile?: boolean;
  diagnostics?: boolean;
  importDurations?: boolean;
  openTelemetry?: boolean;
  fileParallelism?: boolean;
  config?: string;
  testNamePattern?: string;
  globals?: boolean;
  reporter?: string;
  silent?: boolean;
  pool?: TestPool;
  maxWorkers?: string | number;
  isolate?: boolean;
  environment?: TestEnvironment;
  retry?: string | number;
  repeats?: string | number;
  testTimeout?: string | number;
  update?: boolean;
  browser?: boolean;
  browserName?: string | string[];
  headed?: boolean;
  coverage?: boolean;
  coverageProvider?: CoverageProvider;
  coverageReporter?: string | string[];
  coverageReportsDirectory?: string;
  shard?: string;
  watch?: boolean;
  watchDebounce?: string | number;
  ui?: boolean;
  open?: boolean;
  lastFailed?: boolean;
  clearScreen?: boolean;
  typecheck?: boolean;
  tsconfig?: string;
  project?: string;
  outputFile?: string;
  baseline?: string;
  compare?: string;
  regressionThreshold?: string | number;
}

function toNumber(
  value: string | number | undefined,
  name: string,
): number | undefined {
  if (value === undefined) return undefined;
  const parsed = typeof value === "number" ? value : Number(value);
  // maxWorkers/retry/repeats/testTimeout are all non-negative integer counts.
  if (!Number.isInteger(parsed) || parsed < 0)
    throw new Error(`Invalid ${name}: ${value} (expected a non-negative integer)`);
  return parsed;
}

function toStringArray(value: string | string[] | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const values = Array.isArray(value) ? value : [value];
  return values.flatMap((item) =>
    item.split(",").map((v) => v.trim()).filter(Boolean),
  );
}

function parseShard(value: string | undefined): ConfigOverrides["shard"] {
  if (value === undefined) return undefined;
  const match = /^(\d+)\/(\d+)$/.exec(value.trim());
  if (!match) throw new Error(`Invalid --shard: ${value} (expected N/M, e.g. 1/4)`);
  const index = Number(match[1]);
  const count = Number(match[2]);
  if (!Number.isInteger(index) || !Number.isInteger(count) || index < 1 || count < 1 || index > count) {
    throw new Error(`Invalid --shard: ${value} (expected 1 <= N <= M)`);
  }
  return { index, count };
}

function toOverrides(flags: CliFlags): ConfigOverrides {
  const o: ConfigOverrides = {};
  if (flags.root !== undefined) o.root = flags.root;
  if (flags.dir !== undefined) o.dir = flags.dir;
  if (flags.fileParallelism !== undefined) o.fileParallelism = flags.fileParallelism;
  const diagnostics = flags.diagnostics ?? flags.profile;
  const importDurations = flags.importDurations ?? flags.profile;
  if (diagnostics !== undefined) o.diagnostics = diagnostics;
  if (importDurations !== undefined) o.importDurations = importDurations;
  if (flags.openTelemetry !== undefined) o.openTelemetry = flags.openTelemetry;
  if (flags.config !== undefined) o.config = flags.config;
  if (flags.testNamePattern !== undefined)
    o.testNamePattern = flags.testNamePattern;
  if (flags.globals !== undefined) o.globals = flags.globals;
  if (flags.ui !== undefined) o.ui = flags.ui;
  const watchDebounce = toNumber(flags.watchDebounce, "--watch-debounce");
  if (watchDebounce !== undefined) o.watchDebounce = watchDebounce;
  if (flags.open !== undefined) o.open = flags.open;
  if (flags.lastFailed !== undefined) o.lastFailed = flags.lastFailed;
  if (flags.reporter !== undefined) o.reporter = flags.reporter;
  if (flags.typecheck !== undefined) o.typecheck = flags.typecheck;
  if (flags.tsconfig !== undefined) o.tsconfig = flags.tsconfig;
  if (flags.project !== undefined) o.project = flags.project;
  if (flags.outputFile !== undefined) o.outputFile = flags.outputFile;
  if (flags.baseline !== undefined) o.benchmarkBaseline = flags.baseline;
  if (flags.compare !== undefined) o.benchmarkCompare = flags.compare;
  if (flags.regressionThreshold !== undefined) {
    const threshold = Number(flags.regressionThreshold);
    if (!Number.isFinite(threshold) || threshold < 0) throw new Error("Invalid --regression-threshold: expected a non-negative percentage");
    o.benchmarkThreshold = threshold;
  }
  if (flags.silent !== undefined) o.silent = flags.silent;
  if (flags.pool !== undefined) o.pool = flags.pool;
  const maxWorkers = toNumber(flags.maxWorkers, "--maxWorkers");
  if (maxWorkers !== undefined) o.maxWorkers = maxWorkers;
  if (flags.isolate !== undefined) o.isolate = flags.isolate;
  if (flags.environment !== undefined) o.environment = flags.environment;
  const retry = toNumber(flags.retry, "--retry");
  if (retry !== undefined) o.retry = retry;
  const repeats = toNumber(flags.repeats, "--repeats");
  if (repeats !== undefined) o.repeats = repeats;
  const testTimeout = toNumber(flags.testTimeout, "--test-timeout");
  if (testTimeout !== undefined) o.testTimeout = testTimeout;
  if (flags.update !== undefined) o.update = flags.update;
  if (flags.browser !== undefined) o.browser = flags.browser;
  const browserName = toStringArray(flags.browserName) as BrowserName[] | undefined;
  if (browserName !== undefined) o.browserName = browserName;
  if (flags.headed !== undefined) o.headed = flags.headed;
  if (flags.coverage !== undefined) o.coverage = flags.coverage;
  if (flags.coverageProvider !== undefined) o.coverageProvider = flags.coverageProvider;
  const coverageReporter = toStringArray(flags.coverageReporter) as CoverageReporter[] | undefined;
  if (coverageReporter !== undefined) o.coverageReporter = coverageReporter;
  if (flags.coverageReportsDirectory !== undefined)
    o.coverageReportsDirectory = flags.coverageReportsDirectory;
  const shard = parseShard(flags.shard);
  if (shard) o.shard = shard;
  return o;
}

async function run(filters: string[], flags: CliFlags, mode: "auto" | "run" | "watch" | "bench"): Promise<void> {
  try {
    const overrides = toOverrides(flags);
    if (flags.lastFailed) {
      if (mode === "watch" || flags.watch === true || flags.ui === true) {
        throw new Error("--last-failed is run-only and cannot be combined with watch mode or --ui.");
      }
      overrides.ui = false;
    }
    const { resolveWorkspace } = await import("./config/resolve.ts");
    const workspace = mode === "bench" ? undefined : await resolveWorkspace(overrides);
    if (workspace && (mode === "watch" || (mode === "auto" && !flags.lastFailed
      && (flags.watch ?? (workspace.rootConfig.ui || Boolean(process.stdin.isTTY && !process.env.CI)))))) {
      const { watchTests } = await import("./node/watch.ts");
      await watchTests({ workspace, fileFilters: filters, clearScreen: flags.clearScreen ?? true });
      return;
    }
    const { runTests, runBenchmarkTests } = await import("./node/orchestrator.ts");
    const { summary } = await (mode === "bench"
      ? runBenchmarkTests(overrides, filters)
      : runTests(overrides, filters, workspace));
    process.exitCode =
      summary.failedFiles > 0 || summary.failedTests > 0 ? 1 : 0;
  } catch (err) {
    console.error(
      c.red("⚡️ lightning crashed:"),
      err instanceof Error ? err.stack : err,
    );
    process.exitCode = 1;
  }
}

const cli = cac("lightning");

function withBaseFlags<T extends ReturnType<typeof cli.command>>(cmd: T): T {
  return cmd
    .option("-r, --root <path>", "Project root directory")
    .option("--dir <path>", "Test discovery directory relative to the project root")
    .option("-c, --config <path>", "Path to a config file")
    .option(
      "-t, --testNamePattern <pattern>",
      "Run only tests whose name matches the pattern",
    )
    .option("--globals", "Inject test APIs (test/expect/...) onto globalThis")
    .option("--reporter <name>", "Reporter to use")
    .option("--output-file <path>", "JSON/JUnit reporter output path")
    .option("-p, --project <name>", "Run only the named project")
    .option("--typecheck", "Also check *.test-d.ts and *.spec-d.ts without executing them")
    .option("--tsconfig <path>", "Type-test TypeScript config")
    .option("--pool <pool>", "Execution pool: threads, forks, or inline")
    .option(
      "--maxWorkers <number>",
      "Maximum number of test files running at once",
    )
    .option("--isolate", "Use isolated workers; --no-isolate shares an inline runner")
    .option("--environment <name>", "Test environment: node, jsdom, happy-dom, or edge-runtime")
    .option("--retry <number>", "Retry failing tests this many times")
    .option("--repeats <number>", "Repeat each test this many times")
    .option("--test-timeout <ms>", "Default per-test timeout in milliseconds")
    .option("-u, --update", "Update snapshots")
    .option("--silent", "Silence Nasti server output") as T;
}

function withRunOnlyFlags<T extends ReturnType<typeof cli.command>>(cmd: T): T {
  return cmd
    .option("--file-parallelism", "Use --no-file-parallelism to serialize files without sharing state")
    .option("--profile", "Show performance diagnostics and the slowest module imports")
    .option("--diagnostics", "Show phase percentages and performance hints")
    .option("--import-durations", "Print module import durations")
    .option("--open-telemetry", "Enable tracing with experimental.openTelemetry.sdkPath")
    .option("--browser", "Run tests in a real browser (Playwright)")
    .option("--last-failed", "Run only files that failed in their most recent one-shot run")
    .option("--browser-name <name>", "Browser(s) to run in: chromium, firefox, webkit (comma-separated)")
    .option("--headed", "Launch browsers with a visible window")
    .option("--coverage", "Enable coverage collection")
    .option("--coverage-provider <provider>", "Coverage provider: v8 or istanbul")
    .option("--coverage-reporter <reporter>", "Coverage reporter(s): text, html, lcov, json")
    .option("--coverage-reports-directory <dir>", "Coverage output directory")
    .option("--shard <shard>", "Run a CI shard, e.g. 1/4") as T;
}

function withWatchFlags<T extends ReturnType<typeof cli.command>>(cmd: T): T {
  return cmd
    .option("-w, --watch", "Rerun tests on file change (default in a TTY; use --no-watch to disable)")
    .option("--watch-debounce <ms>", "Batch file changes before a watch rerun (default 100 ms)")
    .option("--ui", "Start the live Test UI (requires watch mode)")
    .option("--open", "Open the Test UI in the default browser; use --no-open to print the URL only")
    .option("--no-clearScreen", "Keep the terminal scrollback between reruns") as T;
}

// Shared flag definitions (kept identical across the default + `run` commands).
function withFlags<T extends ReturnType<typeof cli.command>>(cmd: T): T {
  return withWatchFlags(withRunOnlyFlags(withBaseFlags(cmd)));
}

withFlags(cli.command("run [...filters]", "Run tests once and exit")).action(
  (filters: string[], flags: CliFlags) => run(filters, flags, "run"),
);

withFlags(
  cli.command("watch [...filters]", "Rerun affected tests on file change"),
).action((filters: string[], flags: CliFlags) => run(filters, flags, "watch"));

withBaseFlags(cli.command("bench [...filters]", "Run Tinybench benchmarks once"))
  .option("--shard <shard>", "Run a CI shard, e.g. 1/4")
  .option("--baseline <path>", "Write a benchmark JSON baseline")
  .option("--compare <path>", "Compare against a benchmark JSON baseline")
  .option("--regression-threshold <percent>", "Maximum allowed throughput loss (default 10)")
  .action((filters: string[], flags: CliFlags) => run(filters, flags, "bench"));

// Bare `lightning [...filters]`: watch in a TTY, run once otherwise.
withFlags(
  cli.command("[...filters]", "Run tests (watch in a TTY, run once in CI)"),
).action((filters: string[], flags: CliFlags) => run(filters, flags, "auto"));

cli.help((sections) => {
  sections.unshift({
    body:
      c.bold(c.yellow("⚡️ Lightning")) +
      c.dim(" — a next-generation test framework"),
  });
  return sections;
});
cli.version(readVersion());

// CAC canonicalizes declared option names before parsing, but not the argv
// keys it uses to recognize booleans. Normalize only flag names, not their
// values, so `--last-failed spec.ts` retains `spec.ts` as a positional filter.
const experimentalFlags = new Map([
  ["experimental.importDurations.print", "importDurations"],
  ["experimental.diagnostics", "diagnostics"],
  ["experimental.openTelemetry.enabled", "openTelemetry"],
]);
let optionsEnded = false;
cli.parse(process.argv.map((arg, index) => {
  if (index < 2) return arg;
  if (arg === "--") optionsEnded = true;
  if (optionsEnded) return arg;
  return arg.replace(/^(--(?:no-)?)([^=]+)/, (_match, prefix: string, name: string) => {
    const key = name.replace(/-([a-z])/g, (_dash, letter: string) => letter.toUpperCase());
    return prefix + (experimentalFlags.get(key) ?? key);
  });
}));
