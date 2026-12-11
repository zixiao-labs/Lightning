import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import type { FileResult, ResolvedLightningConfig } from "../types.ts";
import { fileFailed } from "../reporters/summary.ts";
import { normalizePath } from "./path-utils.ts";

async function readHistory(cache: string): Promise<Set<string>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(cache, "utf8"));
    if (!Array.isArray(parsed) || parsed.some((key) => typeof key !== "string")) {
      throw new Error("expected a list of failure keys");
    }
    return new Set<string>(parsed);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw new Error(`Could not read failure history ${cache}: ${String(error)}`, { cause: error });
  }
}

async function acquireLock(lock: string) {
  const deadline = performance.now() + 2_000;
  for (;;) {
    try {
      return await open(lock, "wx");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${lock}`);
      await setTimeout(25);
    }
  }
}

/** File-level history, shared across one-shot executions of this workspace. */
export async function loadFailureHistory(root: string) {
  const dir = path.join(root, "test-results");
  const cache = path.join(dir, ".last-failed-v1.json");
  const failed = await readHistory(cache);
  const changes = new Map<string, boolean>();

  function key(config: ResolvedLightningConfig, file: string, instance?: string) {
    return JSON.stringify([
      config.projectName ?? "", normalizePath(path.relative(root, config.root)),
      instance === undefined ? ["node", config.environment] : ["browser", instance],
      normalizePath(path.relative(root, file)),
    ]);
  }
  return {
    select(config: ResolvedLightningConfig, files: string[], typecheck = false) {
      return files.filter((file) => config.browser.enabled && !typecheck
        ? config.browser.instances.some(({ name }) => failed.has(key(config, file, name)))
        : failed.has(key(config, file)));
    },
    record(config: ResolvedLightningConfig, results: FileResult[], specs: Set<string>) {
      for (const result of results) {
        if (!specs.has(result.filepath)) continue;
        const id = key(config, result.filepath, result.browserInstance);
        if (fileFailed(result)) changes.set(id, true);
        else if (!result.partial) changes.set(id, false);
      }
    },
    async save() {
      if (!changes.size) return;
      const lock = `${cache}.lock`;
      try {
        await mkdir(dir, { recursive: true });
        const handle = await acquireLock(lock);
        try {
          const latest = await readHistory(cache);
          const before = JSON.stringify([...latest].sort());
          for (const [id, didFail] of changes) {
            if (didFail) latest.add(id);
            else latest.delete(id);
          }
          const next = JSON.stringify([...latest].sort());
          if (next === before) return;
          const staging = path.join(dir, `.last-failed-${randomUUID()}.tmp`);
          try {
            await writeFile(staging, next, { flag: "wx" });
            await rename(staging, cache);
          } finally {
            await rm(staging, { force: true });
          }
        } finally {
          await handle.close().finally(() => rm(lock, { force: true }));
        }
      } catch (error) {
        console.warn(`[lightning] Could not save failure history ${cache}: ${String(error)}`);
      }
    },
  };
}
