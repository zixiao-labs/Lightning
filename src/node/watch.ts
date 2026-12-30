import path from "node:path";
import readline from "node:readline";
import { randomUUID } from "node:crypto";
import type { resolveWorkspace } from "../config/resolve.ts";
import type { FileResult, TestError } from "../types.ts";
import type { FileView, RunRequest, WatchView } from "../ui/protocol.ts";
import { createReporterManager } from "../reporters/index.ts";
import { createRunSummary, fileFailed } from "../reporters/summary.ts";
import { topImports } from "../reporters/performance.ts";
import { detectGlobalOnly } from "./only.ts";
import { discoverRuntime, filterFiles } from "./discover.ts";
import { applyShard } from "./sharding.ts";
import { normalizePath } from "./path-utils.ts";
import { checkCoverageOutputConflicts, reportRunCoverage } from "./run-coverage.ts";
import { createWatchProject, type WatchProject } from "./watch-project.ts";
import { withTelemetry } from "./telemetry.ts";
import type { Trace } from "../runtime/trace.ts";
import { realClearTimeout, realSetTimeout } from "../utils/real-timers.ts";

interface Target {
  id: string;
  results: Map<string, FileResult>;
  pending: Set<string>;
}

interface ProjectState {
  runner: WatchProject;
  targets: Map<string, Target>;
  coverageFailure: FileResult | undefined;
}

const stripCoverage = ({ coverage: _v8, istanbulCoverage: _istanbul, ...file }: FileResult) => file;
const errorInfo = ({ message, stack }: TestError) => ({ message, ...(stack ? { stack } : {}) });
const instanceNames = (config: WatchProject["config"]) =>
  config.browser.enabled ? config.browser.instances.map(({ name }) => name) : [""];

export interface WatchOptions {
  workspace: Awaited<ReturnType<typeof resolveWorkspace>>;
  fileFilters: string[];
  clearScreen?: boolean;
}

export function watchTests(options: WatchOptions): Promise<void> {
  return withTelemetry(options.workspace.rootConfig.experimental.openTelemetry?.sdkPath,
    telemetry => watchWorkspace(options, telemetry));
}

async function watchWorkspace({ workspace, fileFilters, clearScreen = true }: WatchOptions, telemetry: Trace) {
  const { entries, rootConfig } = workspace;
  if (entries.some(({ config }) => config.typecheck.enabled)) {
    throw new Error("Type tests are run-only; use lightning run --typecheck.");
  }
  checkCoverageOutputConflicts(entries.map(({ config }) => config));
  const abort = new AbortController();
  const { signal } = abort;
  const projects: ProjectState[] = [];
  let ready = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> | undefined;
  let ui: { close(): Promise<void> } | undefined;
  let requestAll = true;
  let snapshotScopes: string[][] = [];
  let requests = new Set<string>();
  let filenameFilters = fileFilters;
  let namePattern: RegExp | null | undefined;
  let prompt: readline.Interface | undefined;
  let revision = 0;
  let completed = 0;
  let scheduled = 0;
  let duration = 0;
  let running = false;
  let errors: string[] = [];
  let previousGlobalOnly: boolean | undefined;
  const focusByFile = new Map<string, { version: string; focused: boolean }>();
  const browserOnly = entries.every(({ config }) => config.browser.enabled);

  function coverageFailures() {
    return projects.flatMap(({ coverageFailure }) => coverageFailure ? [coverageFailure] : []);
  }

  function lastResults() {
    return [
      ...projects.flatMap(({ targets }) => [...targets.values()].flatMap((target) => [...target.results.values()])),
      ...coverageFailures(),
    ];
  }

  function view(): WatchView {
    const files: FileView[] = [];
    for (const { runner: { config }, targets } of projects) for (const [file, target] of targets) {
      for (const instance of instanceNames(config)) {
        const result = target.results.get(instance);
        files.push({
          target: target.id,
          path: normalizePath(path.relative(rootConfig.root, file)),
          ...(config.projectName ? { project: config.projectName } : {}),
          ...(instance ? { instance } : {}),
          state: target.pending.has(instance) || !result ? "queued" : fileFailed(result) ? "fail"
            : result.results.some((test) => test.state === "pass") ? "pass"
              : result.results.some((test) => test.state === "todo") ? "todo" : "skip",
          durationMs: result?.durationMs ?? 0,
          ...(result?.durationBreakdown ? { durationBreakdown: result.durationBreakdown } : {}),
          ...(result?.importDurations ? { importDurations: result.importDurations } : {}),
          errors: [...(result?.error ? [result.error] : []), ...result?.unhandledErrors ?? []].map(errorInfo),
          tests: (result?.results ?? []).map(({ error, attempts, ...test }) => ({
            ...test,
            ...(error ? { error: errorInfo(error) } : {}),
            ...(attempts ? { attempts: attempts.map(({ error, ...attempt }) => ({
              ...attempt, ...(error ? { error: errorInfo(error) } : {}),
            })) } : {}),
          })),
          ...(result?.browserTrace ? { trace: result.browserTrace } : {}),
        });
      }
    }
    return { revision, title: path.basename(rootConfig.root), running, completed, scheduled,
      summary: createRunSummary(lastResults(), duration),
      errors: [...errors, ...coverageFailures().flatMap(({ error, projectName }) =>
        error ? [`${projectName ? `[${projectName}] ` : ""}${error.message}`] : [])],
      files };
  }

  function request(action: RunRequest, fromTerminal = false): boolean {
    if (signal.aborted) return false;
    if (action.kind === "file") {
      const exists = projects.some(({ targets }) => [...targets.values()].some(({ id }) => id === action.target));
      if (!exists) return false;
      requests.add(action.target);
    } else if (action.kind === "failed") {
      for (const { targets } of projects) for (const target of targets.values()) {
        if ([...target.results.values()].some(fileFailed)) requests.add(target.id);
      }
      if (!requests.size) {
        if (fromTerminal) process.stdout.write("No failed tests — nothing to rerun.\n");
        return true;
      }
    } else if (action.kind === "snapshots") {
      snapshotScopes.push(filenameFilters);
    } else {
      requestAll = true;
    }
    drain();
    return true;
  }

  function changed() {
    if (signal.aborted) return;
    if (timer) realClearTimeout(timer);
    timer = realSetTimeout(() => { timer = undefined; drain(); }, rootConfig.watchDebounce);
  }

  async function run(trace: Trace) {
    const all = requestAll;
    const selected = requests;
    const snapshotFilters = snapshotScopes;
    const pattern = namePattern;
    const filters = filenameFilters;
    requestAll = false;
    snapshotScopes = [];
    requests = new Set();
    // Cache only static focus, never the filtered selection. A manual full
    // rerun must also pick up changes that the filesystem watcher missed.
    if (all) focusByFile.clear();
    const plans = await Promise.all(projects.map(async (project) => {
      const { runner, targets } = project;
      const { config, graph, dirty } = runner;
      const changed = [...dirty];
      dirty.clear();
      for (const file of changed) focusByFile.delete(file);
      const allFiles = await discoverRuntime(config, []);
      const discovered = new Set(applyShard(filterFiles(allFiles, fileFilters), config.shard));
      const affected = new Set(changed.flatMap((file) => graph.getAffectedTestFiles(file, discovered)));
      for (const file of targets.keys()) {
        if (!discovered.has(file)) {
          targets.delete(file);
          focusByFile.delete(normalizePath(file));
          graph.invalidate(file);
        }
      }
      for (const file of discovered) {
        if (!targets.has(file)) {
          affected.add(file);
          targets.set(file, { id: randomUUID(), results: new Map(), pending: new Set() });
        }
      }
      const visible = new Set(filterFiles([...discovered], filters));
      const snapshotFiles = new Set(snapshotFilters.flatMap((scope) => filterFiles([...discovered], scope)));
      const files = [...discovered].filter((file) =>
        snapshotFiles.has(file) || selected.has(targets.get(file)!.id) || (visible.has(file) && (all || affected.has(file))));
      return { project, runner, targets, visible, files, changed, snapshotFiles, projectFiles: allFiles.length };
    }));
    const focusCandidates = new Set(plans.flatMap(({ visible, files }) => [...visible, ...files]));
    const hasGlobalOnly = await detectGlobalOnly([...focusCandidates], "test", focusByFile);
    if (signal.aborted) return;
    // When focus changes, even unaffected files can move between runnable and skipped.
    if (previousGlobalOnly !== undefined && previousGlobalOnly !== hasGlobalOnly) {
      for (const plan of plans) {
        const requested = new Set(plan.files);
        plan.files = [...plan.targets.keys()].filter((file) => plan.visible.has(file) || requested.has(file));
      }
    }
    revision++;
    if (!all && plans.every(({ files }) => !files.length)) return;
    scheduled = plans.reduce((count, { runner: { config }, files }) => count + files.length
      * (config.browser.enabled ? config.browser.instances.length : 1), 0);
    completed = 0;
    errors = [];
    running = true;
    const start = performance.now();
    for (const { runner, targets, files } of plans) for (const file of files) {
      targets.get(file)!.pending = new Set(instanceNames(runner.config));
    }
    try {
      if (clearScreen && process.stdout.isTTY) process.stdout.write("\x1Bc");
      const reporter = await createReporterManager(rootConfig, entries.map(entry => entry.config));
      await reporter.onStart(scheduled, rootConfig.root);
      const results: FileResult[] = [];
      for (const { project, runner, targets, files, changed, snapshotFiles, projectFiles } of plans) {
        if (signal.aborted) return;
        if (!files.length) continue;
        const { testNamePattern: configuredPattern, ...base } = runner.config;
        const effectivePattern = pattern === undefined ? configuredPattern : pattern;
        const config = { ...base,
          ...(effectivePattern ? { testNamePattern: effectivePattern } : {}),
        };
        async function onFileDone(result: FileResult) {
          const target = targets.get(result.filepath)!;
          const instance = result.browserInstance ?? "";
          const retained = stripCoverage(result);
          if (config.experimental.importDurations && retained.importDurations) {
            retained.importDurations = topImports(config.root, [result], config.experimental.importDurations.limit);
          }
          target.results.set(instance, retained);
          target.pending.delete(instance);
          // Retain coverage-free results for all files; partial reruns must not erase other failures.
          completed++;
          revision++;
          await reporter.onFileDone(result);
        }
        const fileResults: FileResult[] = [];
        const updateFiles = base.updateSnapshots ? files : files.filter((file) => snapshotFiles.has(file));
        const normalFiles = base.updateSnapshots ? [] : files.filter((file) => !snapshotFiles.has(file));
        for (const [batch, updateSnapshots] of [[normalFiles, false], [updateFiles, true]] as const) {
          if (signal.aborted) return;
          if (batch.length) fileResults.push(...await runner.run(
            { ...config, updateSnapshots }, batch, changed, hasGlobalOnly, signal, onFileDone, trace,
          ));
        }
        if (signal.aborted) return;
        results.push(...fileResults);
        const { complete, failure } = await reportRunCoverage(config, fileResults, projectFiles, trace);
        if (signal.aborted) return;
        if (complete) project.coverageFailure = failure;
        revision++;
      }
      for (const failure of coverageFailures()) {
        results.push(failure);
        await reporter.onFileDone(failure);
      }
      duration = performance.now() - start;
      const summary = createRunSummary(results, duration);
      trace.summary(summary);
      await reporter.onFinished(results, summary);
      previousGlobalOnly = hasGlobalOnly;
      process.stdout.write(browserOnly ? "\nBrowser watch ready\n" : "\nWatch ready\n");
    } finally {
      for (const { targets } of plans) for (const target of targets.values()) target.pending.clear();
      running = false;
      revision++;
    }
  }

  function drain() {
    if (!ready || signal.aborted || active) return;
    const manual = requestAll || snapshotScopes.length || requests.size;
    if (!manual && (timer || !projects.some(({ runner }) => runner.dirty.size))) return;
    active = telemetry.run("run", { "test.watch": true }, run).catch((error) => {
      if (!signal.aborted) {
        errors.push(error instanceof Error ? error.message : String(error));
        revision++;
        console.error("[lightning] watch run failed:", error);
      }
    }).finally(() => {
      active = undefined;
      drain();
    });
  }

  function stop() { abort.abort(); }
  const done = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  const input = process.stdin;
  const wasRaw = input.isRaw;
  const wasFlowing = input.readableFlowing === true;
  function question(kind: "t" | "p") {
    input.setRawMode(false);
    prompt = readline.createInterface({ input, output: process.stdout });
    prompt.on("SIGINT", stop);
    prompt.once("close", () => {
      prompt = undefined;
      if (!signal.aborted) { input.setRawMode(true); input.resume(); }
    });
    prompt.question(kind === "t" ? "Test name RegExp: " : "Filename substring: ", (answer) => {
      prompt?.close();
      const value = answer.trim();
      try {
        if (kind === "t") namePattern = value ? new RegExp(value) : null;
        else filenameFilters = value ? [value] : fileFilters;
        request({ kind: "all" });
      } catch {
        console.error(`Invalid RegExp: ${value}`);
      }
    });
  }
  function keypress(str: string, key?: { name?: string; ctrl?: boolean }) {
    if (prompt) return;
    if (str === "q" || (key?.ctrl && key.name === "c") || key?.name === "escape") return stop();
    if (str === "u") request({ kind: "snapshots" });
    if (str === "f") request({ kind: "failed" }, true);
    if (str === "a" || key?.name === "return") namePattern = undefined;
    if (str === "a" || str === "r" || key?.name === "return") request({ kind: "all" });
    if (str === "t" || str === "p") question(str);
  }
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    for (const { config } of entries) {
      if (signal.aborted) return;
      projects.push({ runner: await createWatchProject(config, changed), targets: new Map(), coverageFailure: undefined });
    }
    if (rootConfig.ui && !signal.aborted) {
      const { startTestUI } = await import("../ui/server.ts");
      ui = await startTestUI({ view, revision: () => revision, request, open: rootConfig.open });
    }
    if (input.isTTY && !signal.aborted) {
      readline.emitKeypressEvents(input);
      input.on("keypress", keypress);
      input.setRawMode(true);
      input.resume();
      process.stdout.write("Watch shortcuts: a all / r rerun / f failed / t test name / p filename / u snapshots / q quit\n");
    }
    ready = true;
    drain();
    await done;
  } finally {
    stop();
    if (timer) realClearTimeout(timer);
    input.off("keypress", keypress);
    prompt?.close();
    if (input.isTTY) {
      input.setRawMode(wasRaw ?? false);
      if (!wasFlowing) input.pause();
    }
    let shutdownFailed = false;
    async function closeResource(label: string, close: () => Promise<void>) {
      try {
        await close();
      } catch (error) {
        shutdownFailed = true;
        console.error(`[lightning] Could not close ${label}:`, error);
      }
    }
    try {
      await closeWatch(active, () => Promise.all([
        ...(ui ? [closeResource("Test UI", ui.close)] : []),
        ...projects.map(({ runner }) =>
          closeResource(`watch project '${runner.config.projectName ?? runner.config.root}'`, runner.close)),
      ]));
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
    process.exitCode = shutdownFailed || errors.length || lastResults().some(fileFailed) ? 1 : 0;
    process.stdout.write(browserOnly ? "\n⚡️ Lightning browser watch stopped\n" : "\n⚡️ Lightning watch stopped\n");
  }
}

async function closeWatch(active: Promise<void> | undefined, close: () => Promise<unknown>) {
  // Node module evaluation cannot be interrupted in-process. Give the active
  // run a chance to clean up before closing servers, but bound both phases.
  async function finished(work: Promise<unknown>, timeout: number) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work.then(() => true),
        new Promise<false>((resolve) => { timer = realSetTimeout(() => resolve(false), timeout); }),
      ]);
    } finally {
      if (timer) realClearTimeout(timer);
    }
  }
  let drained = false;
  let closed = false;
  try {
    drained = !active || await finished(active, 2_000);
  } finally {
    closed = await finished(close(), 1_000);
  }
  if (!drained || !closed) {
    process.stderr.write("[lightning] Watch shutdown timed out; stopping the process.\n");
    process.exit(1);
  }
}
