import assert from "node:assert/strict";
import { basename } from "node:path";
import { filename } from "./scenarios.mjs";

// A successful exit alone can also mean a filter matched nothing.
export function verifyReport(runner, report, scenario, round) {
  const lightning = runner === "lightning";
  const files = lightning ? report.files : report.testResults;
  const count = scenario.focused ? 1 : scenario.files;
  assert.equal(lightning ? report.summary.failedFiles === 0 : report.success, true, `${runner} reported failures`);
  assert.deepEqual(
    files.map((file) => basename(lightning ? file.filepath : file.name)).sort(),
    Array.from({ length: count }, (_, i) => filename(i)).sort(),
    `${runner} ran the wrong files`,
  );
  for (const file of files) {
    const tests = lightning ? file.results : file.assertionResults;
    assert.equal(tests.length, scenario.testsPerFile, `${runner} ran the wrong number of tests`);
    // The count alone cannot distinguish a fresh transform from a cached older edit.
    if (scenario.focused) {
      assert.ok(tests.some((test) => test.fullName === `price ${round + tests.length - 1}`),
        `${runner} did not run the latest edit`);
    }
    for (const test of tests) {
      assert.ok(lightning ? test.state === "pass" : test.status === "passed", `${runner}: ${test.fullName} did not pass`);
    }
  }
}

export function median(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function savings(lightningMs, baselineMs, runsPerMonth) {
  const ms = baselineMs - lightningMs;
  return { ms, percent: 100 * ms / baselineMs, hoursPerMonth: ms * runsPerMonth / 3_600_000 };
}

export function summarize(samples, runsPerMonth) {
  const runners = {};
  for (const [name, times] of Object.entries(samples)) {
    runners[name] = { medianMs: median(times), samplesMs: times };
  }
  const vsVitest = savings(runners.lightning.medianMs, runners.vitest.medianMs, runsPerMonth);
  const vsJest = savings(runners.lightning.medianMs, runners.jest.medianMs, runsPerMonth);
  return { runners, runsPerMonth, vsVitest, vsJest };
}

function delta({ percent, hoursPerMonth }) {
  return `${percent.toFixed(1)}% / ${hoursPerMonth.toFixed(3)} h`;
}

export function printReport({ environment, options, results }) {
  const { node, platform, arch, cpu, versions } = environment;
  console.log(`Node ${node}, ${platform} ${arch}, ${cpu}. Lightning ${versions.lightning}, Vitest ${versions.vitest}, Jest ${versions.jest}.\n`);
  console.log(`${options.samples} samples, ${options.workers} workers max. Wall time in ms: median [min–max].`);
  console.log(`Savings vs baseline: % and hours/month (negative = slower). ${options["ci-runs"]} CI runs or ${options.reruns} developer reruns per scenario. Do not sum alternatives.\n`);
  console.log("| Scenario | Lightning | Vitest | Jest | Saved vs Vitest | Saved vs Jest |");
  console.log("| --- | ---: | ---: | ---: | ---: | ---: |");
  for (const [name, { runners, vsVitest, vsJest }] of Object.entries(results)) {
    const times = [runners.lightning, runners.vitest, runners.jest].map(({ medianMs, samplesMs }) =>
      `${medianMs.toFixed(1)} [${Math.round(Math.min(...samplesMs))}–${Math.round(Math.max(...samplesMs))}]`);
    console.log(`| ${name} | ${times.join(" | ")} | ${delta(vsVitest)} | ${delta(vsJest)} |`);
  }
}
