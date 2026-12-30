import path from "node:path";
import type { NastiPlugin } from "@nasti-toolchain/nasti";
import { importTimingKey } from "../runtime/import-timing.ts";

/** Nasti evaluates static imports before the body, so the probes time only the body itself. */
export function createImportTimingPlugin(): NastiPlugin {
  return {
    name: "lightning:import-timing",
    enforce: "post",
    async transform(code, id) {
      if (!/\.[cm]?[jt]sx?$/.test(id) || !path.isAbsolute(id) || code.startsWith("#!")) return null;
      const { default: MagicString } = await import("magic-string");
      const source = new MagicString(code);
      const mark = `globalThis.${importTimingKey}?.(${JSON.stringify(id)},`;
      source.prepend(`${mark}true);\n`).append(`\n;${mark}false);`);
      return { code: source.toString(), map: JSON.parse(source.generateMap({ hires: true, source: id }).toString()) };
    },
  };
}
