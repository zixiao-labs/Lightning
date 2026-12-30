import { defineConfig } from "tsdown";
import { fileURLToPath } from "node:url";
import license from "unplugin-license/rolldown";

const uiKitStyles = import.meta.resolve("@zixiao-labs/ui-kits-react/styles.css");

export default defineConfig([
  // Node surface: CLI, programmatic API, pool worker, and the ./browser
  // subpath (DOM helpers usable from jsdom/happy-dom environments too).
  {
    entry: {
      index: "src/index.ts",
      cli: "src/cli.ts",
      worker: "src/runtime/worker.ts",
      browser: "src/browser/public.ts",
      config: "src/config/index.ts",
      globals: "src/globals.ts",
    },
    format: "esm",
    platform: "node",
    target: "node22.12",
    dts: true,
    clean: true,
    deps: { neverBundle: ["@nasti-toolchain/nasti"] },
  },
  // Browser runtime served verbatim to test pages as the virtual module behind
  // /@modules/@lightning-js/lightning. Built alone so it stays a single
  // self-contained file: shared chunks would become relative imports the dev
  // server can't serve from a virtual module URL.
  {
    entry: { "browser-runtime": "src/browser/runtime-entry.ts" },
    format: "esm",
    platform: "browser",
    target: "es2022",
    dts: false,
    clean: false,
    deps: { alwaysBundle: ["expect-type"], onlyBundle: ["expect-type"] },
    // Emit .mjs like the node config so plugin.ts can address one filename.
    fixedExtension: true,
  },
  // A self-contained UI shipped with the CLI; React and the kit are build-only
  // dependencies and are never loaded by the runner or workers.
  {
    entry: { "test-ui": "src/ui/client.tsx" },
    format: "esm",
    platform: "browser",
    target: "es2022",
    outDir: "dist/test-ui",
    clean: false,
    dts: false,
    minify: true,
    deps: {
      alwaysBundle: [/.+/],
      onlyBundle: [
        "react", "react-dom", "scheduler",
        "@zixiao-labs/ui-kits-react", "@material/material-color-utilities", "@gravity-ui/icons",
        "react-aria-components", "react-aria", "react-stately", "@internationalized/number", "@internationalized/string", "clsx", "use-sync-external-store",
        "@vgpu/core", "@vgpu/wgsl", "vgpu",
      ],
    },
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [license({ output: { file: "NOTICE.md" } })],
    copy: [
      "src/ui/index.html",
      "src/ui/test-ui.css",
      { from: fileURLToPath(uiKitStyles), rename: "ui-kit.css" },
      { from: fileURLToPath(new URL("LICENSE.glisse", uiKitStyles)), rename: "LICENSE-Glisse.txt" },
      { from: "docs/brand/icons/lightning-icon.svg", rename: "lightning.svg" },
    ],
  },
]);
