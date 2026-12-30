import process from "node:process";
import { parentPort } from "node:worker_threads";
import { resolveWorkerConfig } from "../config/resolve.ts";
import { createTestServer } from "../node/test-server.ts";
import { withTelemetry } from "../node/telemetry.ts";
import type { WorkerRequest, WorkerResponse } from "../node/rpc.ts";
import { runTestFile } from "./file-runner.ts";

function toError(value: unknown): { message: string; stack?: string } {
  if (value instanceof Error) return { message: value.message, stack: value.stack ?? "" };
  return { message: String(value) };
}

function post(message: WorkerResponse): void {
  if (parentPort) parentPort.postMessage(message);
  else if (typeof process.send === "function") process.send(message, () => process.exit(0));
}

async function handle(message: WorkerRequest): Promise<void> {
  if (message.type !== "run") return;
  try {
    // The parent may terminate this isolate as soon as it receives the result.
    const result = await withTelemetry(message.telemetry?.sdkPath, async trace => {
      const config = await resolveWorkerConfig(message.overrides, message.workerConfig);
      const server = await createTestServer(config);
      try {
        const workerMs = Math.max(0, performance.timeOrigin + performance.now() - message.startedAt);
        const file = await runTestFile({
          config, file: message.file, server, hasGlobalOnly: message.hasGlobalOnly, trace,
        });
        if (file.durationBreakdown) file.durationBreakdown.workerMs = workerMs;
        return file;
      } finally {
        await server.close();
      }
    }, message.telemetry?.carrier);
    post({ type: "result", id: message.id, result });
  } catch (error) {
    post({ type: "error", id: message.id, error: toError(error) });
  }
}

if (parentPort) {
  parentPort.on("message", (message: WorkerRequest) => {
    void handle(message);
  });
} else {
  process.on("message", (message: WorkerRequest) => {
    void handle(message);
  });
}
