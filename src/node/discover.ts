import { glob } from "tinyglobby";
import type { ResolvedLightningConfig } from "../types.ts";
import { normalizePath } from "./path-utils.ts";

export const TYPECHECK_INCLUDE = ["**/*.test-d.ts", "**/*.spec-d.ts"];

function isTypeTestFile(file: string): boolean {
  return /\.(?:test|spec)-d\.[cm]?ts$/.test(file);
}

export function filterFiles(files: string[], filters: string[]): string[] {
  if (filters.length === 0) return files;
  const needles = filters.map(normalizePath);
  return files.filter((file) => {
    const candidate = normalizePath(file);
    return needles.some((needle) => candidate.includes(needle));
  });
}

export async function discover(config: ResolvedLightningConfig, filters: string[], include = config.include) {
  const files = await glob(include, {
    cwd: config.root, ignore: config.exclude, absolute: true, dot: false, followSymbolicLinks: false,
  });
  return filterFiles(files.sort(), filters);
}

export async function discoverRuntime(config: ResolvedLightningConfig, filters: string[]) {
  return (await discover(config, filters)).filter((file) => !isTypeTestFile(file));
}
