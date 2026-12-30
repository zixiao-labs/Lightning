/**
 * Orchestrator: resolve config → discover specs → run files through the selected
 * pool → aggregate reporter output → return summary/exit information.
 */
import path from "node:path";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import type { FileResult, RunSummary } from "../types.ts";
import {
  resolveWorkspace,
  type ConfigOverrides,
} from "../config/resolve.ts";
import { reportRunCoverage } from "./run-coverage.ts";
import { discover, discoverRuntime, filterFiles, TYPECHECK_INCLUDE } from "./discover.ts";
import { loadFailureHistory } from "./last-failed.ts";
import { createReporterManager } from "../reporters/index.ts";
import { createRunSummary, fileFailed } from "../reporters/summary.ts";
import { runFilesInPool, type RunPoolOptions } from "./pool.ts";
import { applyShard } from "./sharding.ts";
import { detectGlobalOnly } from "./only.ts";
import { withTelemetry } from "./telemetry.ts";
import type { Trace } from "../runtime/trace.ts";
import type { BenchmarkBaseline } from "../bench/runner.ts";

export interface RunResult {
  summary: RunSummary;
  files: FileResult[];
}

async function runSingleConfig(
  plan: RunPoolOptions & { typeFiles: string[]; projectFiles: number },
): Promise<FileResult[]> {
  const { config, overrides, files, typeFiles, projectFiles, onFileDone } = plan;
  if (overrides.lastFailed && !files.length && !typeFiles.length) return [];
  const runFiles = config.browser.enabled
    ? (await import("../browser/pool.ts")).runFilesInBrowser
    : runFilesInPool;
  const fileResults = await runFiles(plan);
  let typeResults: FileResult[] = [];
  if (typeFiles.length) {
    const { runTypechecks } = await import("../typecheck/index.ts");
    typeResults = await runTypechecks(typeFiles, config, config.typecheck);
    for (const file of typeResults) await onFileDone(file);
  }
  const { failure } = await reportRunCoverage(config, fileResults, projectFiles, plan.trace);
  fileResults.push(...typeResults);
  if (failure) {
    fileResults.push(failure);
    await onFileDone(failure);
  }

  return fileResults;
}

export async function runTests(
  overrides: ConfigOverrides = {},
  fileFilters: string[] = [],
  workspace?: Awaited<ReturnType<typeof resolveWorkspace>>,
): Promise<RunResult> {
  const resolved = workspace ?? await resolveWorkspace(overrides);
  return withTelemetry(resolved.rootConfig.experimental.openTelemetry?.sdkPath, telemetry =>
    telemetry.run("run", { "test.watch": false }, trace => runWorkspace(resolved, overrides, fileFilters, trace)));
}

async function runWorkspace(
  { entries, rootConfig }: Awaited<ReturnType<typeof resolveWorkspace>>,
  overrides: ConfigOverrides,
  fileFilters: string[],
  trace: Trace,
): Promise<RunResult> {
  if (rootConfig.ui && (!overrides.lastFailed || overrides.ui === true)) {
    throw new Error("Test UI requires watch mode. Use lightning --ui or lightning watch --ui.");
  }
  const reporter = await createReporterManager(rootConfig, entries.map(entry => entry.config));
  const history = await loadFailureHistory(rootConfig.root).catch((error) => {
    if (overrides.lastFailed) throw error;
    console.warn(`[lightning] ${error.message}; continuing without failure history.`);
    return undefined;
  });
  const shards = await Promise.all(entries.map(async (entry) => {
    const allFiles = await discoverRuntime(entry.config, []);
    return {
      ...entry,
      projectFiles: allFiles.length,
      files: applyShard(filterFiles(allFiles, fileFilters), entry.config.shard),
      typeFiles: entry.config.typecheck.enabled
        ? applyShard(await discover(entry.config, fileFilters, TYPECHECK_INCLUDE), entry.config.shard)
        : [],
    };
  }));
  const plans = overrides.lastFailed && history ? shards.map((entry) => ({
    ...entry,
    files: history.select(entry.config, entry.files),
    typeFiles: history.select(entry.config, entry.typeFiles, true),
  })) : shards;
  const hasGlobalOnly = await detectGlobalOnly(plans.flatMap((plan) => plan.files));
  await reporter.onStart(plans.reduce((count, plan) => count + plan.files.length * (plan.config.browser.enabled ? plan.config.browser.instances.length : 1) + plan.typeFiles.length, 0), rootConfig.root);
  const start = performance.now();
  const files: FileResult[] = [];
  const onFileDone = (file: FileResult) => reporter.onFileDone(file);
  for (const plan of plans) {
    const results = await runSingleConfig({ ...plan, hasGlobalOnly, onFileDone, trace });
    history?.record(plan.config, results, new Set([...plan.files, ...plan.typeFiles]));
    files.push(...results);
  }
  const summary = createRunSummary(files, performance.now() - start);
  trace.summary(summary);
  await history?.save();
  await reporter.onFinished(files, summary);
  return { summary, files };
}

export async function runBenchmarkTests(
  overrides: ConfigOverrides = {},
  fileFilters: string[] = [],
): Promise<RunResult> {
  const { runBenchmarks, BENCH_INCLUDE, formatBenchmarkReport } = await import("../bench/runner.ts");
  const { entries, rootConfig } = await resolveWorkspace(overrides);
  const reporter = await createReporterManager(rootConfig);
  const plans = await Promise.all(entries.map(async ({ config }) => ({
    config, files: applyShard(await discover(config, fileFilters, BENCH_INCLUDE), config.shard),
  })));
  await reporter.onStart(plans.reduce((count, plan) => count + plan.files.length, 0), rootConfig.root);
  const start = performance.now();
  const results: FileResult[] = [];
  let baseline: BenchmarkBaseline | undefined;
  if (rootConfig.benchmark.compare) {
    baseline = JSON.parse(await readFile(path.resolve(rootConfig.root, rootConfig.benchmark.compare), "utf8")) as BenchmarkBaseline;
    if (baseline.version !== 1 || !baseline.benchmarks || typeof baseline.benchmarks !== "object") throw new Error("Invalid benchmark baseline");
  }
  const output: BenchmarkBaseline = { version: 1, benchmarks: {} };
  const hasGlobalOnly = await detectGlobalOnly(plans.flatMap((plan) => plan.files), "bench");
  for (const { config, files } of plans) {
    if (config.browser.enabled) throw new Error("Benchmarks currently require the Node runner; disable browser mode.");
    const { files: fileResults, benchmarks } = await runBenchmarks(files, config, {
      hasGlobalOnly,
      ...(baseline ? { baseline } : {}),
      ...(config.benchmark.threshold !== undefined ? { threshold: config.benchmark.threshold } : {}),
    });
    Object.assign(output.benchmarks, benchmarks);
    for (const file of fileResults) await reporter.onFileDone(file);
    results.push(...fileResults);
  }
  if (rootConfig.benchmark.baseline && !results.some(fileFailed)) {
    const target = path.resolve(rootConfig.root, rootConfig.benchmark.baseline);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, JSON.stringify(output, null, 2) + "\n");
  }
  if (rootConfig.reporters.includes("default") || rootConfig.reporters.includes("verbose")) console.log(formatBenchmarkReport(results));
  const summary = createRunSummary(results, performance.now() - start);
  await reporter.onFinished(results, summary);
  return { files: results, summary };
}
