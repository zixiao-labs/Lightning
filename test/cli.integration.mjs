/** Built-package/CLI contract tests: pnpm build && node --test test/cli.integration.mjs */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const root = fileURLToPath(new URL("../", import.meta.url));
const exec = promisify(execFile);
async function fixture(t, files) {
  const dir = await mkdtemp(path.join(root, "test/.cli-integration-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, "node_modules/@lightning-js"), { recursive: true });
  await symlink(root, path.join(dir, "node_modules/@lightning-js/lightning"), "dir");
  await writeFile(path.join(dir, "package.json"), '{"type":"module"}');
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return dir;
}
async function cli(dir, flags = [], command = "run") {
  try {
    const result = await exec(process.execPath, [path.join(root, "bin/lightning.mjs"), ...(command ? [command] : []), "--root", dir, ...flags], {
      timeout: 25000, maxBuffer: 4 * 1024 * 1024,
    });
    return { code: 0, ...result };
  } catch (error) {
    if (!Number.isInteger(error.code)) throw error;
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}
const config = (options) => `export default ${JSON.stringify(options)};`;
const simple = 'import {test,expect} from "vitest"; test("works",()=>expect(2).toBe(2));';
const broken = 'import {test} from "vitest"; test("broken",()=>{throw new Error("broken")});';

test("a plain threaded run loads the server only in workers and skips unused tools", async (t) => {
  // Check the built CLI and its worker, not a timing threshold or a source import list.
  const dir = await fixture(t, {
    "preload.mjs": `
      import { register } from "node:module";
      import { isMainThread } from "node:worker_threads";
      register("./guard.mjs", import.meta.url, { data: isMainThread });`,
    "guard.mjs": `
      let coordinator;
      export function initialize(main) { coordinator = main; }
      export function resolve(id, context, next) {
        if (id === "@opentelemetry/api" || id === "typescript" || id.startsWith("istanbul-") || id === "v8-to-istanbul" ||
            id === "tinybench" || (!coordinator && id === "tinyglobby") ||
            (coordinator && (id === "@nasti-toolchain/nasti" || id === "import-meta-resolve" || id.startsWith("rolldown")))) {
          throw new Error("Unexpected import in " + (coordinator ? "coordinator" : "worker") + ": " + id);
        }
        return next(id, context);
      }`,
    "sample.test.ts": simple,
  });
  const { stdout } = await exec(process.execPath, [
    "--import", pathToFileURL(path.join(dir, "preload.mjs")).href,
    path.join(root, "bin/lightning.mjs"), "run", "--root", dir, "--reporter=json",
  ]);
  assert.equal(JSON.parse(stdout).summary.passedTests, 1);
});

test("profiling reports measured imports per project without polluting JSON or including test-time imports", async t => {
  const dir = await fixture(t, {
    "lightning.config.mjs": config({ test: {
      projects: [{ test: { name: "unit", dir: "unit" } }],
      experimental: { importDurations: { print: true, limit: 3 } },
    } }),
    "ignored.test.ts": broken,
    "unit/helper.ts": "await new Promise(r => setTimeout(r, 20)); export const value = 1;",
    "unit/index.ts": 'export { value } from "./helper";',
    "unit/dynamic.ts": "export const value = 2;",
    "unit/example.test.ts": `
      import { test, expect } from "vitest";
      import { value } from "./index";
      test("loaded", async () => {
        expect(value).toBe(1);
        expect((await import("./dynamic")).value).toBe(2);
      });`,
  });
  const result = await cli(dir, ["--profile", "--reporter=json"]);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  const { summary, files } = JSON.parse(result.stdout);
  assert.equal(summary.totalFiles, 1);
  assert.ok(summary.durationBreakdown.workerMs > 0);
  assert.equal(summary.durationBreakdown.workerMs, files[0].durationBreakdown.workerMs);
  const timings = Object.fromEntries(files[0].importDurations.map(row => [path.basename(row.id), row]));
  assert.deepEqual(Object.keys(timings).sort(), ["example.test.ts", "helper.ts", "index.ts"]);
  assert.ok(timings["helper.ts"].selfMs >= 10);
  assert.ok(timings["index.ts"].totalMs >= timings["helper.ts"].selfMs);
  assert.ok(timings["example.test.ts"].transformMs > 0);
  const text = await cli(dir, ["--diagnostics", "--experimental.importDurations.print", "example"]);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /\[unit\]\s+Phase share.*%/);
  assert.match(text.stdout, /Import Duration Breakdown \(Top 3\)[\s\S]*Self\s+Total\s+Transform[\s\S]*helper.ts/);
  const disabled = await cli(dir, ["--no-profile", "--reporter=json"]);
  assert.equal(JSON.parse(disabled.stdout).files[0].importDurations, undefined);
});

test("isolate: false shares the runner without leaking import timings across files", async t => {
  const dir = await fixture(t, {
    "lightning.config.mjs": config({ test: { isolate: false, experimental: { importDurations: true } } }),
    "shared.ts": "export const value = 1;",
    "a.test.ts": `import "./shared"; ${simple}`,
    "b.test.ts": `import "./shared"; ${simple}`,
  });
  const result = await cli(dir, ["--reporter=json"]);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  const { files, summary } = JSON.parse(result.stdout);
  assert.equal(summary.passedTests, 2);
  assert.equal(summary.durationBreakdown.workerMs, undefined);
  assert.deepEqual(files[0].importDurations.map(row => path.basename(row.id)).sort(), ["a.test.ts", "shared.ts"]);
  assert.deepEqual(files[1].importDurations.map(row => path.basename(row.id)), ["b.test.ts"]);
  const isolated = await cli(dir, ["--isolate", "--reporter=json"]);
  assert.ok(JSON.parse(isolated.stdout).summary.durationBreakdown.workerMs > 0);
});

test("invalid profiling options fail explicitly and V8 coverage can be timed without probes", async t => {
  const dir = await fixture(t, {
    "a.test.ts": simple,
    "lightning.config.mjs": config({ test: { coverage: { reporter: ["json"] } } }),
  });
  const failed = await cli(dir, ["--profile", "--coverage"]);
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /profiling separately from V8 coverage/);
  const result = await exec(process.execPath, [
    path.join(root, "bin/lightning.mjs"), "run", "--root", dir, "--diagnostics", "--coverage", "--reporter=json",
  ], { env: { ...process.env, DEBUG: "lightning:coverage" }, timeout: 15000 });
  assert.equal(JSON.parse(result.stdout).summary.passedTests, 1);
  assert.match(result.stderr, /lightning:coverage v8 report \(1 files\): [\d.]+ms/);
  for (const [options, pattern] of [
    [{ experimental: { importDurations: { limit: -1 } } }, /importDurations.limit/],
    [{ experimental: { openTelemetry: { enabled: "false" } } }, /openTelemetry.enabled/],
    [{ execArgv: "--cpu-prof" }, /execArgv/],
    [{ fileParallelism: "false" }, /fileParallelism/],
  ]) {
    await writeFile(path.join(dir, "lightning.config.mjs"), config({ test: options }));
    assert.match((await cli(dir)).stderr, pattern);
  }
});

for (const pool of ["threads", "forks"]) {
  test(`${pool}: serial workers stay isolated and write real CPU and heap profiles`, async t => {
    const spec = `
      import { test, expect } from "vitest";
      import { writeFileSync, unlinkSync } from "node:fs";
      test("serial", async () => {
        expect(globalThis.previousFile).toBeUndefined();
        globalThis.previousFile = true;
        const lock = new URL("./running", import.meta.url);
        writeFileSync(lock, "", { flag: "wx" });
        await new Promise(r => setTimeout(r, 40));
        unlinkSync(lock);
      });`;
    const dir = await fixture(t, {
      "ignored.test.ts": broken, "specs/a.test.ts": spec, "specs/b.test.ts": spec,
    });
    await writeFile(path.join(dir, "lightning.config.mjs"), config({ test: {
      pool, maxWorkers: 2, fileParallelism: pool === "threads",
      execArgv: ["--cpu-prof", `--cpu-prof-dir=${dir}`, "--heap-prof", `--heap-prof-dir=${dir}`],
    } }));
    const result = await cli(dir, ["--dir", "specs", ...(pool === "threads" ? ["--no-file-parallelism"] : [])]);
    assert.equal(result.code, 0, result.stderr || result.stdout);
    for (const suffix of [".cpuprofile", ".heapprofile"]) {
      const profiles = (await readdir(dir)).filter(name => name.endsWith(suffix));
      assert.equal(profiles.length, 2);
      for (const name of profiles) assert.ok(JSON.parse(await readFile(path.join(dir, name), "utf8")));
    }
  });
}

const telemetrySdk = `
  import { appendFile } from "node:fs/promises";
  import { NodeTracerProvider, SimpleSpanProcessor, InMemorySpanExporter } from "@opentelemetry/sdk-trace-node";
  const exporter = new InMemorySpanExporter();
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  provider.register();
  export default { async shutdown() {
    const spans = exporter.getFinishedSpans().map(s => ({
      name: s.name, id: s.spanContext().spanId, trace: s.spanContext().traceId,
      parent: s.parentSpanContext?.spanId, state: s.spanContext().traceState?.serialize(),
      attributes: s.attributes, status: s.status, events: s.events.map(e => e.name),
    }));
    await provider.shutdown();
    await new Promise(r => setTimeout(r, 15));
    await appendFile(new URL("./spans.jsonl", import.meta.url), JSON.stringify(spans) + "\\n");
  } };`;
const telemetryConfig = config({ test: { experimental: { openTelemetry: { enabled: true, sdkPath: "./otel.mjs" } } } });
const readSpans = async dir => (await readFile(path.join(dir, "spans.jsonl"), "utf8")).trim().split("\n").map(line => JSON.parse(line));

for (const pool of ["threads", "forks", "inline"]) {
  test(`${pool}: OpenTelemetry propagates CI context through retries and concurrent tests and drains every SDK`, async t => {
    const dir = await fixture(t, {
      "lightning.config.mjs": telemetryConfig,
      "otel.mjs": telemetrySdk,
      "sample.test.ts": `
        import { test } from "vitest";
        import { trace } from "@opentelemetry/api";
        const tracer = trace.getTracer("example");
        for (const name of ["one", "two"]) test.concurrent(name, async () => {
          await new Promise(r => setTimeout(r, 5));
          tracer.startSpan(name).end();
        });
        let count = 0;
        test("retry", { retry: 1 }, () => { if (!count++) throw new Error("first failure"); });`,
    });
    const traceId = "0123456789abcdef0123456789abcdef";
    const parent = "1122334455667788";
    await exec(process.execPath, [path.join(root, "bin/lightning.mjs"), "run", "--root", dir, "--pool", pool], {
      env: { ...process.env, TRACEPARENT: `00-${traceId}-${parent}-01`, TRACESTATE: "ci=active" },
      timeout: 15000,
    });
    const batches = await readSpans(dir);
    assert.equal(batches.length, pool === "inline" ? 1 : 2);
    const spans = batches.flat();
    const find = name => spans.find(span => span.name === name);
    assert.ok(spans.every(s => s.trace === traceId && s.state === "ci=active"));
    assert.equal(find("lightning.run").parent, parent);
    assert.equal(find("lightning.run").attributes["test.result"], "pass");
    assert.equal(find("lightning.file").parent, (find("lightning.worker") ?? find("lightning.run")).id);
    assert.equal(find("lightning.import").parent, find("lightning.file").id);
    for (const name of ["one", "two"]) {
      const attempt = spans.find(s => s.id === find(name).parent);
      assert.equal(attempt.attributes["test.name"], name);
      assert.equal(attempt.parent, find("lightning.tests").id);
    }
    const retries = spans.filter(s => s.attributes["test.name"] === "retry");
    assert.deepEqual(retries.map(s => s.attributes["test.retry"]), [0, 1]);
    assert.deepEqual(retries.map(s => s.attributes["test.result"]), ["fail", "pass"]);
    assert.equal(retries[0].status.code, 2);
    assert.ok(retries[0].events.includes("exception"));
  });
}

test("OpenTelemetry reports import failures and validates opt-in SDK configuration", async t => {
  const dir = await fixture(t, {
    "bad.test.ts": 'throw new Error("broken import");',
    "otel.mjs": telemetrySdk,
  });
  const missing = await cli(dir, ["--open-telemetry"]);
  assert.match(missing.stderr, /openTelemetry.sdkPath/);
  await writeFile(path.join(dir, "lightning.config.mjs"), telemetryConfig);
  const failed = await cli(dir);
  assert.equal(failed.code, 1);
  const spans = (await readSpans(dir)).flat();
  for (const name of ["lightning.import", "lightning.file", "lightning.run"]) {
    assert.equal(spans.find(s => s.name === name).status.code, 2);
  }
  await writeFile(path.join(dir, "otel.mjs"), "export default {};");
  assert.match((await cli(dir)).stderr, /shutdown/);
  assert.match((await cli(dir, ["--no-open-telemetry"])).stdout, /broken import/);
});

test("watch keeps one SDK for multiple traced runs and shuts down on SIGTERM", { timeout: 20000 }, async t => {
  const dir = await fixture(t, {
    "lightning.config.mjs": telemetryConfig, "otel.mjs": telemetrySdk, "sample.test.ts": simple,
  });
  const watcher = startWatch(t, dir, ["--profile"]);
  await watcher.waitFor(out => out.includes("Watch ready"));
  await writeFile(path.join(dir, "sample.test.ts"), simple.replace("works", "updated"));
  await watcher.waitFor(out => out.includes("updated") && (out.match(/Watch ready/g) ?? []).length >= 2);
  watcher.child.kill("SIGTERM");
  assert.equal((await watcher.exited)[0], 0, watcher.output());
  const batches = await readSpans(dir);
  assert.equal(batches.length, 1);
  const runs = batches[0].filter(s => s.name === "lightning.run");
  assert.ok(runs.length >= 2);
  assert.ok(runs.every(s => s.attributes["test.watch"]));
  assert.ok(batches[0].some(s => s.attributes["test.name"] === "updated"));
});

test("isolated workers evaluate the same TS config bundle, refreshed on the next run", async (t) => {
  const spec = `
    test("version " + globalThis.configVersion, () => {
      expect(globalThis.alreadyRan).toBeUndefined();
      globalThis.alreadyRan = true;
    });`;
  const dir = await fixture(t, {
    "version.ts": "export const version: number = 1;",
    "lightning.config.ts": `
      import { writeFileSync } from "node:fs";
      import { version } from "./version";
      export default {
        plugins: [{ name: "version", configResolved() { globalThis.configVersion = version; } }],
        test: {
          globals: true, maxWorkers: 1,
          reporters: [{ onStart() {
            // Change a bundled helper after discovery, before either worker starts.
            writeFileSync(new URL("./version.ts", import.meta.url), "export const version: number = " + (version + 1));
          } }],
        },
      };`,
    "a.test.ts": spec,
    "b.test.ts": spec,
  });
  const { lightning } = await import("@lightning-js/lightning");
  for (const [pool, version] of [["threads", 1], ["forks", 2]]) {
    const { files, summary } = await lightning({ root: dir, pool });
    assert.equal(summary.passedTests, 2, JSON.stringify(files));
    assert.deepEqual(files.map((file) => file.results[0].fullName), [`version ${version}`, `version ${version}`]);
  }
});

// Test the real Nasti HTTP contract without requiring browser binaries:
// fetch the requested spec and report its load status using the page protocol.
const playwrightFixture = {
  "node_modules/playwright/package.json": '{"type":"module","exports":"./index.mjs"}',
  "node_modules/playwright/index.mjs": `
    const close = async () => {};
    export const chromium = { async launch() { return {
      close,
      async newContext() { return {
        close,
        async newPage() { return {
          close, on() {}, async exposeBinding() {},
          async goto(address) {
            const tester = new URL(address);
            const page = await fetch(tester);
            if (!page.ok) throw new Error("Tester HTTP " + page.status);
            await page.text();
            const run = await fetch(new URL("config" + tester.search, tester)).then(response => response.json());
            const spec = await fetch(new URL(run.testUrl, tester));
            await spec.text();
            const result = await fetch(new URL("result", tester), {
              method: "POST",
              body: JSON.stringify({ token: tester.searchParams.get("token"), durationMs: 0,
                ...(spec.ok ? { results: [{ fullName: "fixture loaded", state: "pass", durationMs: 0 }] }
                  : { error: { message: "Spec HTTP " + spec.status } }) }),
            });
            if (!result.ok) throw new Error("Result HTTP " + result.status);
          },
        }; },
      }; },
    }; } };
    export const firefox = { async launch() { throw new Error("fixture Firefox binary missing"); } };
  `,
};

test("last-failed is scoped to known failures, preserves another file's history, and clears a fixed spec", { timeout: 60000 }, async (t) => {
  const dir = await fixture(t, { "a.test.ts": broken, "b.test.ts": broken, "unrelated.test.ts": simple });
  const report = async (...flags) => {
    const result = await cli(dir, ["--reporter", "json", ...flags]);
    assert.equal(result.stderr, "");
    return JSON.parse(result.stdout).files.map(({ filepath }) => path.basename(filepath));
  };
  assert.deepEqual(await report("--last-failed"), []);
  assert.deepEqual(await report(), ["a.test.ts", "b.test.ts", "unrelated.test.ts"]);
  assert.deepEqual(await report("--last-failed"), ["a.test.ts", "b.test.ts"]);
  await writeFile(path.join(dir, "a.test.ts"), simple);
  assert.deepEqual(await report("--last-failed", "a.test.ts"), ["a.test.ts"]);
  assert.deepEqual(await report("--last-failed"), ["b.test.ts"]);
});

test("last-failed keeps shard membership, ignores focus on another shard, and overrides inherited UI", async (t) => {
  const dir = await fixture(t, { "a.test.ts": simple, "b.test.ts": simple, "c.test.ts": broken });
  const flags = ["--reporter", "json", "--pool", "inline"];
  assert.equal((await cli(dir, flags)).code, 1);
  await writeFile(path.join(dir, "b.test.ts"), 'import {test} from "vitest"; test.only("focus",()=>{});');
  await writeFile(path.join(dir, "lightning.config.mjs"), config({ test: { ui: true } }));
  const first = await cli(dir, [...flags, "--last-failed", "--shard", "2/2"], "");
  assert.deepEqual(JSON.parse(first.stdout).files, []);
  const second = await cli(dir, [...flags, "--last-failed", "--shard", "1/2"]);
  assert.equal(second.code, 1);
  assert.equal(JSON.parse(second.stdout).files[0].results[0].state, "fail");
  assert.match((await cli(dir, ["--last-failed"], "watch")).stderr, /run-only/);
  assert.match((await cli(dir, ["--last-failed", "--ui"])).stderr, /run-only/);
});

test("--last-failed ignores focus in a passing file excluded from the rerun", async (t) => {
  const dir = await fixture(t, { "a.test.ts": simple, "b.test.ts": broken });
  const flags = ["--reporter", "json", "--pool", "inline"];
  assert.equal((await cli(dir, flags)).code, 1);
  await writeFile(path.join(dir, "a.test.ts"), simple.replace("test(", "test.only("));
  const rerun = await cli(dir, [...flags, "--last-failed"]);
  assert.equal(rerun.code, 1, rerun.stdout + rerun.stderr);
  assert.deepEqual(JSON.parse(rerun.stdout).files.map(({ filepath, results }) => [
    path.basename(filepath), results[0].state,
  ]), [["b.test.ts", "fail"]]);
});

test("runtime-only focus does not clear a previous failure", async (t) => {
  const dir = await fixture(t, { "a.test.ts": broken });
  const flags = ["--reporter", "json"];
  assert.equal((await cli(dir, flags)).code, 1);
  await writeFile(path.join(dir, "a.test.ts"), `
    import {test} from "vitest";
    const focus = test["on" + "ly"];
    focus("focus",()=>{});
    test("broken",()=>{throw new Error("still broken")});
  `);
  const focused = await cli(dir, flags);
  assert.equal(focused.code, 0, focused.stdout + focused.stderr);
  assert.equal(JSON.parse(focused.stdout).files[0].partial, true);
  await writeFile(path.join(dir, "a.test.ts"), broken);
  const rerun = await cli(dir, [...flags, "--last-failed"]);
  assert.equal(rerun.code, 1);
  assert.equal(JSON.parse(rerun.stdout).files.length, 1);
});

test("ordinary runs report results despite failure history read or write errors", async (t) => {
  const flags = ["--reporter", "json", "--pool", "inline"];
  const dir = await fixture(t, { "a.test.ts": broken, "test-results/.last-failed-v1.json": "invalid" });
  const ordinary = await cli(dir, flags);
  assert.match(ordinary.stderr, /Could not read failure history/);
  assert.equal(JSON.parse(ordinary.stdout).summary.failedTests, 1);
  const requested = await cli(dir, [...flags, "--last-failed"]);
  assert.equal(requested.code, 1);
  assert.match(requested.stderr, /Could not read failure history/);
  assert.equal(requested.stdout, "");

  await rm(path.join(dir, "test-results"), { recursive: true });
  await writeFile(path.join(dir, "a.test.ts"), `
    import {writeFileSync} from "node:fs";
    import {test} from "vitest";
    test("block the history directory after loading",()=> {
      writeFileSync(${JSON.stringify(path.join(dir, "test-results"))}, "not a directory");
      throw new Error("still report the failure");
    });
  `);
  const blocked = await cli(dir, flags);
  assert.match(blocked.stderr, /Could not save failure history/);
  assert.equal(JSON.parse(blocked.stdout).summary.failedTests, 1);
});

test("concurrent runs preserve failure history outside their own file filters", async (t) => {
  const dir = await fixture(t, {
    "lightning.config.mjs": `import { existsSync, writeFileSync } from "node:fs";
      import { setTimeout } from "node:timers/promises";
      export default { test: { pool: "inline", reporters: [{ async onStart() {
        const marker = process.argv.at(-1);
        writeFileSync(new URL(marker + ".ready", import.meta.url), "");
        for (let i = 0; i < 200; i++) {
          if (["a", "b"].every(id => existsSync(new URL(id + ".test.ts.ready", import.meta.url)))) return;
          await setTimeout(20);
        }
        throw new Error("second run did not start");
      } }] } };`,
    "a.test.ts": broken, "b.test.ts": broken,
  });
  const results = await Promise.all(["a", "b"].map((id) => cli(dir, [`${id}.test.ts`])));
  assert.ok(results.every(({ code, stderr }) => code === 1 && !stderr), JSON.stringify(results));
  const rerun = await cli(dir, ["--last-failed", "--reporter", "json"]);
  assert.equal(JSON.parse(rerun.stdout).summary.failedTests, 2);
});

test("failure history leaves a live lock alone and recovers it after the owner exits", { timeout: 15000 }, async (t) => {
  const dir = await fixture(t, { "a.test.ts": broken, "b.test.ts": broken });
  const lock = path.join(dir, "test-results/.last-failed-v1.json.lock");
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const exited = once(holder, "exit");
  t.after(async () => { holder.kill(); await exited; });
  await mkdir(lock, { recursive: true });
  const owner = `${holder.pid}-${randomUUID()}`;
  await writeFile(path.join(lock, owner), "");
  const flags = ["--reporter", "json", "--pool", "inline"];
  const blocked = await cli(dir, flags);
  assert.match(blocked.stderr, /Timed out waiting for .*\.lock/);
  assert.equal(JSON.parse(blocked.stdout).summary.failedTests, 2);
  assert.deepEqual(await readdir(lock), [owner]);

  holder.kill("SIGKILL");
  await exited;
  const recovered = await Promise.all(["a", "b"].map((id) => cli(dir, [...flags, `${id}.test.ts`])));
  assert.ok(recovered.every(({ code, stderr }) => code === 1 && !stderr), JSON.stringify(recovered));
  await assert.rejects(readdir(lock), { code: "ENOENT" });
  const rerun = await cli(dir, [...flags, "--last-failed"]);
  assert.equal(rerun.stderr, "");
  assert.equal(JSON.parse(rerun.stdout).summary.failedTests, 2);
});

test("browser selection validates only the selected project (without launching a browser)", async (t) => {
  const browser = (engine) => ({ enabled: true, instances: [{ browser: engine }] });
  const dir = await fixture(t, {
    "lightning.config.mjs": config({ test: { browser: browser("webkit"), projects: [
      { test: { name: "firefox", browser: browser("firefox") } },
      { test: { name: "chromium", browser: browser("chromium") } },
    ] } }),
  });
  const result = await cli(dir, ["--browser-name", "chromium", "--project", "chromium", "--reporter", "json"]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).files, []);
  const mismatch = await cli(dir, ["--browser-name", "chromium", "--project", "firefox"]);
  assert.equal(mismatch.code, 1);
  assert.match(mismatch.stderr, /No configured browser instances match/);
});

test("--browser-name does not require a matching instance in a selected Node project", async (t) => {
  const dir = await fixture(t, {
    "lightning.config.mjs": config({ test: { projects: [
      { test: { name: "node", browser: { enabled: false, instances: [{ browser: "chromium" }] } } },
      { test: { name: "firefox", include: ["browser.spec.ts"],
        browser: { enabled: true, instances: [{ browser: "firefox" }] } } },
    ] } }),
    "runtime.test.ts": simple,
  });
  const result = await cli(dir, ["--browser-name", "firefox", "--reporter", "json"]);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).files.map(({ projectName }) => projectName), ["node"]);
});

test("empty project names fall back to distinct names in failure history", async (t) => {
  const dir = await fixture(t, {
    "lightning.config.mjs": `export default { test: { projects: [
      { name: "", test: { name: "" }, plugins: [{ name: "fail", transform(code, id) {
        if (id.endsWith("/same.test.ts")) return code.replace('"pass"', '"fail"');
      } }] },
      { test: { name: { label: "" } } },
    ] } };`,
    "same.test.ts": 'import {test,expect} from "vitest"; test("shared",()=>expect("pass").toBe(`pass`));',
  });
  const flags = ["--reporter", "json", "--pool", "inline"];
  const results = async (...extra) => {
    const result = await cli(dir, [...flags, ...extra]);
    assert.equal(result.code, 1, result.stdout + result.stderr);
    return JSON.parse(result.stdout).files.map(({ projectName, results }) => [projectName, results[0].state]);
  };
  assert.deepEqual(await results(), [["project-1", "fail"], ["project-2", "pass"]]);
  assert.deepEqual(await results("--last-failed"), [["project-1", "fail"]]);
});

test("browser history does not reuse Node runtime failures but still selects type failures", async (t) => {
  const dir = await fixture(t, {
    "runtime.test.ts": broken,
    "types.test-d.ts": "const wrong: number = 'not a number';",
  });
  const flags = ["--typecheck", "--reporter", "json"];
  const first = await cli(dir, flags);
  assert.equal(JSON.parse(first.stdout).summary.failedFiles, 2);
  const second = await cli(dir, [...flags, "--browser", "--last-failed"]);
  assert.equal(second.code, 1);
  assert.deepEqual(JSON.parse(second.stdout).files.map((file) => path.basename(file.filepath)), ["types.test-d.ts"]);
});

test("--last-failed remembers a Browser Mode load error under the discovered path and instance", async (t) => {
  const dir = await fixture(t, {
    ...playwrightFixture,
    "lightning.config.mjs": config({ test: {
      browser: { enabled: true, instances: [{ browser: "chromium", name: "desk" }] },
    } }),
    "bad.test.ts": "export const = ;",
    "good.test.ts": simple,
  });
  const flags = ["--reporter", "json"];
  const first = await cli(dir, flags);
  assert.equal(first.code, 1, first.stdout + first.stderr);
  assert.equal(JSON.parse(first.stdout).files.length, 2);
  const rerun = await cli(dir, [...flags, "--last-failed"]);
  assert.equal(rerun.code, 1, rerun.stdout + rerun.stderr);
  assert.deepEqual(JSON.parse(rerun.stdout).files.map(({ filepath, browserInstance, error }) =>
    [path.normalize(filepath), browserInstance, error?.message]), [[path.join(dir, "bad.test.ts"), "desk", "Spec HTTP 500"]]);
});

test("POSIX filename filters preserve literal backslashes in a spec path", { skip: process.platform === "win32" }, async (t) => {
  const file = "odd\\name.test.ts";
  const dir = await fixture(t, { [file]: simple, "odd/name.test.ts": broken });
  const result = await cli(dir, ["--pool", "inline", "--reporter", "json", file]);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).files.map((entry) => entry.filepath), [path.join(dir, file)]);
});

test("filtering a run does not enforce full-project coverage thresholds", async (t) => {
  const dir = await fixture(t, {
    "lightning.config.mjs": config({ test: { coverage: { enabled: true, provider: "istanbul",
      reporter: ["json"], include: ["*.js"], thresholds: { lines: 100 } } } }),
    "source.js": "export const measured = 1;",
    "covers.test.ts": 'import {test,expect} from "vitest"; import {measured} from "./source.js"; test("covers",()=>expect(measured).toBe(1));',
    "other.test.ts": simple,
  });
  const result = await cli(dir, ["--reporter", "json", "other.test.ts"]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).summary.totalFiles, 1);
  assert.ok(JSON.parse(await readFile(path.join(dir, "coverage/coverage-final.json"), "utf8")));
});

test("--last-failed writes a subset coverage report without checking project thresholds", async (t) => {
  const spec = (name, expected) => `import {test, expect} from "vitest"; import {value} from "./${name}.js";
    test("covers ${name}", () => expect(value()).toBe(${expected}));`;
  const dir = await fixture(t, {
    "lightning.config.mjs": config({ test: { coverage: {
      enabled: true, reporter: ["json"], include: ["*.js"], thresholds: { lines: 100 },
    } } }),
    "a.js": "export function value() { return 1; }",
    "b.js": "export function value() { return 1; }",
    "a.test.ts": spec("a", 2),
    "b.test.ts": spec("b", 1),
  });
  const flags = ["--reporter", "json", "--pool", "threads"];
  const first = await cli(dir, flags);
  assert.equal(first.code, 1, first.stdout + first.stderr);
  assert.equal(JSON.parse(first.stdout).summary.totalFiles, 2, first.stdout);
  await writeFile(path.join(dir, "a.test.ts"), spec("a", 1));
  const rerun = await cli(dir, [...flags, "--last-failed"]);
  assert.equal(rerun.code, 0, rerun.stdout + rerun.stderr);
  assert.deepEqual(JSON.parse(rerun.stdout).files.map(({ filepath }) => path.basename(filepath)), ["a.test.ts"]);
  const report = JSON.parse(await readFile(path.join(dir, "coverage/coverage-final.json"), "utf8"));
  assert.ok(Object.values(report[path.join(dir, "b.js")].s).every((hits) => hits === 0));
});

test("retry and repeat attempts retain their independent errors and indexes", { timeout: 15000 }, async (t) => {
  const dir = await fixture(t, { "attempts.test.ts": `
    import {test} from "vitest";
    let calls = 0;
    test("flaky in each repeat", { retry: 1, repeats: 2 }, () => {
      if (calls++ % 2 === 0) throw new Error("transient");
    });
  ` });
  const result = await cli(dir, ["--reporter", "json"]);
  assert.equal(result.code, 0, result.stderr);
  const attempts = JSON.parse(result.stdout).files[0].results.flatMap((test) =>
    test.attempts.map(({ state, retryIndex, repeatIndex, error }) => [state, retryIndex, repeatIndex, error?.message]));
  assert.deepEqual(attempts, [
    ["fail", 0, 0, "transient"], ["pass", 1, 0, undefined],
    ["fail", 0, 1, "transient"], ["pass", 1, 1, undefined],
  ]);
});

test("live Test UI requires watch mode", async (t) => {
  const dir = await fixture(t, { "runtime.test.ts": simple });
  const result = await cli(dir, ["--ui", "--no-open"]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Test UI requires watch mode/);
});

function startWatch(t, dir, flags = []) {
  const child = spawn(process.execPath, [path.join(root, "bin/lightning.mjs"), "watch", "--root", dir, "--no-open", ...flags], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  return observeWatch(t, child);
}

function observeWatch(t, child) {
  const exited = once(child, "exit");
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  return {
    child, exited, output: () => output,
    async waitFor(predicate) {
      const deadline = Date.now() + 8_000;
      while (!predicate(output) && child.exitCode === null && child.signalCode === null && Date.now() < deadline) await delay(20);
      assert.ok(predicate(output), output);
    },
  };
}

for (const phase of ["startup", "growth"]) {
  test(`macOS watch still reruns dependency edits with 128 file descriptors during ${phase}`, {
    skip: process.platform !== "darwin", timeout: 30000,
  }, async (t) => {
    const dir = await fixture(t, {
      "project/initial.test.ts": 'test("initial", () => expect(true).toBe(true));',
      "batch/value.ts": "export const value = 1;",
      "batch/change.test.ts": `import { value } from "./value";
        test("version " + value, () => expect(value).toBeGreaterThan(0));`,
    });
    const batch = path.join(dir, "batch");
    const project = path.join(dir, "project");
    const src = path.join(project, "src");
    for (let i = 0; i < 548; i++) await writeFile(path.join(batch, `${i}.txt`), "");
    if (phase === "startup") await rename(batch, src);

    // Constrain only the CLI child. Exercise automatic detection, not forced polling.
    const env = { ...process.env };
    delete env.CHOKIDAR_USEPOLLING;
    delete env.CHOKIDAR_INTERVAL;
    const run = observeWatch(t, spawn("/bin/sh", [
      "-c", 'ulimit -n 128 && exec "$@"', "sh",
      process.execPath, path.join(root, "bin/lightning.mjs"), "watch", "--root", project, "--globals",
    ], { env, stdio: ["ignore", "pipe", "pipe"] }));
    await run.waitFor(output => output.includes("Watch ready"));
    if (phase === "growth") await rename(batch, src);
    await run.waitFor(output => output.includes("version 1"));
    for (const version of [2, 3]) {
      await writeFile(path.join(src, "value.ts"), `export const value = ${version};`);
      await run.waitFor(output => output.includes(`version ${version}`));
    }
    run.child.kill("SIGTERM");
    assert.deepEqual(await run.exited, [0, null], run.output());
    assert.doesNotMatch(run.output(), /EMFILE/);
  });
}

test("watch validates the debounce interval before starting a timer", async (t) => {
  const dir = await fixture(t, { "a.test.ts": simple });
  for (const value of ["-1", "1.5", "2147483648"]) {
    const result = await cli(dir, [`--watch-debounce=${value}`], "watch");
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /watch-?debounce/i);
  }
});

test("watch reuses focus for unchanged files and drops it when a focused file disappears", {
  timeout: 15000, skip: process.platform === "win32",
}, async (t) => {
  const dir = await fixture(t, {
    "lightning.config.mjs": `
      import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      const read = fs.readFile;
      export default { test: { watchDebounce: 60000, reporters: [{
        onFinished(files) {
          console.log("STATES " + files.map(file => file.results[0]?.state).join(","));
          fs.readFile = (file, ...args) => {
            if (String(file).endsWith("a.test.ts")) console.log("READ_A");
            return read(file, ...args);
          };
          syncBuiltinESMExports();
        }
      }] } };`,
    "a.test.ts": simple,
    "b.test.ts": simple.replace("test(", "test.only("),
    "c.test.ts": simple,
  });
  const run = startWatch(t, dir, ["--watch-debounce", "20"]);
  await run.waitFor((output) => output.includes("STATES skip,pass,skip"));
  await writeFile(path.join(dir, "c.test.ts"), broken);
  await run.waitFor((output) => output.includes("STATES skip\n"));
  assert.doesNotMatch(run.output(), /READ_A/);
  await rm(path.join(dir, "b.test.ts"));
  await run.waitFor((output) => output.includes("STATES pass,fail"));
  run.child.kill("SIGTERM");
  assert.deepEqual(await run.exited, [1, null]);
});

test("watch reruns unaffected files when global focus changes", {
  timeout: 15000, skip: process.platform === "win32",
}, async (t) => {
  const focused = simple.replace("test(", "test.only(");
  const dir = await fixture(t, {
    "lightning.config.mjs": `export default { test: { reporters: [{ onFinished(files) {
      console.log("STATES " + files.map(file => file.results[0]?.state).join(","));
    } }] } };`,
    "a.test.ts": focused, "b.test.ts": broken,
  });
  const run = startWatch(t, dir);
  const completed = (output) => (output.match(/Watch ready/g) ?? []).length;
  const states = () => [...run.output().matchAll(/STATES (.+)/g)].map(([, value]) => value);
  await run.waitFor((output) => completed(output) === 1);
  assert.deepEqual(states(), ["pass,skip"]);
  await writeFile(path.join(dir, "a.test.ts"), simple);
  await run.waitFor((output) => completed(output) === 2);
  assert.deepEqual(states(), ["pass,skip", "pass,fail"]);
  await writeFile(path.join(dir, "a.test.ts"), focused);
  await run.waitFor((output) => completed(output) === 3);
  assert.deepEqual(states(), ["pass,skip", "pass,fail", "pass,skip"]);
  run.child.kill("SIGTERM");
  assert.deepEqual(await run.exited, [0, null]);
});

test("watch reports a failed browser launch without losing earlier instances or later projects", {
  timeout: 15000, skip: process.platform === "win32",
}, async (t) => {
  const dir = await fixture(t, {
    ...playwrightFixture,
    "lightning.config.mjs": config({ test: { ui: true, projects: [
      { test: { name: "browser", include: ["browser.test.ts"], browser: {
        enabled: true, instances: [{ browser: "chromium" }, { browser: "firefox" }],
      } } },
      { test: { name: "node", include: ["node.test.ts"] } },
    ] } }),
    "browser.test.ts": simple, "node.test.ts": simple,
  });
  const run = startWatch(t, dir);
  await run.waitFor((output) => output.includes("Watch ready"));
  const url = new URL(/Lightning Test UI: (\S+)/.exec(run.output())[1]);
  const response = await fetch(new URL("/api/state", url), { headers: { Authorization: `Bearer ${url.hash.slice(1)}` } });
  assert.equal(response.status, 200);
  const view = await response.json();
  assert.deepEqual(view.files.map(({ project, instance, state }) => [project, instance, state]), [
    ["browser", "chromium", "pass"], ["browser", "firefox", "fail"], ["node", undefined, "pass"],
  ]);
  assert.match(view.files[1].errors[0].message, /fixture Firefox binary missing/);
  assert.equal(view.completed, view.scheduled);
  run.child.kill("SIGTERM");
  assert.deepEqual(await run.exited, [1, null]);
});

test("watch reloads shared Node imports changed while the previous round is still running", {
  timeout: 15000, skip: process.platform === "win32",
}, async (t) => {
  const dir = await fixture(t, {
    "lightning.config.mjs": `import path from "node:path";
      export default { plugins: [{ name: "observe-change", configureServer(server) {
        server.watcher.on("change", file => {
          if (path.basename(file) === "shared.ts") console.log("SHARED_CHANGED");
        });
      } }] };`,
    "shared.ts": "export const value = 1;",
    "a.test.ts": `import { existsSync } from "node:fs"; import { setTimeout } from "node:timers/promises";
      import { test } from "vitest"; import { value } from "./shared.ts";
      const marker = new URL("./node_modules/release-round", import.meta.url);
      test("pause after importing", async () => {
        console.log("A_VALUE=" + value);
        while (!existsSync(marker)) await setTimeout(20);
      });`,
    "b.test.ts": `import { test } from "vitest"; import { value } from "./shared.ts";
      test("import after A", () => console.log("B_VALUE=" + value));`,
  });
  // Keep the release marker outside the watched project sources.
  const marker = path.join(dir, "node_modules", "release-round");
  const run = startWatch(t, dir);
  await run.waitFor((output) => output.includes("A_VALUE=1"));
  await writeFile(path.join(dir, "shared.ts"), "export const value = 2;");
  await run.waitFor((output) => output.includes("SHARED_CHANGED"));
  await writeFile(marker, "");
  await run.waitFor((output) => (output.match(/Watch ready/g) ?? []).length >= 2);
  assert.deepEqual(run.output().match(/[AB]_VALUE=\d+/g), ["A_VALUE=1", "B_VALUE=2", "A_VALUE=2", "B_VALUE=2"]);
  run.child.kill("SIGTERM");
  assert.deepEqual(await run.exited, [0, null]);
});

test("watch keeps each project's last full coverage verdict across partial reruns", {
  timeout: 25000, skip: process.platform === "win32",
}, async (t) => {
  const base = { enabled: true, provider: "istanbul", reporter: ["json"], thresholds: { lines: 100 } };
  const projects = [
    { test: { name: "A", include: ["a*.test.ts"], coverage: { ...base, include: ["a.js"], reportsDirectory: "coverage/a" } } },
    { test: { name: "B", include: ["b*.test.ts"], coverage: { ...base, include: ["b.js"], reportsDirectory: "coverage/b" } } },
  ];
  const covers = (name) => `import { test, expect } from "vitest"; import { value } from "./${name}.js";
    test("covers ${name}", () => expect(value).toBe(1));`;
  const dir = await fixture(t, {
    "lightning.config.mjs": config({ test: { ui: true, projects } }),
    "a.js": "export const value = 1;",
    "a1.test.ts": simple,
    "a2.test.ts": simple,
    "b.js": "export const value = 1;",
    "b1.test.ts": covers("b"),
    "b2.test.ts": simple,
  });
  const run = startWatch(t, dir);
  const count = (output) => (output.match(/Watch ready/g) ?? []).length;
  await run.waitFor((output) => count(output) === 1);
  const url = new URL(/Lightning Test UI: (\S+)/.exec(run.output())[1]);
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}` };
  const view = () => fetch(new URL("/api/state", url), { headers }).then((response) => response.json());
  const request = async (action) => assert.equal((await fetch(new URL(`/api/run/${action}`, url), {
    method: "POST", headers: { ...headers, Origin: url.origin },
  })).status, 202);
  const thresholdFailures = async () => (await view()).errors.map((error) => error.slice(0, 3));
  assert.deepEqual(await thresholdFailures(), ["[A]"]);
  await request(`file/${(await view()).files.find((file) => file.path === "b2.test.ts").target}`);
  await run.waitFor((output) => count(output) === 2);
  assert.deepEqual(await thresholdFailures(), ["[A]"]);
  await writeFile(path.join(dir, "a1.test.ts"), covers("a"));
  await run.waitFor((output) => count(output) === 3);
  assert.deepEqual(await thresholdFailures(), ["[A]"]);
  await request("all");
  await run.waitFor((output) => count(output) === 4);
  assert.deepEqual(await thresholdFailures(), []);
  run.child.kill("SIGTERM");
  assert.deepEqual(await run.exited, [0, null]);
});

test("watch rejects overlapping coverage report paths before running", async (t) => {
  const dir = await fixture(t, { "lightning.config.mjs": config({ test: {
    projects: ["A", "B"].map((name) => ({ test: { name } })),
    coverage: { enabled: true, reporter: ["json", "lcov"] },
  } }) });
  const result = await cli(dir, [], "watch");
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Coverage report path conflict.*'A'.*'B'.*coverage-final\.json/);
});

test("SIGTERM closes watch even if Node module evaluation never resolves", {
  timeout: 15000, skip: process.platform === "win32",
}, async (t) => {
  const dir = await fixture(t, { "hung.test.ts": `
    console.log("import started");
    await new Promise(() => {});
  ` });
  const run = startWatch(t, dir);
  await run.waitFor((output) => output.includes("import started"));
  run.child.kill("SIGTERM");
  await run.waitFor((output) => output.includes("Watch shutdown timed out"));
  assert.deepEqual(await run.exited, [1, null]);
});

test("watch's shutdown deadline still applies when one project rejects and another hangs", {
  timeout: 15000, skip: process.platform === "win32",
}, async (t) => {
  const dir = await fixture(t, {
    "lightning.config.mjs": `export default { test: { projects: [
      { test: { name: "rejects" }, plugins: [{ name: "reject-close", closeServer() {
        throw new Error("fixture close rejected");
      } }] },
      { test: { name: "hangs" }, plugins: [{ name: "hang-close", closeServer() {
        console.log("HANGING_CLOSE");
        setInterval(() => {}, 1000);
        return new Promise(() => {});
      } }] },
    ] } };`,
    "a.test.ts": simple,
  });
  const run = startWatch(t, dir);
  await run.waitFor((output) => output.includes("Watch ready"));
  run.child.kill("SIGTERM");
  await run.waitFor((output) => output.includes("Watch shutdown timed out"));
  assert.match(run.output(), /HANGING_CLOSE/);
  assert.match(run.output(), /Could not close watch project 'rejects'.*fixture close rejected/);
  assert.deepEqual(await run.exited, [1, null]);
});

test("watch reports an invalid environment as a file failure and continues the batch", {
  timeout: 15000, skip: process.platform === "win32",
}, async (t) => {
  const dir = await fixture(t, {
    "a.test.ts": "// @lightning-environment invalid\n" + simple,
    "b.test.ts": simple,
  });
  const run = startWatch(t, dir);
  await run.waitFor((output) => output.includes("Watch ready"));
  const output = run.output().replace(/\u001b\[[0-9;]*m/g, "");
  assert.match(output, /Invalid @lightning-environment/);
  assert.match(output, /✓ b\.test\.ts/);
  run.child.kill("SIGTERM");
  assert.deepEqual(await run.exited, [1, null]);
});

test("declaration tests never execute even with broad include and no exclusions", { timeout: 60000 }, async (t) => {
  const dir = await fixture(t, {
    "lightning.config.mjs": config({ test: { include: ["*.ts"], exclude: [], typecheck: { enabled: true } } }),
    "runtime.test.ts": simple,
    "never.test-d.ts": 'throw new Error("DECLARATION EXECUTED"); const n: number = 1;',
  });
  const result = await cli(dir, ["--reporter", "json"]);
  assert.equal(result.code, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.files.length, 2);
  assert.equal(report.files.find((file) => file.filepath.endsWith("never.test-d.ts")).results[0].fullName, "typecheck");
  assert.doesNotMatch(result.stdout + result.stderr, /DECLARATION EXECUTED/);
});

test("Vitest config path/glob projects inherit defaults and retain worker indexes", { timeout: 60000 }, async (t) => {
  const dir = await fixture(t, {
    "vitest.config.ts": 'import {defineConfig} from "vitest/config"; export default defineConfig({test:{maxWorkers:1,projects:["packages/*"]}});',
    "packages/a/vitest.config.ts": 'import {defineProject} from "vitest/config"; export default defineProject({test:{name:{label:"unit"},globals:true}});',
    "packages/a/a.test.ts": 'test("global API",()=>expect(1).toBe(1));',
    "packages/b/lightning.config.mjs": config({ test: { name: "integration" } }),
    "packages/b/b.test.ts": simple,
  });
  const all = await cli(dir, ["--reporter", "json"]);
  assert.equal(all.code, 0, all.stderr);
  const report = JSON.parse(all.stdout);
  assert.deepEqual(report.files.map((file) => file.projectName), ["unit", "integration"]);
  const selected = await cli(dir, ["--project", "integration", "--pool", "forks", "--reporter", "json"]);
  assert.equal(selected.code, 0, selected.stderr);
  assert.equal(JSON.parse(selected.stdout).files.length, 1);
  const missing = await cli(dir, ["--project", "missing"]);
  assert.notEqual(missing.code, 0);
  assert.match(missing.stderr, /Unknown project/);
});

test("isolated workers evaluate only their own nested project branch", async (t) => {
  const unrelated = `
    import { isMainThread } from "node:worker_threads";
    if (!isMainThread || process.send) throw new Error("unrelated config in worker");
    export default { test: { name: "unrelated" } };`;
  const dir = await fixture(t, {
    "lightning.config.ts": `export default {
      plugins: [{ name: "root", configResolved() { globalThis.fromRoot = true; } }],
      test: { globals: true, projects: ["packages/*"] }
    };`,
    "packages/a/lightning.config.ts": unrelated,
    "packages/b/lightning.config.ts": `export default { test: {
      name: "app", projects: [{ test: { name: "other" } }, { test: { projects: ["suites/*"] } }]
    } };`,
    "packages/b/suites/a/lightning.config.mjs": unrelated,
    "packages/b/suites/b/lightning.config.ts": `export default {
      plugins: [{ name: "leaf", configResolved() { globalThis.fromLeaf = true; } }],
      test: { name: "selected" }
    };`,
    "packages/b/suites/b/sample.test.ts": `test("inherits", () => {
      expect(globalThis.fromRoot).toBe(true);
      expect(globalThis.fromLeaf).toBe(true);
    });`,
  });
  for (const pool of ["threads", "forks"]) {
    const result = await cli(dir, ["--pool", pool, "--project", "app (selected)", "--reporter=json"]);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.summary.passedTests, 1);
    assert.equal(report.files[0].projectName, "app (selected)");
  }
});

test("a new glob match after discovery cannot shift an unnamed worker project", async (t) => {
  const dir = await fixture(t, {
    "lightning.config.mjs": `
      import { mkdirSync, writeFileSync } from "node:fs";
      export default { test: {
        globals: true, projects: ["packages/*"],
        reporters: [{ onStart() {
          const added = new URL("./packages/a/", import.meta.url);
          mkdirSync(added);
          writeFileSync(new URL("lightning.config.mjs", added), "export default {test:{globals:false}}");
        } }],
      } };`,
    "packages/b/sample.test.ts": `test("unchanged", () => expect(1).toBe(1));`,
  });
  const { lightning } = await import("@lightning-js/lightning");
  const { files, summary } = await lightning({ root: dir });
  assert.equal(summary.passedTests, 1, JSON.stringify(files));
  assert.equal(files[0].projectName, "project-1");
});

test("workers reject a different inline project at a discovered index", async (t) => {
  const dir = await fixture(t, {
    "lightning.config.mjs": `
      import { isMainThread } from "node:worker_threads";
      const projects = [{ name: "unit" }, { name: "integration" }];
      export default { test: { projects: isMainThread ? projects : projects.reverse() } };`,
    "sample.test.ts": simple,
  });
  const result = await cli(dir, ["--project", "unit", "--reporter=json"]);
  assert.equal(result.code, 1, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.summary.failedFiles, 1);
  assert.match(report.files[0].error.message, /Project 'unit' changed after discovery/);
});

test("project globs ignore ordinary files and still accept directories and named configs", { timeout: 60000 }, async (t) => {
  const dir = await fixture(t, {
    "lightning.config.mjs": config({ test: { projects: ["packages/*"] } }),
    "packages/README.md": "This is not a project config.",
    "packages/package.json": '{"private":true}',
    "packages/helper.mjs": 'throw new Error("ordinary project file evaluated");',
    "packages/lightning.config.mjs": config({ test: { name: "named config", include: ["direct.test.ts"] } }),
    "packages/direct.test.ts": simple,
    "packages/plain/plain.test.ts": simple,
  });
  const result = await cli(dir, ["--reporter", "json"]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).files.map((file) => file.projectName), ["named config", "project-2"]);
});

test("project globs matching only ordinary files retain the no-match error", { timeout: 60000 }, async (t) => {
  const dir = await fixture(t, {
    "lightning.config.mjs": config({ test: { projects: ["packages/*"] } }),
    "packages/README.md": "This is not a project config.",
    "packages/helper.mjs": 'throw new Error("ordinary project file evaluated");',
  });
  const result = await cli(dir, ["--reporter", "json"]);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /Project path matched no files or directories: packages\/\*/);
  assert.doesNotMatch(result.stderr, /ordinary project file evaluated/);
});

test("type testing resolves migrated Vitest imports and typed globals without execution", { timeout: 60000 }, async (t) => {
  const dir = await fixture(t, {
    "lightning.config.mjs": config({ test: { globals: true, typecheck: { enabled: true } } }),
    "api.test-d.ts": 'import {expectTypeOf,assertType} from "vitest"; expectTypeOf<number>().toEqualTypeOf<number>(); assertType<number>(1); test("typed global",()=>expect(1).toBe(1)); throw new Error("types executed");',
  });
  const result = await cli(dir, ["--reporter", "json"]);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.stdout).summary.passedTests, 1);
  assert.doesNotMatch(result.stdout + result.stderr, /types executed/);
});

test("nested project containers inherit configs and support parent-name filtering", { timeout: 60000 }, async (t) => {
  const dir = await fixture(t, {
    "lightning.config.mjs": config({ test: { projects: ["packages/app/lightning.config.mjs"] } }),
    "packages/app/lightning.config.mjs": config({ test: { name: "app", globals: true, projects: [
      { root: "unit", test: { name: "unit" } },
      { root: "integration", extends: false, test: { name: "integration" } },
    ] } }),
    "packages/app/unit/a.test.ts": 'test("inherited globals",()=>expect(1).toBe(1));',
    "packages/app/integration/b.test.ts": simple,
  });
  const result = await cli(dir, ["--project", "app", "--reporter", "json"]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).files.map((file) => file.projectName), ["app (unit)", "app (integration)"]);
});

test("focus scanning ignores comments and honors aliased options-form only", { timeout: 60000 }, async (t) => {
  const dir = await fixture(t, {
    "a.test.ts": 'import {test as spec,expect} from "vitest"; // test.only("unused",()=>{});\nconst text="test.only("; spec("selected",{only:true},()=>expect(1).toBe(1));',
    "b.test.ts": simple,
  });
  const result = await cli(dir, ["--reporter", "json"]);
  assert.equal(result.code, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.summary.passedTests, 1);
  assert.equal(report.summary.skippedTests, 1);
  await writeFile(path.join(dir, "a.test.ts"), 'import {test} from "vitest"; test("escaped",{"\\u006fnly":true},()=>{});');
  const escaped = await cli(dir, ["--reporter", "json"]);
  assert.equal(escaped.code, 0, escaped.stderr);
  assert.equal(JSON.parse(escaped.stdout).summary.skippedTests, 1);
  await writeFile(path.join(dir, "a.test.ts"), 'import {test,expect} from "vitest"; // test.only("unused",()=>{});\ntest("regular",()=>expect(1).toBe(1));');
  const ordinary = await cli(dir, ["--reporter", "json"]);
  assert.equal(JSON.parse(ordinary.stdout).summary.passedTests, 2);
});

test("ordinary test bodies cannot focus the run through nested test or benchmark APIs", { timeout: 60000 }, async (t) => {
  const dir = await fixture(t, {
    "a.test.ts": `
      import {test, expect, describeBench} from "@lightning-js/lightning";
      test("outer",()=>{
        const nested=()=>test.only("not collected",()=>{});
        const benchmark=()=>describeBench.only("not collected",()=>{});
        expect(typeof nested).toBe("function");
        expect(typeof benchmark).toBe("function");
      });
    `,
    "b.test.ts": simple,
  });
  const result = await cli(dir, ["--reporter", "json"]);
  assert.equal(result.code, 0, result.stderr);
  const summary = JSON.parse(result.stdout).summary;
  assert.equal(summary.passedTests, 2);
  assert.equal(summary.skippedTests, 0);
});

test("the dogfood suite executes its tests rather than returning an all-skipped success", { timeout: 60000 }, async () => {
  const result = await cli(root, ["--reporter", "json"]);
  assert.equal(result.code, 0, result.stderr);
  const summary = JSON.parse(result.stdout).summary;
  assert.ok(summary.passedTests >= 41, `Expected actual execution, received ${JSON.stringify(summary)}`);
  assert.equal(summary.skippedTests, 0);
});

for (const pool of ["threads", "forks", "inline"]) {
  test(`unhandled rejections fail the file in ${pool}`, { timeout: 60000 }, async (t) => {
    const dir = await fixture(t, {
      "bad.test.ts": 'import {test} from "vitest"; test("leak",()=>{Promise.reject(new Error("rejection sentinel"));});',
    });
    const result = await cli(dir, ["--pool", pool, "--reporter", "json"]);
    assert.notEqual(result.code, 0);
    assert.match(result.stdout, /rejection sentinel/);
    assert.equal(JSON.parse(result.stdout).summary.failedFiles, 1);
  });
}

for (const provider of ["v8", "istanbul"]) {
  test(`${provider} maps TS, includes unexecuted files and gates real branch coverage`, { timeout: 60000 }, async (t) => {
    const dir = await fixture(t, {
      "lightning.config.mjs": config({ test: { coverage: {
        enabled: true, provider, include: ["source.ts", "unused.ts"], reporter: ["json", "html", "lcov"],
      } } }),
      "source.ts": 'import {vi} from "vitest";\ninterface Input { value: number }\nexport const mock=vi.fn();\nexport function classify(input: Input): string {\n  if (import.meta.env.SSR && input.value > 0) return "positive";\n  return "other";\n}\n',
      "unused.ts": 'export function never(value: number) { return value + 1; }',
      "source.test.ts": 'import {test,expect} from "vitest"; import {classify} from "./source"; test("positive",()=>expect(classify({value:1})).toBe("positive"));',
    });
    const result = await cli(dir);
    assert.equal(result.code, 0, result.stdout + result.stderr);
    const report = JSON.parse(await readFile(path.join(dir, "coverage/coverage-final.json"), "utf8"));
    const source = report[path.join(dir, "source.ts")];
    assert.ok(Object.values(source.s).some((hits) => hits > 0));
    assert.ok(Object.values(source.b).flat().some((hits) => hits === 0), "unexecuted branch is not reported as covered");
    assert.ok(Object.values(report[path.join(dir, "unused.ts")].s).every((hits) => hits === 0));
    assert.match(await readFile(path.join(dir, "coverage/index.html"), "utf8"), /source.ts/);
    assert.match(await readFile(path.join(dir, "coverage/lcov.info"), "utf8"), /BRDA:/);
    await writeFile(path.join(dir, "lightning.config.mjs"), config({ test: { coverage: {
      enabled: true, provider, include: ["source.ts", "unused.ts"], reporter: ["json"], thresholds: { branches: 100 },
    } } }));
    assert.notEqual((await cli(dir)).code, 0);
  });
}

test("bench supports context fixtures and globals, and writes a baseline", { timeout: 60000 }, async (t) => {
  const dir = await fixture(t, {
    "lightning.config.mjs": config({ test: { globals: true } }),
    "sample.bench.ts": `
      bench("legacy",()=>JSON.parse("{}"),{time:1,iterations:2,warmup:false});
      test("context",async({bench,expect})=>{
        const values=await bench.compare(bench("parse",()=>JSON.parse("[]"),{time:1,iterations:2,warmup:false}));
        expect(values.get("parse").throughput.mean).toBeGreaterThan(0);
      });
    `,
  });
  const result = await cli(dir, ["--baseline", "baseline.json", "--reporter", "json"], "bench");
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const baseline = JSON.parse(await readFile(path.join(dir, "baseline.json"), "utf8"));
  assert.equal(Object.keys(baseline.benchmarks).length, 2);
});

test("Jest subset config and globals migrate, unsupported config fails explicitly", { timeout: 60000 }, async (t) => {
  const dir = await fixture(t, {
    "jest.config.mjs": config({ testMatch: ["<rootDir>/*.test.ts"], testEnvironment: "node", testTimeout: 2000 }),
    "mock.test.ts": 'test("jest alias",()=>{const mock=jest.fn(()=>1);expect(mock()).toBe(1);});',
  });
  assert.equal((await cli(dir)).code, 0);
  await writeFile(path.join(dir, "jest.config.mjs"), config({ transform: {} }));
  const invalid = await cli(dir);
  assert.notEqual(invalid.code, 0);
  assert.match(invalid.stderr, /Unsupported Jest config options: transform/);
});

test("reporter output paths and failures are observable", { timeout: 60000 }, async (t) => {
  const dir = await fixture(t, {
    "sample.test.ts": 'import {test,expect} from "vitest";test("escape < &",()=>expect(1).toBe(1));test.skip("skip",()=>{});',
    "custom.mjs": 'export default class Reporter { onFileDone(){throw new Error("reporter sentinel");} }',
  });
  assert.equal((await cli(dir, ["--reporter", "junit", "--output-file", "artifacts/results.xml"])).code, 0);
  assert.match(await readFile(path.join(dir, "artifacts/results.xml"), "utf8"), /escape &lt; &amp;/);
  const result = await cli(dir, ["--reporter", "./custom.mjs"]);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /reporter sentinel/);
});

test("invalid worker counts cannot produce a false-green empty run", { timeout: 60000 }, async (t) => {
  const dir = await fixture(t, {
    "sample.test.ts": simple,
    "lightning.config.mjs": "export default {test:{maxWorkers:NaN}};",
  });
  const result = await cli(dir);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /Invalid maxWorkers/);
});

test("CI shards are disjoint and cover the complete discovered file set", { timeout: 60000 }, async (t) => {
  const dir = await fixture(t, { "a.test.ts": simple, "b.test.ts": simple, "c.test.ts": simple });
  const seen = [];
  for (let index = 1; index <= 3; index++) {
    const result = await cli(dir, ["--shard", `${index}/3`, "--reporter", "json"]);
    assert.equal(result.code, 0, result.stderr);
    seen.push(...JSON.parse(result.stdout).files.map((file) => path.basename(file.filepath)));
  }
  assert.deepEqual(seen.sort(), ["a.test.ts", "b.test.ts", "c.test.ts"]);
});
