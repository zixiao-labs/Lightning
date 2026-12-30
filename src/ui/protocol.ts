import type { DurationBreakdown, ImportDuration, RunSummary, TaskState, TestAttempt, TestError, TestResult } from "../types.ts";

type ErrorInfo = Pick<TestError, "message" | "stack">;
type Attempt = Omit<TestAttempt, "error"> & { error?: ErrorInfo };
type TestView = Omit<TestResult, "error" | "attempts"> & { error?: ErrorInfo; attempts?: Attempt[] };

export interface FileView {
  target: string;
  path: string;
  project?: string;
  instance?: string;
  state: TaskState | "queued";
  durationMs: number;
  durationBreakdown?: DurationBreakdown;
  importDurations?: ImportDuration[];
  errors: ErrorInfo[];
  tests: TestView[];
  trace?: string;
}

export interface WatchView {
  revision: number;
  title: string;
  running: boolean;
  completed: number;
  scheduled: number;
  errors: string[];
  summary: RunSummary;
  files: FileView[];
}

export type RunRequest = { kind: "all" | "failed" | "snapshots" } | { kind: "file"; target: string };
