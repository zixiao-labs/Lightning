import type { NastiPlugin } from "@nasti-toolchain/nasti";

export const COMPATIBILITY_ALIASES: Record<string, string> = {
  vitest: "@lightning-js/lightning",
  "vitest/config": "@lightning-js/lightning/config",
  "@vitest/browser/context": "@lightning-js/lightning/browser",
  "@jest/globals": "@lightning-js/lightning",
};

// Nasti includes the bundler-only "module" condition even for external SSR
// imports. The API's module entry has extensionless imports Node cannot load.
// Resolve only actual imports, using the same native entry as the Node SDK.
const NODE_ALIASES = {
  ...COMPATIBILITY_ALIASES,
  get "@opentelemetry/api"() { return import.meta.resolve("@opentelemetry/api"); },
};

/** Rewrite only import/export sources, not comments or ordinary string values. */
export async function rewriteCompatibilityImports(code: string, id: string): Promise<string> {
  return (await rewriteImportSources(code, id)).code;
}

export async function rewriteImportSources(code: string, id: string, aliases: Record<string, string> = NODE_ALIASES) {
  if (!Object.keys(aliases).some((alias) => code.includes(alias))) return { code, map: null };
  const { parseSync } = await import("rolldown/utils");
  const result = parseSync(id, code);
  if (result.errors.length) throw new Error(`Cannot parse ${id}: ${result.errors[0]?.message}`);
  const edits: Array<{ start: number; end: number; value: string }> = [];
  function visit(value: unknown): void {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) { value.forEach(visit); return; }
    const node = value as Record<string, unknown>;
    if (["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration", "ImportExpression"].includes(String(node.type))) {
      const source = node.source as { value?: unknown; start?: number; end?: number } | undefined;
      const replacement = typeof source?.value === "string" ? aliases[source.value] : undefined;
      if (replacement && source?.start !== undefined && source.end !== undefined) {
        edits.push({ start: source.start, end: source.end, value: JSON.stringify(replacement) });
      }
    }
    Object.values(node).forEach(visit);
  }
  visit(result.program);
  if (!edits.length) return { code, map: null };
  const { default: MagicString } = await import("magic-string");
  const source = new MagicString(code);
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    source.overwrite(edit.start, edit.end, edit.value);
  }
  return {
    code: source.toString(),
    map: JSON.parse(source.generateMap({ source: id, includeContent: true, hires: true }).toString()),
  };
}

export function createCompatibilityPlugin(): NastiPlugin {
  return {
    name: "lightning:compatibility",
    enforce: "pre",
    async transform(code, id) {
      if (!/\.[cm]?[jt]sx?$/.test(id.split("?")[0] ?? id)) return null;
      const next = await rewriteImportSources(code, id, this.environment?.consumer === "server" ? NODE_ALIASES : COMPATIBILITY_ALIASES);
      return next.code === code ? null : next;
    },
  };
}
