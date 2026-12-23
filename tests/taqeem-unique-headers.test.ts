import assert from "node:assert/strict";
import test from "node:test";
import { uniqueHeaders } from "../src/machine-valuation/unique-headers";

test("duplicate headers: case table", () => {
  const cases: Array<[string[], string[]]> = [
    [["الاسم", "الكمية", "الاسم", "الاسم"], ["الاسم", "الكمية", "الاسم (2)", "الاسم (3)"]],
    [["A", "A", "A (2)"], ["A", "A (3)", "A (2)"]],
    [["A", "", "B", "  "], ["A", "Column 2", "B", "Column 4"]],
    [[" السعر ", "السعر"], ["السعر", "السعر (2)"]],
    [["x", "y"], ["x", "y"]],
    [[], []],
  ];
  for (const [input, expected] of cases) assert.deepEqual(uniqueHeaders(input), expected, JSON.stringify(input));
});
