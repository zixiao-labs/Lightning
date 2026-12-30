import type { ConfigOverrides, WorkerConfig } from "../config/resolve.ts";
import type { FileResult } from "../types.ts";
import type { TraceCarrier } from "../runtime/trace.ts";

export interface WorkerRunRequest {
  type: "run";
  id: number;
  file: string;
  overrides: ConfigOverrides;
  workerConfig: WorkerConfig;
  hasGlobalOnly: boolean;
  startedAt: number;
  telemetry?: { sdkPath: string; carrier: TraceCarrier };
}

export interface WorkerRunResponse {
  type: "result";
  id: number;
  result: FileResult;
}

export interface WorkerRunFailure {
  type: "error";
  id: number;
  error: { message: string; stack?: string };
}

export type WorkerRequest = WorkerRunRequest;
export type WorkerResponse = WorkerRunResponse | WorkerRunFailure;
