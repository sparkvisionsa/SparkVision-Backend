import assert from "node:assert/strict";
import test from "node:test";
import { formatFinalValueNumber } from "../src/machine-valuation/final-value-format";

test("final value in Word/PPTX: the stored number exactly", () => {
  const cases: Array<[number, string]> = [
    [1500, "1,500"],
    [1500.75, "1,500.75"],
    [1500.5, "1,500.50"],
    [285000, "285,000"],
    [0.75, "0.75"],
  ];
  for (const [value, text] of cases) assert.equal(formatFinalValueNumber(value), text, String(value));
});
