/**
 * Real-browser regression: pnpm build && node --test test/browser-workflows.integration.mjs
 * Requires Playwright with an installed Chromium, just like browser mode itself.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { contrastRatio, themePresets, zixiaoDarkColors } from "@zixiao-labs/ui-kits-react/theme";

const root = fileURLToPath(new URL("../", import.meta.url));
const fixture = new URL("./__fixtures__/browser-workflows/", import.meta.url);

async function temporaryFixture(t) {
  const dir = await mkdtemp(path.join(root, "test/.browser-workflows-"));
  await cp(fixture, dir, { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function start(args) {
  const child = spawn(process.execPath, ["bin/lightning.mjs", ...args], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  const exited = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code, signal) => resolve({ code, signal }));
  });
  return { child, exited, output: () => output };
}

async function waitFor(run, predicate, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate(run.output())) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`Browser workflow timed out:\n${run.output()}`);
}

async function finish(run) {
  const result = await Promise.race([
    run.exited,
    new Promise((_, reject) => {
      const timer = setTimeout(() => {
        run.child.kill("SIGKILL");
        reject(new Error(`Browser workflow did not exit:\n${run.output()}`));
      }, 15000);
      timer.unref();
    }),
  ]);
  return result;
}

test("Chromium connects browser spans to the coordinator and flushes before closing the page", { timeout: 30000 }, async t => {
  const dir = await temporaryFixture(t);
  await writeFile(path.join(dir, "lightning.config.mjs"), `export default { test: {
    browser: { enabled: true },
    experimental: { openTelemetry: { enabled: true, sdkPath: "./otel.mjs", browserSdkPath: "./web.ts" } },
  } };`);
  await writeFile(path.join(dir, "otel.mjs"), `
    import { NodeTracerProvider, SimpleSpanProcessor, InMemorySpanExporter } from "@opentelemetry/sdk-trace-node";
    const exporter = new InMemorySpanExporter();
    const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    provider.register();
    export default { async shutdown() {
      const file = exporter.getFinishedSpans().find(s => s.name === "lightning.file");
      console.log("FILE=" + file.spanContext().spanId);
      await provider.shutdown();
    } };`);
  await writeFile(path.join(dir, "web.ts"), `
    import { WebTracerProvider, SimpleSpanProcessor, InMemorySpanExporter } from "@opentelemetry/sdk-trace-web";
    const exporter = new InMemorySpanExporter();
    const provider = new WebTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    provider.register();
    export default { async shutdown() {
      const spans = exporter.getFinishedSpans();
      const tests = spans.find(s => s.name === "lightning.tests");
      const test = spans.find(s => s.name === "lightning.test");
      if (test.parentSpanContext.spanId !== tests.spanContext().spanId) throw new Error("lost test parent");
      const custom = spans.find(s => s.name === "custom");
      if (custom.parentSpanContext.spanId !== test.spanContext().spanId) throw new Error("lost custom parent");
      await provider.shutdown();
      await new Promise(r => setTimeout(r, 20));
      console.log("PARENT=" + tests.parentSpanContext.spanId);
    } };`);
  await writeFile(path.join(dir, "traced.spec.ts"), `
    import { test } from "vitest";
    import { trace } from "@opentelemetry/api";
    import { value } from "./value";
    test("traced", () => {
      trace.getTracer("app").startSpan("custom").end();
      if (value() !== 1) throw new Error("bad dependency");
    });`);
  const run = start(["run", "--root", dir, "--profile", "traced.spec"]);
  t.after(() => { if (run.child.exitCode === null) run.child.kill("SIGKILL"); });
  assert.equal((await finish(run)).code, 0, run.output());
  const file = run.output().match(/FILE=([a-f0-9]{16})/)?.[1];
  assert.ok(file, run.output());
  assert.equal(run.output().match(/PARENT=([a-f0-9]{16})/)?.[1], file, run.output());
  assert.match(run.output(), /Import Duration Breakdown[\s\S]*value.ts/);
});

test("Chromium coverage reports executed project JavaScript", { timeout: 30000 }, async (t) => {
  const dir = await temporaryFixture(t);
  const run = start(["run", "--root", dir, "--coverage"]);
  t.after(() => { if (run.child.exitCode === null) run.child.kill("SIGKILL"); });
  assert.equal((await finish(run)).code, 0, run.output());
  const report = JSON.parse(await readFile(path.join(dir, "coverage/coverage-final.json"), "utf8"));
  const source = Object.values(report).find((file) => file.path.endsWith("/value.ts"));
  assert.ok(source, "project source appears in coverage");
  assert.ok(Object.values(source.s).some((hits) => hits > 0), "executed source has statement hits");
  assert.ok(Object.values(source.f).some((hits) => hits > 0), "executed source has function hits");
});

test("Browser Mode loads specs with literal '+' and '@' in the path", { timeout: 30000 }, async (t) => {
  const dir = await temporaryFixture(t);
  const name = "math+@utils.spec.ts";
  await writeFile(path.join(dir, name), `
    import { test, expect } from "vitest";
    import { value } from "./value";
    test("loads the actual TypeScript spec", () => {
      const expected: number = 1;
      expect(value()).toBe(expected);
    });
  `);
  const run = start(["run", "--root", dir, "--reporter", "json", name]);
  t.after(() => { if (run.child.exitCode === null) run.child.kill("SIGKILL"); });
  assert.equal((await finish(run)).code, 0, run.output());
  const { files } = JSON.parse(run.output());
  assert.deepEqual(files.map((file) => [path.basename(file.filepath), file.results[0].state]), [[name, "pass"]]);
});

test("Browser Mode does not mistake a percent-encoded filename for a spec with a fragment delimiter", { timeout: 30000 }, async (t) => {
  const dir = await temporaryFixture(t);
  const name = "value#extra.spec.ts";
  await writeFile(path.join(dir, name), 'import { test } from "vitest"; test("real spec", () => {});');
  await writeFile(path.join(dir, "value%23extra.spec.ts"), 'import { test } from "vitest"; test("different spec", () => {});');
  const run = start(["run", "--root", dir, "--reporter", "json", name]);
  t.after(() => { if (run.child.exitCode === null) run.child.kill("SIGKILL"); });
  assert.equal((await finish(run)).code, 1, run.output());
  const { files } = JSON.parse(run.output());
  assert.equal(files.length, 1);
  assert.equal(path.basename(files[0].filepath), name);
  assert.deepEqual(files[0].results, []);
  assert.match(files[0].error.message, /Nasti 3\.1 does not support/);
});

test("Firefox and WebKit coverage fail explicitly before browser launch", { timeout: 30000 }, async (t) => {
  const dir = await temporaryFixture(t);
  for (const browser of ["firefox", "webkit"]) {
    const run = start(["run", "--root", dir, "--coverage", "--browser-name", browser]);
    assert.notEqual((await finish(run)).code, 0, run.output());
    assert.match(run.output(), /coverage requires Chromium/i);
    assert.doesNotMatch(run.output(), /Executable doesn't exist/);
  }
});

test("Istanbul collects original-source counters in Chromium", { timeout: 30000 }, async (t) => {
  const dir = await temporaryFixture(t);
  const run = start(["run", "--root", dir, "--coverage", "--coverage-provider", "istanbul"]);
  assert.equal((await finish(run)).code, 0, run.output());
  const report = JSON.parse(await readFile(path.join(dir, "coverage/coverage-final.json"), "utf8"));
  const source = report[path.join(dir, "value.ts")];
  assert.ok(Object.values(source.f).some((hits) => hits > 0));
});

test("browser watch reruns affected dependencies and batches changes during a run", { timeout: 45000 }, async (t) => {
  const dir = await temporaryFixture(t);
  const run = start(["watch", "--root", dir]);
  t.after(async () => {
    if (run.child.exitCode === null) run.child.kill("SIGTERM");
    await finish(run);
  });
  const readyCount = (output) => (output.match(/Browser watch ready/g) ?? []).length;
  await waitFor(run, (output) => readyCount(output) === 1);
  await writeFile(path.join(dir, "value.ts"), "export function value(): number { return 2; }\n");
  await waitFor(run, (output) => output.includes("VALUE:2"));
  // These changes land during the delayed test, and must yield exactly one
  // subsequent pool containing the final source, not concurrent runs.
  await writeFile(path.join(dir, "value.ts"), "export function value(): number { return 3; }\n");
  await writeFile(path.join(dir, "value.ts"), "export function value(): number { return 4; }\n");
  await waitFor(run, (output) => readyCount(output) === 3);
  assert.match(run.output(), /VALUE:4/);
  assert.equal((run.output().match(/UNRELATED/g) ?? []).length, 1, run.output());
  assert.doesNotMatch(run.output(), /failed|SSR|running once/i);
  run.child.kill("SIGTERM");
  const result = await finish(run);
  assert.equal(result.code, 0, run.output());
  assert.equal(result.signal, null);
  assert.match(run.output(), /browser watch stopped/);
});

test("named browser instances honor their viewports and keep native traces only for failures", { timeout: 30000 }, async (t) => {
  const dir = await temporaryFixture(t);
  await writeFile(path.join(dir, "lightning.config.mjs"), `export default { test: {
    include: ["viewport.spec.ts"], isolate: false,
    browser: { enabled: true, traceView: "failure-only", instances: [
      { browser: "chromium", name: "phone", viewport: { width: 390, height: 700 } },
      { browser: "chromium", name: "desktop", viewport: { width: 1280, height: 800 } },
    ] },
  } };`);
  await writeFile(path.join(dir, "viewport.spec.ts"), `
    import { test, expect } from "@lightning-js/lightning";
    test("narrow", () => expect(innerWidth).toBe(390));
  `);
  const run = start(["run", "--root", dir, "--reporter", "json"]);
  t.after(() => { if (run.child.exitCode === null) run.child.kill("SIGKILL"); });
  assert.equal((await finish(run)).code, 1, run.output());
  const { files } = JSON.parse(run.output());
  assert.deepEqual(files.map((file) => [file.browserInstance, file.results[0].state]),
    [["phone", "pass"], ["desktop", "fail"]]);
  assert.equal(files[0].browserTrace, undefined);
  assert.match(files[1].browserTrace, /browser-traces[/\\].+\.zip$/);
  assert.equal((await readFile(files[1].browserTrace)).subarray(0, 2).toString(), "PK");
});

test("Test UI watches Node and browser projects, reruns, and renders every UI Kits theme", { timeout: 45000 }, async (t) => {
  const dir = await temporaryFixture(t);
  await writeFile(path.join(dir, "lightning.config.mjs"), `export default { test: {
    ui: true, projects: [
      { test: { name: "first", include: ["one.case.ts"], experimental: { importDurations: true } } },
      { test: { name: "second", include: ["two.case.ts"] } },
      { test: { name: "third", include: ["browser.case.ts"], browser: {
        enabled: true, instances: [{ browser: "chromium", name: "desk" }],
      } } },
    ],
  } };`);
  await writeFile(path.join(dir, "leaf.ts"), "export const value = 1;");
  await writeFile(path.join(dir, "middle.ts"), "export { value } from './leaf';");
  await writeFile(path.join(dir, "one.case.ts"), `
    import { test, expect } from "vitest";
    import { value } from "./middle";
    test("dependency result", () => expect(value).toBe(2));
  `);
  await writeFile(path.join(dir, "two.case.ts"), `
    import { test, expect } from "vitest";
    test("independent", () => expect("old").toMatchSnapshot());
  `);
  await writeFile(path.join(dir, "browser.case.ts"), `
    import { test, expect, vi } from "vitest";
    test("browser facts", () => {
      vi.useFakeTimers();
      expect(document.querySelector("body")).not.toBeNull();
    });
  `);
  const run = start(["--root", dir, "--no-open"]);
  t.after(async () => {
    if (run.child.exitCode === null) run.child.kill("SIGTERM");
    await finish(run);
  });
  await waitFor(run, (out) => /Lightning Test UI: http:\/\/127\.0\.0\.1:\d+\/#[a-f0-9]+/.test(out));
  const ui = new URL(/Lightning Test UI: (\S+)/.exec(run.output())[1]);
  const headers = { Authorization: `Bearer ${ui.hash.slice(1)}` };
  const api = (route, options) => fetch(new URL(`/api/${route}`, ui), options);
  assert.equal((await api("state")).status, 403);
  assert.equal((await api("run/all", { method: "POST", headers: { ...headers, Origin: "https://example.test" } })).status, 404);
  assert.equal((await api("run/file/00000000-0000-0000-0000-000000000000", {
    method: "POST", headers: { ...headers, Origin: ui.origin },
  })).status, 404);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(ui.href);
  await page.getByRole("heading", { name: "one.case.ts" }).waitFor();
  await page.getByText("expected 1 to be 2", { exact: false }).first().waitFor();
  await waitFor(run, (out) => (out.match(/Watch ready/g) ?? []).length === 1);
  await page.getByRole("heading", { name: "3 tests", exact: true }).waitFor();
  await page.getByRole("button", { name: "Timing breakdown" }).click();
  const modules = page.getByRole("table", { name: "Slowest imports (ms)" });
  await modules.getByRole("rowheader", { name: "leaf.ts" }).waitFor();
  await modules.getByRole("rowheader", { name: "middle.ts" }).waitFor();
  const trace = page.getByRole("button", { name: "Stack trace" });
  assert.equal(await trace.getAttribute("aria-expanded"), "false");
  await trace.press("Enter");
  await page.locator(".failure pre").filter({ hasText: "one.case.ts" }).waitFor();
  await page.getByRole("button", { name: /browser.case.ts.*third.*desk/ }).click();
  await page.getByText("browser facts", { exact: true }).waitFor();
  await page.setViewportSize({ width: 320, height: 720 });
  await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.evaluate(() => { document.documentElement.style.removeProperty("font-size"); });
  await page.setViewportSize({ width: 390, height: 720 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const state = await api("state", { headers });
  assert.equal((await api("state", { headers: { ...headers, "If-None-Match": state.headers.get("etag") } })).status, 304);

  const style = page.getByRole("button", { name: / Style$/ });
  const mode = page.getByRole("button", { name: / Mode$/ });
  const palette = page.getByRole("button", { name: / Palette$/ });
  const status = page.getByRole("button", { name: /Filter by status/ });
  for (const trigger of [style, mode, palette, status]) {
    assert.equal(await trigger.and(page.locator(".zx-select-trigger")).count(), 1);
  }
  const listbox = page.getByRole("listbox");
  async function choose(trigger, label) {
    await trigger.click();
    await listbox.getByRole("option", { name: label, exact: true }).click();
    await listbox.waitFor({ state: "hidden" });
  }
  async function assertSelectedDurationContrast() {
    const { foreground, background, scheme } = await page.locator(".files button[aria-current=true]").evaluate((row) => {
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d");
      function toHex(color) {
        context.clearRect(0, 0, 1, 1);
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        const rgb = context.getImageData(0, 0, 1, 1).data.slice(0, 3);
        return `#${Array.from(rgb, (channel) => channel.toString(16).padStart(2, "0")).join("")}`;
      }
      const { zxStyle, zxColorMode } = document.documentElement.dataset;
      return {
        foreground: toHex(getComputedStyle(row.querySelector(".time")).color),
        background: toHex(getComputedStyle(row).backgroundColor),
        scheme: `${zxStyle}/${zxColorMode}`,
      };
    });
    const ratio = contrastRatio(foreground, background);
    assert.ok(ratio >= 4.5, `${scheme} selected duration: ${foreground} on ${background} is ${ratio.toFixed(2)}:1`);
  }
  await choose(status, "Failed");
  await page.getByRole("heading", { name: "one.case.ts" }).waitFor();
  assert.equal(await page.getByRole("button", { name: /browser.case.ts.*third.*desk/ }).count(), 0);
  await choose(status, "All states");
  await page.getByRole("searchbox").fill("missing test");
  await page.getByRole("heading", { name: "No matching files" }).waitFor();
  await page.getByRole("button", { name: "Clear search" }).click();
  await page.getByRole("heading", { name: "browser.case.ts" }).waitFor();
  const styles = ["clean", "endfield", "hepo", "hepo-interior", "minimal", "soft", "brutalist"];
  await choose(mode, "light");
  await page.locator('html[data-zx-color-mode="light"]').waitFor({ state: "attached" });
  for (const name of styles) {
    await choose(style, name);
    await page.locator(`html[data-zx-style="${name}"]`).waitFor({ state: "attached" });
    assert.ok(await page.locator("html").evaluate((html) => getComputedStyle(html).getPropertyValue("--zx-surface").trim()));
    const radius = await page.locator(".workspace").evaluate((workspace) => parseFloat(getComputedStyle(workspace).borderTopLeftRadius));
    assert.ok(radius <= 32, `${name} panel must use a container radius, not the button radius`);
    await assertSelectedDurationContrast();
  }
  await mode.press("Space");
  await listbox.waitFor();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await listbox.waitFor({ state: "hidden" });
  await page.locator('html[data-zx-color-mode="dark"]').waitFor({ state: "attached" });
  for (const name of styles) {
    await choose(style, name);
    await page.locator(`html[data-zx-style="${name}"]`).waitFor({ state: "attached" });
    await assertSelectedDurationContrast();
  }
  for (const { name, primary } of Object.values(themePresets)) {
    await choose(palette, name);
    await page.waitForFunction((primary) =>
      document.documentElement.style.getPropertyValue("--zx-accent").toLowerCase() === primary, primary.toLowerCase());
    await assertSelectedDurationContrast();
  }
  await choose(palette, "紫霄 · 优化深色");
  await page.waitForFunction((primary) =>
    document.documentElement.style.getPropertyValue("--zx-accent").toLowerCase() === primary, zixiaoDarkColors.primary);
  await assertSelectedDurationContrast();
  await palette.press("Space");
  await listbox.waitFor();
  const popup = page.locator(".zx-options-popover").filter({ has: listbox });
  assert.equal(await popup.getAttribute("data-zx-style"), "brutalist");
  assert.equal(await popup.getAttribute("data-zx-color-mode"), "dark");
  assert.equal(await popup.evaluate((element) => getComputedStyle(element).getPropertyValue("--zx-accent")), zixiaoDarkColors.primary);
  await page.keyboard.press("Escape");
  await palette.and(page.locator(":focus")).waitFor();
  await page.reload();
  assert.equal(await style.innerText(), "brutalist");
  assert.equal(await palette.innerText(), "紫霄 · 优化深色");
  await page.getByRole("button", { name: "Rerun failed" }).click();
  await waitFor(run, (out) => (out.match(/Watch ready/g) ?? []).length === 2);
  await writeFile(path.join(dir, "leaf.ts"), 'throw new TypeError("Error");');
  await waitFor(run, (out) => (out.match(/Watch ready/g) ?? []).length === 3);
  await page.getByText("0 Failed", { exact: true }).waitFor();
  assert.equal(await page.locator(".failure > pre").textContent(), "TypeError: Error");
  const failedFile = page.locator(".results").getByText("1 file failed", { exact: true });
  await failedFile.waitFor();
  await writeFile(path.join(dir, "leaf.ts"), "export const value = 2;");
  await waitFor(run, (out) => (out.match(/Watch ready/g) ?? []).length === 4);
  await page.getByRole("button", { name: "Rerun failed", disabled: true }).waitFor();
  await failedFile.waitFor({ state: "hidden" });
  await page.getByRole("searchbox").fill("independent");
  await page.getByRole("heading", { name: "two.case.ts" }).waitFor();
  await page.getByRole("button", { name: "Rerun file" }).click();
  await waitFor(run, (out) => (out.match(/Watch ready/g) ?? []).length === 5);
  assert.equal((run.output().match(/independent/g) ?? []).length, 2);

  await writeFile(path.join(dir, "two.case.ts"), (await readFile(path.join(dir, "two.case.ts"), "utf8")).replace('"old"', '"updated"'));
  await waitFor(run, (out) => (out.match(/Watch ready/g) ?? []).length === 6);
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Update snapshots" }).click();
  await waitFor(run, (out) => (out.match(/Watch ready/g) ?? []).length === 7);
  assert.match(await readFile(path.join(dir, "__snapshots__", "two.case.ts.snap"), "utf8"), /updated/);
  assert.deepEqual(pageErrors, []);
  run.child.kill("SIGTERM");
  assert.equal((await finish(run)).code, 0, run.output());
});
