import path from "node:path";
import type { createServer } from "@nasti-toolchain/nasti";
import type { DurationBreakdown, FileResult, ResolvedLightningConfig, TestError } from "../types.ts";
import { finishCollection, startCollection } from "./collect.ts";
import { runSuiteTree } from "./run.ts";
import { installGlobals } from "./globals.ts";
import { cleanupViState } from "../mock/index.ts";
import {
  finishSnapshotFile,
  setCurrentSnapshotTest,
  startSnapshotFile,
} from "../snapshot/index.ts";
import { CoverageSession } from "../coverage/index.ts";
import { resolveFileEnvironment, setupEnvironment } from "../environments/index.ts";
import type { V8CoverageScript } from "../types.ts";
import { captureUnhandledErrors, unhandledErrorResults } from "./unhandled.ts";
import { enrichCoverage } from "../node/test-server.ts";
import { startIstanbulCoverage, finishIstanbulCoverage } from "../coverage/istanbul-core.ts";
import { getTransformDuration, prepareTransformTiming, profileImports } from "../utils/transform-timing.ts";
import { startImportTiming } from "./import-timing.ts";
import type { Trace } from "./trace.ts";

type DevServer = Awaited<ReturnType<typeof createServer>>;

function fileToUrl(root: string, file: string): string {
  return "/" + path.relative(root, file).split(path.sep).join("/");
}

function toError(value: unknown): TestError {
  if (value instanceof Error) return { message: value.message, stack: value.stack ?? "" };
  return { message: String(value) };
}

export interface RunTestFileOptions {
  config: ResolvedLightningConfig;
  file: string;
  server: DevServer;
  hasGlobalOnly: boolean;
  trace: Trace;
}

export function runTestFile(options: RunTestFileOptions): Promise<FileResult> {
  const { config, file } = options;
  return options.trace.file({
    "test.file": path.relative(config.root, file),
    "test.project": config.projectName,
  }, trace => executeFile(options, trace));
}

async function executeFile({ config, file, server, hasGlobalOnly }: RunTestFileOptions, trace: Trace): Promise<FileResult> {
  const start = performance.now();
  const durationBreakdown: DurationBreakdown = {
    transformMs: 0,
    setupMs: 0,
    importMs: 0,
    testsMs: 0,
    environmentMs: 0,
  };
  const environment = await resolveFileEnvironment(config, file);
  let env: Awaited<ReturnType<typeof setupEnvironment>> | undefined;
  let coverage: CoverageSession | undefined;
  let restoreGlobals: (() => void) | undefined;
  const unhandled = captureUnhandledErrors();
  let result: FileResult;
  let importDurations: FileResult["importDurations"];

  async function phase<T>(name: "environment" | "setup" | "import" | "tests", work: (scope: Trace) => Promise<T>) {
    const transforms = getTransformDuration(server, "ssr");
    const from = performance.now();
    try {
      return await trace.run(name, {}, work);
    } finally {
      const elapsed = performance.now() - from;
      // Transforms happen inside module loading (including dynamic imports
      // during tests). Don't count their wait a second time in the phase share.
      const transformed = getTransformDuration(server, "ssr") - transforms;
      durationBreakdown.transformMs += transformed;
      durationBreakdown[`${name}Ms`] += Math.max(0, elapsed - transformed);
    }
  }

  async function stopCoverage(): Promise<V8CoverageScript[] | undefined> {
    if (!coverage) return undefined;
    const current = coverage;
    coverage = undefined;
    return enrichCoverage(server, await current.stop());
  }

  try {
    env = await phase("environment", () => setupEnvironment(environment));
    await phase("setup", async () => {
      if (config.coverage.enabled && config.coverage.provider === "istanbul") startIstanbulCoverage();
      if (config.coverage.enabled && config.coverage.provider === "v8") {
        coverage = new CoverageSession(config.root);
        await coverage.start();
      }
      if (config.globals) restoreGlobals = installGlobals();

      startCollection();
      startSnapshotFile({
        testFile: file,
        snapshotDir: config.snapshotDir,
        update: config.updateSnapshots,
      });

      await prepareTransformTiming(server, "ssr");
    });
    const profile = config.experimental.importDurations && profileImports(server, "ssr");
    const finish = profile && startImportTiming();
    try {
      await phase("import", () => server.ssrLoadModule(fileToUrl(config.root, file)));
    } finally {
      if (profile && finish) importDurations = profile(finish());
    }
    const { root, hasOnly } = finishCollection();
    const results = await phase("tests", async scope => {
      const tests = await runSuiteTree(root, {
        trace: scope,
        hasOnly: hasOnly || hasGlobalOnly,
        defaultTimeout: config.testTimeout,
        retry: config.retry,
        repeats: config.repeats,
        ...(config.testNamePattern ? { namePattern: config.testNamePattern } : {}),
        onTestStart: (name) => setCurrentSnapshotTest(name),
        onTestEnd: () => setCurrentSnapshotTest(undefined),
      });
      await unhandled.drain();
      return tests;
    });
    results.push(...unhandledErrorResults(unhandled.errors));
    const coverageScripts = await stopCoverage();
    result = {
      filepath: file,
      results,
      ...(hasOnly || hasGlobalOnly || config.testNamePattern ? { partial: true } : {}),
      durationMs: 0,
      durationBreakdown,
      environment,
      ...(unhandled.errors.length ? { unhandledErrors: unhandled.errors } : {}),
      ...(config.projectName ? { projectName: config.projectName } : {}),
      ...(coverageScripts ? { coverage: coverageScripts } : {}),
      ...(config.coverage.enabled && config.coverage.provider === "istanbul" ? { istanbulCoverage: finishIstanbulCoverage() } : {}),
    };
  } catch (err) {
    const coverageScripts = await stopCoverage().catch(() => undefined);
    result = {
      filepath: file,
      results: [],
      error: toError(err),
      durationMs: 0,
      durationBreakdown,
      environment,
      ...(config.projectName ? { projectName: config.projectName } : {}),
      ...(coverageScripts ? { coverage: coverageScripts } : {}),
      ...(config.coverage.enabled && config.coverage.provider === "istanbul" ? { istanbulCoverage: finishIstanbulCoverage() } : {}),
    };
  } finally {
    await stopCoverage().catch(() => undefined);
    unhandled.close();
    restoreGlobals?.();
    finishSnapshotFile();
    cleanupViState();
    await phase("environment", async () => env?.teardown());
  }
  if (importDurations) result.importDurations = importDurations;
  result.durationMs = performance.now() - start;
  return result;
}
