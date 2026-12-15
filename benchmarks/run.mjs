import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, cpus } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { median, printReport, summarize, verifyReport } from "./report.mjs";
import { filename, scenarios, writeFixture } from "./scenarios.mjs";
import { startWatch } from "./watch.mjs";

const { values: options } = parseArgs({
  options: {
    samples: { type: "string", default: "6" },
    workers: { type: "string", default: "2" },
    scenario: { type: "string" },
    "ci-runs": { type: "string", default: "1000" },
    reruns: { type: "string", default: "6000" },
    output: { type: "string", default: "test-results/runner-benchmarks.json" },
  },
});
for (const key of ["samples", "workers", "ci-runs", "reruns"]) {
  const min = key === "samples" || key === "workers" ? 1 : 0;
  const value = Number(options[key]);
  if (!Number.isSafeInteger(value) || value < min || !options[key].trim()) {
    throw new Error(`--${key} must be an integer >= ${min}`);
  }
  options[key] = value;
}
if (options.scenario !== undefined && !Object.hasOwn(scenarios, options.scenario)) {
  throw new Error(`--scenario must be one of: ${Object.keys(scenarios).join(", ")}`);
}

const base = import.meta.dirname;
const modules = join(base, "node_modules");
const jestConfig = {
  reporters: [],
  cacheDirectory: "<rootDir>/node_modules/.cache/jest",
  transform: { "^.+\\.ts$": ["@swc/jest", { jsc: { parser: { syntax: "typescript" }, target: "es2022" } }] },
};
const runners = ["lightning", "vitest", "jest"];
const env = { ...process.env, CI: "true", FORCE_COLOR: "0", NODE_DISABLE_COMPILE_CACHE: "1" };
const { devDependencies } = JSON.parse(readFileSync(join(base, "package.json")));
const versions = {};
for (const name of ["lightning", ...Object.keys(devDependencies)]) {
  const file = join(name === "lightning" ? dirname(base) : join(modules, name), "package.json");
  if (!existsSync(file)) throw new Error("Run pnpm --dir benchmarks install --frozen-lockfile first");
  versions[name] = JSON.parse(readFileSync(file)).version;
}

function command(runner, scenario, output) {
  const mode = scenario.watch ? "watch" : "run";
  const args = {
    lightning: [join(base, "../bin/lightning.mjs"), mode, "--globals", "--reporter=json", `--output-file=${output}`],
    vitest: [join(modules, "vitest/vitest.mjs"), mode, "--globals", "--reporter=json", `--outputFile=${output}`,
      "--fsModuleCachePath=node_modules/.vitest-cache"],
    jest: [join(modules, "jest/bin/jest.js"), scenario.watch ? "--watchAll" : "--ci",
      "--no-watchman", "--json", `--outputFile=${output}`, "--config", JSON.stringify(jestConfig)],
  }[runner];
  args.push(`--maxWorkers=${options.workers}`);
  if (scenario.focused) {
    if (runner === "jest") args.push("--runTestsByPath");
    args.push(filename(0));
  }
  return args;
}

function runOnce(runner, args, cwd, output) {
  const start = performance.now();
  const child = spawnSync(process.execPath, args, { cwd, env, encoding: "utf8", timeout: 120_000 });
  const ms = performance.now() - start;
  if (child.error) throw child.error;
  if (child.status !== 0 || !existsSync(output)) {
    const report = existsSync(output) ? readFileSync(output, "utf8") : "No report produced";
    throw new Error(`${runner} failed (${child.signal ?? child.status}): ${child.stderr}\n${child.stdout}\n${report.slice(0, 4000)}`);
  }
  return { ms, report: JSON.parse(readFileSync(output, "utf8")) };
}

async function runScenario(name, scenario) {
  const temp = mkdtempSync(join(base, ".run-"));
  const times = Object.fromEntries(runners.map((runner) => [runner, []]));
  const phases = [];
  const watchers = {};
  try {
    for (let round = 0; round <= options.samples; round++) {
      // Rotate who goes first. Round zero primes OS caches but is never scored.
      for (let i = 0; i < runners.length; i++) {
        const runner = runners[(round + i) % runners.length];
        const dir = join(temp, scenario.focused ? runner : `${runner}-${round}`);
        // Write outside the watched directory so reports can't trigger a rerun.
        const output = join(temp, `${runner}.json`);
        rmSync(output, { force: true });
        const args = command(runner, scenario, output);
        mkdirSync(dir, { recursive: true });
        const start = performance.now();
        writeFixture(dir, scenario, round);
        let result;
        if (scenario.watch) {
          watchers[runner] ??= startWatch(runner, args, dir, env);
          const report = await watchers[runner].nextReport(output);
          result = { report, ms: performance.now() - start };
        } else {
          result = runOnce(runner, args, dir, output);
        }
        verifyReport(runner, result.report, scenario, round);
        if (round === 0) continue;
        times[runner].push(result.ms);
        if (runner === "lightning") phases.push(result.report.summary.durationBreakdown);
      }
    }
  } finally {
    await Promise.all(Object.values(watchers).map((watcher) => watcher.stop()));
    rmSync(temp, { recursive: true, force: true });
  }
  const runs = scenario.focused ? options.reruns : options["ci-runs"];
  const lightningPhaseMedians = Object.fromEntries(
    Object.keys(phases[0]).map((phase) => [phase, median(phases.map((sample) => sample[phase]))]),
  );
  const result = summarize(times, runs);
  console.error(`${name}: ${options.samples} samples per runner verified`);
  return { scenario, ...result, lightningPhaseMedians };
}

const environment = {
  measuredAt: new Date().toISOString(),
  node: process.version, platform: process.platform, arch: process.arch,
  cpu: cpus()[0]?.model, parallelism: availableParallelism(), versions,
};
const results = {};
for (const [name, scenario] of Object.entries(scenarios)) {
  if (options.scenario === undefined || options.scenario === name) results[name] = await runScenario(name, scenario);
}
const report = { environment, options, results };
const output = resolve(options.output);
mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
console.error(`Raw samples: ${options.output}`);
printReport(report);
