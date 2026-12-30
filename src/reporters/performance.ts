import path from "node:path";
import type { FileResult, ImportDuration, ResolvedLightningConfig } from "../types.ts";
import { sumDurations } from "./summary.ts";
import { formatDuration } from "./default.ts";

export function topImports(root: string, files: FileResult[], limit: number): ImportDuration[] {
  const totals = new Map<string, ImportDuration>();
  for (const file of files) {
    for (const entry of file.importDurations ?? []) {
      const row = totals.get(entry.id);
      if (!row) totals.set(entry.id, { ...entry });
      else {
        row.selfMs += entry.selfMs;
        row.totalMs += entry.totalMs;
        row.transformMs += entry.transformMs;
      }
    }
  }
  return [...totals.values()]
    .sort((a, b) => b.totalMs - a.totalMs || b.transformMs - a.transformMs || a.id.localeCompare(b.id))
    .slice(0, limit)
    .map(row => ({ ...row, id: path.isAbsolute(row.id) ? path.relative(root, row.id).split(path.sep).join("/") : row.id }));
}

function importTable(root: string, files: FileResult[], limit: number) {
  const rows = topImports(root, files, limit);
  if (!rows.length) return [];
  const width = rows.reduce((max, row) => Math.max(max, row.id.length), 6);
  const column = (ms: number) => `${ms.toFixed(2)}ms`.padStart(13);
  return [
    `Import Duration Breakdown (Top ${limit})`,
    `${"Module".padEnd(width)}         Self        Total    Transform`,
    ...rows.map(row => `${row.id.padEnd(width)}${column(row.selfMs)}${column(row.totalMs)}${column(row.transformMs)}`),
  ];
}

/** Percentages use cumulative tracked work, not elapsed wall time across parallel files. */
export function formatPerformance(
  config: Pick<ResolvedLightningConfig, "root" | "experimental" | "projectName">,
  files: FileResult[],
): string {
  const { diagnostics, importDurations } = config.experimental;
  const lines: string[] = [];
  const breakdown = diagnostics && sumDurations(files);
  if (breakdown) {
    const phases = Object.entries(breakdown).sort((a, b) => b[1] - a[1]);
    const total = phases.reduce((sum, [, ms]) => sum + ms, 0);
    if (total > 0) {
      lines.push(`Phase share  ${phases.map(([key, ms]) => `${key.slice(0, -2)} ${Math.round(100 * ms / total)}%`).join(", ")}`);
      const [key, ms] = phases[0]!;
      if (ms >= total / 2) {
        if (key === "workerMs" && files.length > 1 && config.experimental.suggestSharedRunner) {
          lines.push("Worker startup dominates. Compare --no-isolate only if files can safely share module state.");
        } else if (key === "environmentMs") {
          lines.push("Environment setup dominates. Check which files actually need a DOM or browser.");
        } else if (key === "importMs" || key === "transformMs") {
          lines.push("Module loading dominates. Check barrel imports and prefer narrower entry points.");
        } else if (key === "testsMs") {
          const slowest = files.flatMap(file => file.results).sort((a, b) => b.durationMs - a.durationMs)[0];
          if (slowest) lines.push(`Slowest test  ${slowest.fullName} (${formatDuration(slowest.durationMs)})`);
        }
      }
    }
  }
  if (importDurations?.print) lines.push(...importTable(config.root, files, importDurations.limit));
  if (lines.length && config.projectName) lines.unshift(`[${config.projectName}]`);
  return lines.join("\n");
}
