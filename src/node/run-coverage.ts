import path from "node:path";
import { createIstanbulCoverageReport } from "../coverage/istanbul.ts";
import type { FileResult, ResolvedLightningConfig } from "../types.ts";
import { reportCoverage } from "./test-server.ts";

export async function coverageFailure(config: ResolvedLightningConfig, files: FileResult[]): Promise<FileResult | undefined> {
  if (!config.coverage.enabled) return;
  const report = config.coverage.provider === "istanbul"
    ? await createIstanbulCoverageReport(config, files.map((file) => file.istanbulCoverage ?? {}))
    : await reportCoverage(config, files.flatMap((file) => file.coverage ?? []));
  if (report.thresholdErrors.length) {
    return { filepath: path.join(config.root, "coverage"), results: [], durationMs: 0,
      error: { message: report.thresholdErrors.join("\n") },
      ...(config.projectName ? { projectName: config.projectName } : {}),
    };
  }
}
