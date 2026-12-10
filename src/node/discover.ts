import { glob } from "tinyglobby";
import { isTypeTestFile } from "../typecheck/index.ts";
import type { ResolvedLightningConfig } from "../types.ts";
import { normalizePath } from "./path-utils.ts";

export function filterFiles(files: string[], filters: string[]): string[] {
  if (filters.length === 0) return files;
  const needles = filters.map(normalizePath);
  return files.filter((file) => needles.some((needle) => file.includes(needle)));
}

export async function discover(config: ResolvedLightningConfig, filters: string[], include = config.include) {
  const files = await glob(include, {
    cwd: config.root, ignore: config.exclude, absolute: true, dot: false, followSymbolicLinks: false,
  });
  return filterFiles(files.map(normalizePath).sort(), filters);
}

export async function discoverRuntime(config: ResolvedLightningConfig, filters: string[]) {
  return (await discover(config, filters)).filter((file) => !isTypeTestFile(file));
}
