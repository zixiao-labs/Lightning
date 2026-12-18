import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** Per-run ESM source by absolute config path. Plain data for both thread and fork IPC. */
export type ConfigBundles = Record<string, string>;

/** Load TS configs as native ESM so package exports use the `import` condition. */
export async function importConfig(file: string, bundles?: ConfigBundles): Promise<Record<string, unknown>> {
  if (/\.(mjs|js)$/.test(file) && !/(?:^|[/\\])vitest\.config\./.test(file)) {
    return import(pathToFileURL(file).href);
  }

  // Share only compiled source. Each worker evaluates its own module, including
  // plugin closures and any worker-dependent configuration.
  let code = bundles?.[file];
  if (code === undefined) {
    code = await bundleConfig(file);
    if (bundles) bundles[file] = code;
  }

  // Keep the generated module beside the config for project-local package
  // resolution. Unique filenames also avoid Node's module cache on reload.
  const temporaryFile = `${file}.lightning-${randomUUID()}.mjs`;
  try {
    await writeFile(temporaryFile, code, { flag: "wx" });
    return await import(pathToFileURL(temporaryFile).href);
  } finally {
    await rm(temporaryFile, { force: true });
  }
}

async function bundleConfig(file: string): Promise<string> {
  const [{ rolldown }, { transform }] = await Promise.all([
    import("rolldown"),
    import("rolldown/experimental"),
  ]);
  const bundle = await rolldown({
    input: file,
    platform: "node",
    // Bundle local TS helpers, leaving packages to Node's native ESM loader.
    external: (id) => id !== "vitest/config" && !id.startsWith(".") && !path.isAbsolute(id),
    treeshake: false,
    plugins: [{
      name: "lightning:config-compatibility",
      resolveId(id) {
        if (id === "vitest/config") return { id: import.meta.resolve("@lightning-js/lightning/config"), external: true };
        return null;
      },
    }, {
      name: "lightning:config-file-scope",
      async transform(code, id) {
        if (!/\.[cm]?[jt]sx?$/.test(id)) return;
        const fileURL = JSON.stringify(pathToFileURL(id).href);
        const result = await transform(id, code, {
          define: {
            "import.meta.url": fileURL,
            "import.meta.dirname": JSON.stringify(path.dirname(id)),
            "import.meta.filename": JSON.stringify(id),
            // Native resolve's parent URL requires an experimental Node flag.
            "import.meta.resolve": `(specifier) => __lightning_resolve(specifier, ${fileURL})`,
          },
          inject: {
            __lightning_resolve: [import.meta.resolve("import-meta-resolve"), "resolve"],
          },
          sourcemap: true,
        });
        if (result.errors.length) throw result.errors[0];
        return { code: result.code, map: result.map ?? null };
      },
    }],
  });

  try {
    const { output } = await bundle.generate({
      format: "esm",
      codeSplitting: false,
      sourcemap: "inline",
    });
    const chunk = output.find((entry) => entry.type === "chunk" && entry.isEntry);
    if (!chunk || chunk.type !== "chunk") {
      throw new Error(`Failed to compile config: ${file}`);
    }
    return chunk.code;
  } finally {
    await bundle.close();
  }
}
