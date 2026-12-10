import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { FileResult, ResolvedLightningConfig } from "../types.ts";
import { fileFailed } from "../reporters/summary.ts";
import { normalizePath } from "./path-utils.ts";

/** File-level history, shared across one-shot executions of this workspace. */
export async function loadFailureHistory(root: string) {
  const dir = path.join(root, "test-results");
  const cache = path.join(dir, ".last-failed-v1.json");
  const failed = new Set<string>();
  try {
    const parsed: unknown = JSON.parse(await readFile(cache, "utf8"));
    if (Array.isArray(parsed)) for (const key of parsed) if (typeof key === "string") failed.add(key);
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  function key(config: ResolvedLightningConfig, file: string, instance?: string) {
    return JSON.stringify([
      config.projectName ?? "", normalizePath(path.relative(root, config.root)),
      instance === undefined ? ["node", config.environment] : ["browser", instance],
      normalizePath(path.relative(root, file)),
    ]);
  }
  const before = JSON.stringify([...failed].sort());
  return {
    select(config: ResolvedLightningConfig, files: string[]) {
      return files.filter((file) => failed.has(key(config, file)) || (config.browser.enabled
        && config.browser.instances.some(({ name }) => failed.has(key(config, file, name)))));
    },
    record(config: ResolvedLightningConfig, results: FileResult[], specs: Set<string>, hasOnly: boolean) {
      for (const result of results) {
        if (!specs.has(result.filepath)) continue;
        const id = key(config, result.filepath, result.browserInstance);
        if (fileFailed(result)) failed.add(id);
        // A name filter may not have executed every earlier failure.
        else if (!hasOnly && !config.testNamePattern) failed.delete(id);
      }
    },
    async save() {
      const next = JSON.stringify([...failed].sort());
      if (next === before) return;
      await mkdir(dir, { recursive: true });
      const staging = path.join(dir, `.last-failed-${randomUUID()}.tmp`);
      try {
        await writeFile(staging, next);
        await rename(staging, cache);
      } finally {
        await rm(staging, { force: true });
      }
    },
  };
}
