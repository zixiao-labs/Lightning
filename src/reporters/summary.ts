import type { DurationBreakdown, FileResult, RunSummary } from "../types.ts";

export function fileFailed(file: FileResult): boolean {
  return Boolean(file.error || file.unhandledErrors?.length || file.results.some((r) => r.state === "fail"));
}

export function sumDurations(files: FileResult[]): DurationBreakdown | undefined {
  let total: DurationBreakdown | undefined;
  for (const { durationBreakdown: phase } of files) {
    if (!phase) continue;
    total ??= { transformMs: 0, setupMs: 0, importMs: 0, testsMs: 0, environmentMs: 0 };
    if (phase.workerMs !== undefined) total.workerMs = (total.workerMs ?? 0) + phase.workerMs;
    total.transformMs += phase.transformMs;
    total.setupMs += phase.setupMs;
    total.importMs += phase.importMs;
    total.testsMs += phase.testsMs;
    total.environmentMs += phase.environmentMs;
  }
  return total;
}

export function createRunSummary(files: FileResult[], durationMs: number): RunSummary {
  const summary: RunSummary = {
    totalFiles: files.length,
    failedFiles: files.filter(fileFailed).length,
    passedTests: 0,
    failedTests: 0,
    skippedTests: 0,
    todoTests: 0,
    durationMs,
  };
  const breakdown = sumDurations(files);
  if (breakdown) summary.durationBreakdown = breakdown;
  for (const f of files) {
    for (const r of f.results) {
      if (r.state === "pass") summary.passedTests++;
      else if (r.state === "fail") summary.failedTests++;
      else if (r.state === "skip") summary.skippedTests++;
      else if (r.state === "todo") summary.todoTests++;
    }
  }
  return summary;
}
