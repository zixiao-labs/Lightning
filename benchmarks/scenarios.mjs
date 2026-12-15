import { writeFileSync } from "node:fs";
import { join } from "node:path";

// Keep the inputs and number of cases constant when changing the file layout.
const dense = { files: 1, testsPerFile: 320 };
const spread = { files: 16, testsPerFile: 20 };
const focused = { ...spread, imports: true, focused: true };
export const scenarios = {
  dense,
  spread,
  imports: { ...spread, imports: true },
  assertions: { ...dense, deep: true },
  focused,
  watch: { ...focused, watch: true },
};

export const filename = (index) => `price-${index}.test.ts`;
const rates = Array.from({ length: 16 }, (_, i) => i);

function spec(scenario, index, edit) {
  const { testsPerFile, imports, deep } = scenario;
  const data = imports ? 'import { rates } from "./rates";' : `const rates: number[] = [${rates}];`;
  const check = deep ? `
    for (let quantity = 1; quantity <= 32; quantity++) {
      expect({ id, totals: [price(id) * quantity] }).toEqual({ id, totals: [expected * quantity] });
    }` : `
    expect(price(id)).toBe(expected);`;
  return `${data}
const price = (id: number) => id + rates[id % rates.length];
for (let i = 0; i < ${testsPerFile}; i++) {
  const id = ${index * testsPerFile + edit} + i;
  test("price " + id, () => {
    const expected = id + id % ${rates.length};${check}
  });
}
`;
}

export function writeFixture(dir, scenario, round) {
  // In a focused rerun only the selected test changes; leave its dependencies warm.
  if (scenario.focused && round > 0) {
    writeFileSync(join(dir, filename(0)), spec(scenario, 0, round));
    return;
  }
  writeFileSync(join(dir, "package.json"), '{"private":true}');
  if (scenario.imports) {
    const imports = rates.map((i) => {
      writeFileSync(join(dir, `rate-${i}.ts`), `export const rate${i}: number = ${i};\n`);
      return `import { rate${i} } from "./rate-${i}";`;
    });
    writeFileSync(join(dir, "rates.ts"), `${imports.join("\n")}
export const rates = [${rates.map((i) => `rate${i}`)}];\n`);
  }
  for (let i = 0; i < scenario.files; i++) {
    writeFileSync(join(dir, filename(i)), spec(scenario, i, 0));
  }
}
