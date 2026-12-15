import assert from "node:assert/strict";
import { test } from "node:test";
import { median, summarize, verifyReport } from "./report.mjs";
import { scenarios } from "./scenarios.mjs";

test("median sorts numerically without losing the original sampling order", () => {
  const times = [90, 4, 1000, 10];
  assert.equal(median(times), 50);
  assert.deepEqual(times, [90, 4, 1000, 10]);
  assert.equal(median([5, 100, 3]), 5);
});

test("savings compare medians to each baseline and preserve slowdowns", () => {
  const samples = { lightning: [2000, 10, 2000], vitest: [1000], jest: [4000] };
  const { vsVitest, vsJest } = summarize(samples, 1800);
  assert.deepEqual(vsVitest, { ms: -1000, percent: -100, hoursPerMonth: -0.5 });
  assert.deepEqual(vsJest, { ms: 2000, percent: 50, hoursPerMonth: 1 });
  assert.equal(summarize(samples, 0).vsJest.hoursPerMonth, 0);
});

test("a green exit cannot hide missing, extra, skipped or misfiltered tests", () => {
  const scenario = scenarios.focused;
  const results = Array.from({ length: scenario.testsPerFile }, (_, i) => ({ state: "pass", fullName: `price ${i}` }));
  const file = { filepath: "price-0.test.ts", results };
  const report = { summary: { failedFiles: 0 }, files: [file] };
  verifyReport("lightning", report, scenario, 0);
  assert.throws(() => verifyReport("lightning", report, scenario, 1), /latest edit/);
  assert.throws(() => verifyReport("lightning", report, scenarios.imports, 0), /wrong files/);
  results[0].state = "skip";
  assert.throws(() => verifyReport("lightning", report, scenario, 0), /did not pass/);

  const assertionResults = results.map(({ fullName }) => ({ status: "passed", fullName }));
  const external = { success: true, testResults: [{ name: file.filepath, assertionResults }] };
  verifyReport("vitest", external, scenario, 0);
  external.testResults[0].name = "price-1.test.ts";
  assert.throws(() => verifyReport("jest", external, scenario, 0), /wrong files/);
  external.testResults[0].name = file.filepath;
  assertionResults.push({ status: "passed" });
  assert.throws(() => verifyReport("jest", external, scenario, 0), /number of tests/);
});
