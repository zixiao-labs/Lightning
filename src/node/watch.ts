import path from "node:path";
import readline from "node:readline";
import { randomUUID } from "node:crypto";
import type { resolveWorkspace } from "../config/resolve.ts";
import type { FileResult, TestError } from "../types.ts";
import type { FileView, RunRequest, WatchView } from "../ui/protocol.ts";
import { createReporterManager } from "../reporters/index.ts";
import { createRunSummary, fileFailed } from "../reporters/summary.ts";
import { detectGlobalOnly } from "./only.ts";
import { discoverRuntime, filterFiles } from "./discover.ts";
import { applyShard } from "./sharding.ts";
import { normalizePath } from "./path-utils.ts";
import { coverageFailure } from "./run-coverage.ts";
import { createWatchProject } from "./watch-project.ts";

interface Target {
  id: string;
  results: Map<string, FileResult>;
  pending: Set<string>;
}

const stripCoverage = ({ coverage: _v8, istanbulCoverage: _istanbul, ...file }: FileResult) => file;
const errorInfo = ({ message, stack }: TestError) => ({ message, ...(stack ? { stack } : {}) });
const instanceNames = (config: Awaited<ReturnType<typeof createWatchProject>>["config"]) =>
  config.browser.enabled ? config.browser.instances.map(({ name }) => name) : [""];

export interface WatchOptions {
  workspace: Awaited<ReturnType<typeof resolveWorkspace>>;
  fileFilters: string[];
  clearScreen?: boolean;
}

export async function watchTests({ workspace, fileFilters, clearScreen = true }: WatchOptions): Promise<void> {
  const { entries, rootConfig } = workspace;
  if (entries.some(({ config }) => config.typecheck.enabled)) {
    throw new Error("Type tests are run-only; use lightning run --typecheck.");
  }
  const abort = new AbortController();
  const { signal } = abort;
  const projects: { runner: Awaited<ReturnType<typeof createWatchProject>>; targets: Map<string, Target> }[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> | undefined;
  let ui: { close(): Promise<void> } | undefined;
  let requestAll = true;
  let update = false;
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
  const browserOnly = entries.every(({ config }) => config.browser.enabled);

  function lastResults() {
    return projects.flatMap(({ targets }) => [...targets.values()].flatMap((target) => [...target.results.values()]));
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
      summary: createRunSummary(lastResults(), duration), errors, files };
  }

  function request(action: RunRequest): boolean {
    if (signal.aborted) return false;
    if (action.kind === "file") {
      const exists = projects.some(({ targets }) => [...targets.values()].some(({ id }) => id === action.target));
      if (!exists) return false;
      requests.add(action.target);
    } else if (action.kind === "failed") {
      for (const { targets } of projects) for (const target of targets.values()) {
        if ([...target.results.values()].some(fileFailed)) requests.add(target.id);
      }
      if (!requests.size) return true;
    } else {
      requestAll = true;
      update ||= action.kind === "snapshots";
    }
    drain();
    return true;
  }

  function changed() {
    if (signal.aborted) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = undefined; drain(); }, 100);
  }

  async function run() {
    const all = requestAll;
    const selected = requests;
    const updateSnapshots = update;
    const pattern = namePattern;
    const filters = filenameFilters;
    requestAll = update = false;
    requests = new Set();
    const plans = await Promise.all(projects.map(async ({ runner, targets }) => {
      const { config, graph, dirty } = runner;
      const changed = [...dirty];
      dirty.clear();
      const discovered = new Set(applyShard(await discoverRuntime(config, fileFilters), config.shard));
      const affected = new Set(changed.flatMap((file) => graph.getAffectedTestFiles(file, discovered)));
      for (const file of targets.keys()) {
        if (!discovered.has(file)) {
          targets.delete(file);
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
      const files = [...discovered].filter((file) =>
        selected.has(targets.get(file)!.id) || (visible.has(file) && (all || affected.has(file))));
      return { runner, targets, visible, files, changed };
    }));
    if (signal.aborted) return;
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
      const reporter = await createReporterManager(rootConfig);
      const hasGlobalOnly = await detectGlobalOnly(plans.flatMap(({ visible, files }) => [...new Set([...visible, ...files])]));
      await reporter.onStart(scheduled, rootConfig.root);
      const results: FileResult[] = [];
      for (const { runner, targets, files, changed } of plans) {
        if (signal.aborted) return;
        if (!files.length) continue;
        const { testNamePattern: configuredPattern, ...base } = runner.config;
        const effectivePattern = pattern === undefined ? configuredPattern : pattern;
        const config = { ...base, updateSnapshots: base.updateSnapshots || updateSnapshots,
          ...(effectivePattern ? { testNamePattern: effectivePattern } : {}),
        };
        const fileResults = await runner.run(config, files, changed, hasGlobalOnly, signal, async (result) => {
          const target = targets.get(result.filepath)!;
          const instance = result.browserInstance ?? "";
          target.results.set(instance, stripCoverage(result));
          target.pending.delete(instance);
          // Retain coverage-free results for all files; partial reruns must not erase other failures.
          completed++;
          revision++;
          await reporter.onFileDone(result);
        });
        if (signal.aborted) return;
        results.push(...fileResults);
        const failure = await coverageFailure(config, fileResults);
        if (failure) {
          results.push(failure);
          errors.push(failure.error!.message);
          await reporter.onFileDone(failure);
        }
        revision++;
      }
      duration = performance.now() - start;
      await reporter.onFinished(results, createRunSummary(results, duration));
      process.stdout.write(browserOnly ? "\nBrowser watch ready\n" : "\nWatch ready\n");
    } finally {
      for (const { targets } of plans) for (const target of targets.values()) target.pending.clear();
      running = false;
      revision++;
    }
  }

  function drain() {
    if (signal.aborted || active || (!requestAll && !requests.size && !projects.some(({ runner }) => runner.dirty.size))) return;
    active = run().catch((error) => {
      if (!signal.aborted) {
        errors.push(error instanceof Error ? error.message : String(error));
        revision++;
        console.error("[lightning] watch run failed:", error);
      }
    }).finally(() => {
      active = undefined;
      if (!timer) drain();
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
    if (str === "f") request({ kind: "failed" });
    if (str === "a" || key?.name === "return") namePattern = undefined;
    if (str === "a" || str === "r" || key?.name === "return") request({ kind: "all" });
    if (str === "t" || str === "p") question(str);
  }
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    for (const { config } of entries) {
      if (signal.aborted) return;
      projects.push({ runner: await createWatchProject(config, changed), targets: new Map() });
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
    drain();
    await done;
  } finally {
    stop();
    if (timer) clearTimeout(timer);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    input.off("keypress", keypress);
    prompt?.close();
    if (input.isTTY) {
      input.setRawMode(wasRaw ?? false);
      if (!wasFlowing) input.pause();
    }
    try {
      await active;
    } finally {
      await Promise.all([ui?.close(), ...projects.map(({ runner }) => runner.close())]);
    }
    process.exitCode = errors.length || lastResults().some(fileFailed) ? 1 : 0;
    process.stdout.write(browserOnly ? "\n⚡️ Lightning browser watch stopped\n" : "\n⚡️ Lightning watch stopped\n");
  }
}
