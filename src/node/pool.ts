import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type {
  FileResult,
  ResolvedLightningConfig,
  TestError,
} from "../types.ts";
import type { WorkerRequest, WorkerResponse } from "./rpc.ts";
import type { Trace } from "../runtime/trace.ts";
import { fileFailed } from "../reporters/summary.ts";

function toError(value: unknown): TestError {
  if (value instanceof Error)
    return { message: value.message, stack: value.stack ?? "" };
  if (typeof value === "object" && value && "message" in value) {
    const error = value as { message: string; stack?: string };
    return {
      message: error.message,
      ...(error.stack ? { stack: error.stack } : {}),
    };
  }
  return { message: String(value) };
}

export function errorFileResult(file: string, error: unknown): FileResult {
  return { filepath: file, results: [], error: toError(error), durationMs: 0 };
}

const workerUrl = new URL("./worker.mjs", import.meta.url);
let requestId = 1;

async function runThread(request: WorkerRequest, execArgv?: string[]): Promise<FileResult> {
  const { id, file } = request;
  const worker = new Worker(workerUrl, { stdout: true, stderr: true, ...(execArgv ? { execArgv } : {}) });
  worker.stdout?.pipe(process.stdout);
  worker.stderr?.pipe(process.stderr);

  try {
    const response = await new Promise<WorkerResponse>((resolve, reject) => {
      const onMessage = (message: WorkerResponse) => {
        if (message.id !== id) return;
        cleanup();
        resolve(message);
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onExit = (code: number) => {
        cleanup();
        reject(new Error(`worker exited with code ${code} before reporting a result`));
      };
      const cleanup = () => {
        worker.off("message", onMessage);
        worker.off("error", onError);
        worker.off("exit", onExit);
      };
      worker.on("message", onMessage);
      worker.on("error", onError);
      worker.on("exit", onExit);
      worker.postMessage(request);
    });
    if (response.type === "error") return errorFileResult(file, response.error);
    return response.result;
  } finally {
    worker.stdout?.unpipe(process.stdout);
    worker.stderr?.unpipe(process.stderr);
    await worker.terminate().catch(() => undefined);
  }
}

async function runFork(request: WorkerRequest, execArgv?: string[]): Promise<FileResult> {
  const { id, file } = request;
  const child = fork(fileURLToPath(workerUrl), [], {
    stdio: ["ignore", "inherit", "inherit", "ipc"],
    env: process.env,
    ...(execArgv ? { execArgv } : {}),
  });
  let reported = false;
  try {
    const response = await new Promise<WorkerResponse>((resolve, reject) => {
      const onMessage = (message: WorkerResponse) => {
        if (message.id !== id) return;
        cleanup();
        resolve(message);
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onExit = (code: number | null) => {
        cleanup();
        reject(new Error(`forked worker exited with code ${code} before reporting a result`));
      };
      const cleanup = () => {
        child.off("message", onMessage);
        child.off("error", onError);
        child.off("exit", onExit);
      };
      child.on("message", onMessage);
      child.on("error", onError);
      child.on("exit", onExit);
      child.send(request);
    });
    reported = true;
    if (response.type === "error") return errorFileResult(file, response.error);
    return response.result;
  } finally {
    // After a successful send the worker exits itself so Node can write its
    // profiles. SIGTERM would discard them. Only kill on a broken IPC channel.
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit").catch(() => undefined);
      if (!reported) child.kill();
      await exited;
    }
  }
}

async function runInline(
  config: ResolvedLightningConfig,
  files: string[],
  hasGlobalOnly: boolean,
  onFileDone: (file: FileResult) => void | Promise<void>,
  trace: Trace,
): Promise<FileResult[]> {
  // Isolated pools load the runtime and Nasti in the worker, not the coordinator.
  const [{ runTestFile }, { createTestServer }] = await Promise.all([
    import("../runtime/file-runner.ts"),
    import("./test-server.ts"),
  ]);
  const results: FileResult[] = [];
  const sharedServer = config.isolate
    ? undefined
    : await createTestServer(config);
  try {
    for (const file of files) {
      let server: Awaited<ReturnType<typeof createTestServer>> | undefined =
        sharedServer;
      let result: FileResult;
      try {
        server ??= await createTestServer(config);
        result = await runTestFile({
          config,
          file,
          server,
          hasGlobalOnly,
          trace,
        });
      } catch (error) {
        result = errorFileResult(file, error);
      } finally {
        if (!sharedServer) await server?.close();
      }
      results.push(result);
      await safeOnFileDone(onFileDone, result);
    }
  } finally {
    await sharedServer?.close();
  }
  return results;
}

async function safeOnFileDone(
  onFileDone: (file: FileResult) => void | Promise<void>,
  result: FileResult,
): Promise<void> {
  try {
    await onFileDone(result);
  } catch (error) {
    console.error(`[lightning] onFileDone failed for ${result.filepath}:`, error);
  }
}

export interface RunPoolOptions extends Pick<WorkerRequest, "overrides" | "workerConfig" | "hasGlobalOnly"> {
  config: ResolvedLightningConfig;
  trace: Trace;
  files: string[];
  onFileDone: (file: FileResult) => void | Promise<void>;
}

export async function runFilesInPool(
  options: RunPoolOptions,
): Promise<FileResult[]> {
  const { config, overrides, workerConfig, files, hasGlobalOnly, onFileDone, trace } = options;
  if (config.pool === "inline" || !config.isolate) {
    return runInline(config, files, hasGlobalOnly, onFileDone, trace);
  }

  const results = new Array<FileResult>(files.length);
  let next = 0;
  const workers = Math.min(config.poolOptions.maxWorkers, files.length);
  const runOne = config.pool === "forks" ? runFork : runThread;

  async function loop(): Promise<void> {
    while (true) {
      const index = next++;
      const file = files[index];
      if (file === undefined) return;
      const sdkPath = config.experimental.openTelemetry?.sdkPath;
      const result = await trace.run("worker", { "test.pool": config.pool }, async worker => {
        const outcome = await runOne({
          type: "run", id: requestId++, file, overrides, workerConfig, hasGlobalOnly,
          startedAt: performance.timeOrigin + performance.now(),
          ...(sdkPath ? { telemetry: { sdkPath, carrier: worker.carrier() } } : {}),
        }, config.execArgv);
        if (sdkPath) worker.result(fileFailed(outcome) ? "fail" : "pass", outcome.error);
        return outcome;
      }).catch((error) => errorFileResult(file, error));
      results[index] = result;
      await safeOnFileDone(onFileDone, result);
    }
  }

  await Promise.all(Array.from({ length: workers }, () => loop()));
  return results.filter((result): result is FileResult => Boolean(result));
}
