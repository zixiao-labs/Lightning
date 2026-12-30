import path from "node:path";
import { createServer } from "@nasti-toolchain/nasti";
import type { FileResult, ResolvedLightningConfig } from "../types.ts";
import { BrowserTestHub } from "../browser/middleware.ts";
import { createBrowserApiPlugin } from "../browser/plugin.ts";
import { runFilesInBrowser, validateBrowserCoverage } from "../browser/pool.ts";
import { runTestFile } from "../runtime/file-runner.ts";
import type { Trace } from "../runtime/trace.ts";
import { DependencyGraph, createDepTrackerPlugin } from "./dep-graph.ts";
import { normalizePath } from "./path-utils.ts";
import { createTestServer } from "./test-server.ts";
import { errorFileResult } from "./pool.ts";

export async function createWatchProject(config: ResolvedLightningConfig, onChange: () => void) {
  const graph = new DependencyGraph();
  const browser = config.browser.enabled;
  const hub = browser ? new BrowserTestHub() : undefined;
  if (browser) validateBrowserCoverage(config);
  const nasti = {
    ...config.nasti,
    plugins: [
      createDepTrackerPlugin(graph, config.root),
      ...(browser ? [createBrowserApiPlugin()] : []),
      ...(config.nasti.plugins ?? []),
    ],
  };
  const server = browser
    ? await createServer({ ...nasti, server: { ...nasti.server, host: "127.0.0.1" } })
    : await createTestServer({ ...config, nasti }, true);
  const dirty = new Set<string>();
  let invalidating = false;
  function changed(file: string) {
    if (invalidating) return;
    dirty.add(normalizePath(path.resolve(config.root, file)));
    onChange();
  }
  for (const event of ["add", "change", "unlink"]) server.watcher.on(event, changed);
  try {
    if (hub) {
      server.devtools.mount("/__lightning__", hub.handler);
      await server.listen(0);
    }
  } catch (error) {
    await server.close();
    throw error;
  }

  return {
    config, graph, dirty,
    async run(
      effective: ResolvedLightningConfig, files: string[], changed: string[], hasGlobalOnly: boolean,
      signal: AbortSignal, onFileDone: (file: FileResult) => Promise<void>, trace: Trace,
    ) {
      const relevant = new Set(files);
      for (const file of changed) {
        relevant.add(file);
        for (const importer of graph.getTransitiveImporters(file)) relevant.add(importer);
      }
      // At the next run boundary, refresh paths that Nasti may have cached while the
      // previous run was still executing. Its public graph doesn't evict evaluated SSR modules.
      invalidating = true;
      try {
        if (browser) {
          const modules = server.environments.client?.moduleGraph;
          for (const file of relevant) {
            for (const mod of modules?.getModulesByFile(file) ?? []) modules?.invalidateModuleAndImporters(mod);
          }
        } else {
          for (const file of relevant) server.watcher.emit("change", file);
        }
      } finally {
        invalidating = false;
      }
      if (hub) return runFilesInBrowser({ config: effective, files, hasGlobalOnly, server, hub, signal, onFileDone, trace });
      const results: FileResult[] = [];
      for (const file of files) {
        if (signal.aborted) break;
        const result = await runTestFile({ config: effective, file, server, hasGlobalOnly, trace }).catch((error) => ({
          ...errorFileResult(file, error),
          ...(effective.projectName ? { projectName: effective.projectName } : {}),
        }));
        if (signal.aborted) break;
        results.push(result);
        await onFileDone(result);
      }
      return results;
    },
    close: server.close,
  };
}

export type WatchProject = Awaited<ReturnType<typeof createWatchProject>>;
