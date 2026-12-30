import path from "node:path";
import { createIstanbulCoverageReport } from "../coverage/istanbul.ts";
import type { FileResult, ResolvedLightningConfig } from "../types.ts";
import type { Trace } from "../runtime/trace.ts";

export async function reportRunCoverage(config: ResolvedLightningConfig, files: FileResult[], projectFiles: number, trace: Trace) {
  if (!config.coverage.enabled) return { complete: false, failure: undefined };
  const start = performance.now();
  try {
    return await trace.run("coverage", {
      "test.project": config.projectName, "test.coverage.provider": config.coverage.provider,
    }, () => generateCoverage(config, files, projectFiles));
  } finally {
    if (process.env.DEBUG?.split(/[,\s]+/).includes("lightning:coverage")) {
      const elapsed = (performance.now() - start).toFixed(1);
      console.error(`lightning:coverage ${config.coverage.provider} report (${files.length} files): ${elapsed}ms`);
    }
  }
}

async function generateCoverage(config: ResolvedLightningConfig, files: FileResult[], projectFiles: number) {
  const { thresholds: _thresholds, ...coverage } = config.coverage;
  const istanbul = coverage.provider === "istanbul";
  const expected = projectFiles * (config.browser.enabled ? config.browser.instances.length : 1);
  const complete = files.length === expected && files.every((file) =>
    !file.error && !file.partial && (istanbul ? file.istanbulCoverage : file.coverage) !== undefined);
  const reportConfig = complete ? config : { ...config, coverage };
  let report;
  if (istanbul) {
    report = await createIstanbulCoverageReport(reportConfig, files.map((file) => file.istanbulCoverage ?? {}));
  } else {
    const { reportCoverage } = await import("./test-server.ts");
    report = await reportCoverage(reportConfig, files.flatMap((file) => file.coverage ?? []));
  }
  const failure: FileResult | undefined = report.thresholdErrors.length
    ? { filepath: path.resolve(config.root, coverage.reportsDirectory), results: [], durationMs: 0,
      error: { message: report.thresholdErrors.join("\n") },
      ...(config.projectName ? { projectName: config.projectName } : {}),
    } : undefined;
  return { complete, failure };
}

export function checkCoverageOutputConflicts(configs: ResolvedLightningConfig[]): void {
  const owners = new Map<string, string>();
  for (const config of configs) {
    if (!config.coverage.enabled) continue;
    const name = config.projectName ?? config.root;
    const dir = path.resolve(config.root, config.coverage.reportsDirectory);
    const targets = new Set(config.coverage.reporter.flatMap((reporter) => {
      if (reporter === "json") return ["coverage-final.json"];
      if (reporter === "lcov") return ["lcov.info", path.join("lcov-report", "index.html")];
      if (reporter === "html") return ["index.html"];
      return [];
    }));
    for (const target of targets) {
      const output = path.join(dir, target);
      const owner = owners.get(output);
      if (owner !== undefined) {
        throw new Error(`Coverage report path conflict: projects '${owner}' and '${name}' both write ${output}. Set distinct coverage.reportsDirectory values.`);
      }
      owners.set(output, name);
    }
  }
}
