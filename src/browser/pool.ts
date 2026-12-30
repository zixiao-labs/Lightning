/**
 * Browser pool (ROADMAP Phase 5): run spec files in real browsers.
 *
 * One Nasti dev server (client pipeline — the same transform/rewrite path a
 * regular Nasti app uses in the browser) serves the specs; Playwright drives a
 * page per file to `/__lightning__/?token=…`. The in-page entry collects and
 * runs the file against the shared virtual runtime and POSTs a JSON result
 * back (see `./middleware.ts` for why POST rather than the ws hot channel).
 *
 * Isolation mapping: `isolate: true` (default) gives every file a fresh
 * Playwright context (own storage/realm); `isolate: false` shares one context
 * per browser and only pages rotate. Files run sequentially per browser, and
 * the whole file list repeats for each entry of the browser matrix.
 */
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import c from "tinyrainbow";
import { createServer } from "@nasti-toolchain/nasti";
import type {
  DurationBreakdown,
  FileResult,
  ResolvedLightningConfig,
  TestError,
  TestResult,
  V8CoverageScript,
} from "../types.ts";
import {
  readSnapshotData,
  snapshotPathFor,
  writeSnapshotData,
} from "../snapshot/index.ts";
import { normalizePath } from "../node/path-utils.ts";
import { createOneShotServer } from "../node/one-shot-server.ts";
import { fileFailed } from "../reporters/summary.ts";
import { BrowserTestHub, type BrowserResultMessage } from "./middleware.ts";
import { createBrowserApiPlugin } from "./plugin.ts";
import { getTransformDuration, prepareTransformTiming, profileImports } from "../utils/transform-timing.ts";
import type { Trace } from "../runtime/trace.ts";
import {
  loadPlaywrightModule,
  type PlaywrightBrowser,
  type PlaywrightContext,
  type PlaywrightPage,
  type BrowserAction,
} from "./provider.ts";

export interface BrowserPoolOptions {
  config: ResolvedLightningConfig;
  trace: Trace;
  files: string[];
  hasGlobalOnly: boolean;
  onFileDone: (file: FileResult) => void | Promise<void>;
  /** Watch owns a long-lived client server; ordinary runs create their own. */
  server?: Awaited<ReturnType<typeof createServer>>;
  hub?: BrowserTestHub;
  signal?: AbortSignal;
}

export async function installBrowserInput(page: PlaywrightPage): Promise<void> {
  await page.exposeBinding("__lightning_input__", async (_source, action: BrowserAction) => {
    const target = page.locator(action.selector);
    switch (action.method) {
      case "click": await target.click(); break;
      case "dblClick": await target.dblclick(); break;
      case "hover": await target.hover(); break;
      case "unhover": await page.mouse.move(-1, -1); break;
      case "fill": await target.fill(action.value ?? ""); break;
      case "type": await target.pressSequentially(action.value ?? ""); break;
      case "keyboard": await target.press(action.value ?? ""); break;
      case "selectOptions": await target.selectOption(action.value ?? ""); break;
      case "focus": await target.focus(); break;
      case "blur": await target.evaluate((el) => el.blur()); break;
      default: throw new Error(`Unknown browser input action: ${action.method}`);
    }
  });
}

function coverageScripts(entries: Awaited<ReturnType<PlaywrightPage["coverage"]["stopJSCoverage"]>>, origin: string, root: string): V8CoverageScript[] {
  return entries.filter((entry) => entry.url.startsWith(`${origin}/`)).map((entry, index) => {
    const pathname = decodeURIComponent(new URL(entry.url).pathname);
    const url = pathname.startsWith("/@fs/") ? pathname.slice(4) : path.join(root, pathname);
    const match = entry.source?.match(/\/\/[#@]\s*sourceMappingURL=data:application\/json[^,]*;base64,([A-Za-z0-9+/=]+)/);
    let sourceMap: {
      version: number;
      sources: string[];
      names: string[];
      mappings: string;
      sourcesContent?: Array<string | null>;
    } | undefined;
    if (match) sourceMap = JSON.parse(Buffer.from(match[1]!, "base64").toString("utf8"));
    return {
      scriptId: String(index), url, functions: entry.functions,
      ...(entry.source === undefined ? {} : { source: entry.source }),
      ...(sourceMap === undefined ? {} : { sourceMap }),
    };
  });
}

function specUrl(root: string, file: string): string {
  const pathname = "/" + path.relative(root, file).split(path.sep).join("/");
  // Nasti resolves the raw request path. Keep path-safe characters such as
  // '+' and '@' literal, but don't let a filename introduce a query or fragment.
  return encodeURI(pathname).replace(/[?#]/g, encodeURIComponent);
}

function toError(value: unknown): TestError {
  if (value instanceof Error)
    return { message: value.message, stack: value.stack ?? "" };
  return { message: String(value) };
}

/** Map page-origin URLs in browser stacks back to project paths. */
function rewriteOrigin(text: string, origin: string, root: string): string {
  return text.split(`${origin}/`).join(`${root.replace(/\/$/, "")}/`);
}

function rewriteErrorOrigin(
  error: TestError,
  origin: string,
  root: string,
): TestError {
  const out: TestError = {
    ...error,
    message: rewriteOrigin(error.message, origin, root),
  };
  if (error.stack) out.stack = rewriteOrigin(error.stack, origin, root);
  return out;
}

function rewriteResultOrigins(
  results: TestResult[],
  origin: string,
  root: string,
): TestResult[] {
  const rewrite = (error: TestError) => rewriteErrorOrigin(error, origin, root);
  return results.map((result) => ({
    ...result,
    ...(result.error ? { error: rewrite(result.error) } : {}),
    ...(result.attempts ? { attempts: result.attempts.map((attempt) => attempt.error
      ? { ...attempt, error: rewrite(attempt.error) }
      : attempt) } : {}),
  }));
}

type Instance = ResolvedLightningConfig["browser"]["instances"][number];

interface FileRunContext {
  config: ResolvedLightningConfig;
  server: Awaited<ReturnType<typeof createServer>>;
  hub: BrowserTestHub;
  origin: string;
  browser: PlaywrightBrowser;
  sharedContext: PlaywrightContext | undefined;
  instance: Instance;
  hasGlobalOnly: boolean;
}

async function createContext(browser: PlaywrightBrowser, instance: Instance, trace: boolean) {
  const context = await browser.newContext(instance.viewport ? { viewport: instance.viewport } : undefined);
  try {
    if (trace) await context.tracing.start({ screenshots: true, snapshots: true });
    return context;
  } catch (error) {
    await context.close().catch(() => undefined);
    throw error;
  }
}

async function runFileInBrowser(
  ctx: FileRunContext,
  file: string,
  scope: Trace,
): Promise<FileResult> {
  const { config, hub, origin, instance } = ctx;
  const trace = config.browser.trace;
  const start = performance.now();
  const durationBreakdown: DurationBreakdown = {
    transformMs: 0,
    setupMs: 0,
    importMs: 0,
    testsMs: 0,
    environmentMs: 0,
  };
  const snapshotPath = snapshotPathFor(file, config.snapshotDir);
  let token: string | undefined;
  let context: PlaywrightContext | undefined;
  let page: PlaywrightPage | undefined;
  let tracing = false;
  let watchdogTimer: ReturnType<typeof setTimeout> | undefined;
  let result: FileResult | undefined;
  let profile: ReturnType<typeof profileImports> | undefined;
  let measurements: [string, number][] = [];

  try {
    const relative = path.relative(config.root, file);
    // Nasti 3.1 can't resolve either delimiter in a filename. Sending %23 or
    // %3F would look up a different literal filename, not the discovered spec.
    if (/[?#]/.test(relative)) {
      throw new Error(`Browser Mode cannot load ${relative}: Nasti 3.1 does not support '?' or '#' in spec paths.`);
    }
    // May throw on a corrupt .snap — surfaced as this file's load error below.
    const snapshotData = readSnapshotData(snapshotPath);

    token = randomUUID();
    const browserSdk = config.experimental.openTelemetry?.browserSdkPath;
    const pendingResult = hub.register(token, {
      testUrl: specUrl(config.root, file),
      ...(config.experimental.importDurations ? { profileImports: true } : {}),
      ...(browserSdk ? { telemetry: {
        sdkUrl: specUrl(config.root, path.resolve(config.root, browserSdk)), carrier: scope.carrier(),
      } } : {}),
      testTimeout: config.testTimeout,
      retry: config.retry,
      repeats: config.repeats,
      hasGlobalOnly: ctx.hasGlobalOnly,
      globals: config.globals,
      ...(config.coverage.enabled && config.coverage.provider === "istanbul" ? { coverageProvider: "istanbul" as const } : {}),
      ...(config.testNamePattern
        ? {
            namePattern: {
              source: config.testNamePattern.source,
              flags: config.testNamePattern.flags,
            },
          }
        : {}),
      snapshot: { data: snapshotData, update: config.updateSnapshots },
    });

    const environmentStart = performance.now();
    let runPage: PlaywrightPage;
    try {
      context = ctx.sharedContext ?? await createContext(ctx.browser, instance, trace !== "off");
      runPage = await context.newPage();
      page = runPage;
      if (trace !== "off") {
        await context.tracing.startChunk({ title: `${instance.name}: ${path.relative(config.root, file)}` });
        tracing = true;
      }
    } finally {
      durationBreakdown.environmentMs += performance.now() - environmentStart;
    }
    const relFile = normalizePath(path.relative(config.root, file));
    let lastPageError: Error | undefined;

    runPage.on("console", (message) => {
      const text = message.text();
      // CSS modules pull in Nasti's HMR client, which chats on connect; that's
      // dev-pipeline noise, not test output.
      if (text.startsWith("[nasti]")) return;
      const type = message.type();
      const line = `${c.dim(`[${instance.name}]`)} ${text}`;
      if (type === "error") console.error(line);
      else if (type === "warning") console.warn(line);
      else console.log(line);
    });
    runPage.on("pageerror", (error) => {
      lastPageError = error;
      console.error(
        `${c.dim(`[${instance.name}]`)} ${c.red(`uncaught error in ${relFile}:`)} ${error.message}`,
      );
    });

    // Per-test timeouts run inside the page, so a healthy page always posts a
    // result; the watchdog only catches a hung page (sync infinite loop, crash).
    const watchdogMs = Math.max(60_000, config.testTimeout * 10);
    const watchdog = new Promise<never>((_, reject) => {
      watchdogTimer = setTimeout(() => {
        const detail = lastPageError ? `; last page error: ${lastPageError.message}` : "";
        reject(
          new Error(
            `browser did not report a result for ${relFile} within ${watchdogMs}ms${detail}`,
          ),
        );
      }, watchdogMs);
    });
    const crashed = new Promise<never>((_, reject) => {
      runPage.on("crash", () => reject(new Error(`browser page crashed while running ${relFile}`)));
      runPage.on("close", () => reject(new Error(`browser page closed while running ${relFile}`)));
    });
    // A crash landing after the race settles (e.g. during teardown) must not
    // become an unhandled rejection; the race itself still sees the original.
    crashed.catch(() => undefined);

    await installBrowserInput(runPage);
    if (config.coverage.enabled && config.coverage.provider === "v8") await runPage.coverage.startJSCoverage({ resetOnNavigation: false });
    const transformStart = getTransformDuration(ctx.server, "client");
    if (config.experimental.importDurations) profile = profileImports(ctx.server, "client");
    const navigation = runPage.goto(`${origin}/__lightning__/?token=${encodeURIComponent(token)}`);
    const message: BrowserResultMessage = await Promise.race([
      Promise.all([navigation, pendingResult]).then(([, result]) => result),
      watchdog,
      crashed,
    ]);
    durationBreakdown.transformMs += getTransformDuration(ctx.server, "client") - transformStart;
    measurements = message.importMeasurements ?? [];
    if (message.durationBreakdown) {
      durationBreakdown.setupMs += message.durationBreakdown.setupMs;
      durationBreakdown.importMs += message.durationBreakdown.importMs;
      durationBreakdown.testsMs += message.durationBreakdown.testsMs;
    }
    const coverage = config.coverage.enabled && config.coverage.provider === "v8"
      ? coverageScripts(await runPage.coverage.stopJSCoverage(), origin, config.root)
      : undefined;
    // Nasti serves maps separately from module code. Attach the map only when
    // it belongs to the exact JavaScript Playwright measured.
    for (const script of coverage ?? []) {
      if (script.sourceMap || !/\.[cm]?[jt]sx?$/.test(script.url)) continue;
      const transformed = await ctx.server.transformRequest(specUrl(config.root, script.url));
      if (transformed && typeof transformed !== "string" && transformed.map && transformed.code === script.source) {
        script.sourceMap = JSON.parse(JSON.stringify(transformed.map));
      }
    }

    if (message.snapshot?.dirty) {
      writeSnapshotData(snapshotPath, message.snapshot.data);
    }

    result = {
      filepath: file,
      results: rewriteResultOrigins(message.results ?? [], origin, config.root),
      ...(message.partial ? { partial: true } : {}),
      ...(message.error
        ? { error: rewriteErrorOrigin(message.error, origin, config.root) }
        : {}),
      durationMs: 0,
      durationBreakdown,
      browser: instance.browser,
      browserInstance: instance.name,
      ...(coverage ? { coverage } : {}),
      ...(message.istanbulCoverage ? { istanbulCoverage: message.istanbulCoverage } : {}),
      ...(config.projectName ? { projectName: config.projectName } : {}),
    };
  } catch (error) {
    result = {
      filepath: file,
      results: [],
      error: toError(error),
      durationMs: 0,
      durationBreakdown,
      browser: instance.browser,
      browserInstance: instance.name,
      ...(config.projectName ? { projectName: config.projectName } : {}),
    };
  } finally {
    if (watchdogTimer) clearTimeout(watchdogTimer);
    if (token) hub.unregister(token);
    if (profile && result) result.importDurations = profile(measurements);
    const environmentStart = performance.now();
    try {
      if (tracing && context && result) {
        try {
          if (trace === "on" || (trace === "failure-only" && fileFailed(result))) {
            const folder = path.join(config.root, "test-results", "browser-traces");
            await mkdir(folder, { recursive: true });
            const artifact = path.join(folder, `${randomUUID()}.zip`);
            await context.tracing.stopChunk({ path: artifact });
            result.browserTrace = artifact;
          } else await context.tracing.stopChunk();
        } catch (error) {
          result.error ??= toError(error);
        }
      }
      if (page) await page.close().catch(() => undefined);
      if (!ctx.sharedContext && context) await context.close().catch(() => undefined);
    } finally {
      durationBreakdown.environmentMs += performance.now() - environmentStart;
    }
  }

  result.durationMs = performance.now() - start;
  return result;
}

export function validateBrowserCoverage(config: ResolvedLightningConfig): void {
  if (config.coverage.enabled && config.coverage.provider === "v8" && config.browser.instances.some(({ browser }) => browser !== "chromium")) {
    throw new Error("Browser JavaScript coverage requires Chromium; Firefox and WebKit coverage are not supported.");
  }
}

export async function runFilesInBrowser(options: BrowserPoolOptions): Promise<FileResult[]> {
  const { config, files, hasGlobalOnly, onFileDone } = options;
  validateBrowserCoverage(config);
  if (files.length === 0 || options.signal?.aborted) return [];
  const hub = options.hub ?? new BrowserTestHub();
  const results: FileResult[] = [];
  const server = options.server ?? await createOneShotServer({
    ...config.nasti,
    server: { ...config.nasti.server, host: "127.0.0.1" },
    plugins: [createBrowserApiPlugin(), ...(config.nasti.plugins ?? [])],
  });

  async function record(result: FileResult) {
    if (options.signal?.aborted) return;
    results.push(result);
    await onFileDone(result);
  }

  // No file ran on this instance, but every scheduled target needs a result.
  // Preserve the results from other instances and let the workspace continue.
  async function failInstance(instance: Instance, error: unknown) {
    for (const file of files) {
      if (options.signal?.aborted) return;
      await record({
        filepath: file,
        results: [],
        error: toError(error),
        durationMs: 0,
        browser: instance.browser,
        browserInstance: instance.name,
        ...(config.projectName ? { projectName: config.projectName } : {}),
      });
    }
  }

  try {
    await prepareTransformTiming(server, "client");
    // Port 0 → OS-assigned; Nasti records the actual port on its config.
    if (!options.server) {
      server.devtools.mount("/__lightning__", hub.handler);
      await server.listen(0);
    }
    const port = server.config.server.port;
    const origin = `http://127.0.0.1:${port}`;

    let playwright: Awaited<ReturnType<typeof loadPlaywrightModule>>;
    try {
      playwright = await loadPlaywrightModule(config.root);
    } catch (error) {
      for (const instance of config.browser.instances) await failInstance(instance, error);
      return results;
    }

    for (const instance of config.browser.instances) {
      if (options.signal?.aborted) break;
      let browser: PlaywrightBrowser;
      try {
        const browserType = playwright[instance.browser];
        if (!browserType) throw new Error(`Playwright does not expose a "${instance.browser}" browser`);
        browser = await browserType.launch({ headless: instance.headless });
      } catch (error) {
        await failInstance(instance, error);
        continue;
      }
      const abort = () => { void browser.close().catch(() => undefined); };
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted) abort();
      try {
        if (options.signal?.aborted) break;
        let sharedContext: PlaywrightContext | undefined;
        if (!config.isolate) {
          try {
            sharedContext = await createContext(browser, instance, config.browser.trace !== "off");
          } catch (error) {
            await failInstance(instance, error);
            continue;
          }
        }
        const ctx: FileRunContext = {
          config,
          server,
          hub,
          origin,
          browser,
          sharedContext,
          instance,
          hasGlobalOnly,
        };
        try {
          for (const file of files) {
            if (options.signal?.aborted) break;
            await record(await options.trace.file({
              "test.file": path.relative(config.root, file),
              "test.project": config.projectName,
              "test.browser": instance.name,
            }, scope => runFileInBrowser(ctx, file, scope)));
          }
        } finally {
          await sharedContext?.close().catch(() => undefined);
        }
      } finally {
        options.signal?.removeEventListener("abort", abort);
        await browser.close().catch(() => undefined);
      }
    }
  } finally {
    if (!options.server) await server.close().catch(() => undefined);
  }

  return results;
}
