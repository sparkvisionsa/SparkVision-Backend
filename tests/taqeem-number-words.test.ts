import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  arabicRiyalWordsOverLimit,
  numberToArabicRiyalWords,
} from "../src/machine-valuation/taqeem/taqeem-number-words";

/** حالات مشتركة: نسخة الخادم ونسخة الواجهة يجب أن تكتبا نفس النص حرفيًا. */
const CASES: Array<[number, string]> = [
  [0, "صفر ريال سعودي لا غير"],
  [1, "ريال سعودي واحد لا غير"],
  [2, "ريالان سعوديان لا غير"],
  // قرار صاحب المنتج: 11–99 (ومعها المئات) قبل «ريال» مباشرة مفرد مضاف
  [98000, "ثمانية وتسعون ألف ريال سعودي لا غير"],
  [125000, "مائة وخمسة وعشرون ألف ريال سعودي لا غير"],
  [11000000, "أحد عشر مليون ريال سعودي لا غير"],
  [11000000000, "أحد عشر مليار ريال سعودي لا غير"],
  [98000.5, "ثمانية وتسعون ألف ريال سعودي وخمسون هللة لا غير"],
  [125750, "مائة وخمسة وعشرون ألفًا وسبعمائة وخمسون ريالًا سعوديًا لا غير"],
  [3000, "ثلاثة آلاف ريال سعودي لا غير"],
  [11000, "أحد عشر ألف ريال سعودي لا غير"],
  [101000, "مائة ألف وألف ريال سعودي لا غير"],
  [103000, "مائة وثلاثة آلاف ريال سعودي لا غير"],
  [200000, "مائتا ألف ريال سعودي لا غير"],
  [285000, "مائتان وخمسة وثمانون ألف ريال سعودي لا غير"],
  [5, "خمسة ريالات سعودية لا غير"],
  [15, "خمسة عشر ريالًا سعوديًا لا غير"],
  [1000, "ألف ريال سعودي لا غير"],
  [766458, "سبعمائة وستة وستون ألفًا وأربعمائة وثمانية وخمسون ريالًا سعوديًا لا غير"],
  [1500.75, "ألف وخمسمائة ريال سعودي وخمس وسبعون هللة لا غير"],
  [0.01, "هللة واحدة لا غير"],
  [0.02, "هللتان لا غير"],
  [0.05, "خمس هللات لا غير"],
  [0.1, "عشر هللات لا غير"],
  [0.12, "اثنتا عشرة هللة لا غير"],
  [0.21, "إحدى وعشرون هللة لا غير"],
  [0.5, "خمسون هللة لا غير"],
  [1.11, "ريال سعودي واحد وإحدى عشرة هللة لا غير"],
  [2.02, "ريالان سعوديان وهللتان لا غير"],
  [2000, "ألفا ريال سعودي لا غير"],
  [2500, "ألفان وخمسمائة ريال سعودي لا غير"],
  [2000.5, "ألفا ريال سعودي وخمسون هللة لا غير"],
  [2000000, "مليونا ريال سعودي لا غير"],
  [2002000, "مليونان وألفا ريال سعودي لا غير"],
  [1000000, "مليون ريال سعودي لا غير"],
  [3000000, "ثلاثة ملايين ريال سعودي لا غير"],
  [1000003, "مليون وثلاثة ريالات سعودية لا غير"],
  [200000000, "مائتا مليون ريال سعودي لا غير"],
  [2000000000, "مليارا ريال سعودي لا غير"],
  [999999999999, "تسعمائة وتسعة وتسعون مليارًا وتسعمائة وتسعة وتسعون مليونًا وتسعمائة وتسعة وتسعون ألفًا وتسعمائة وتسعة وتسعون ريالًا سعوديًا لا غير"],
  [1000000000000, ""],
];

test("number words: case table (server copy)", () => {
  for (const [value, words] of CASES) assert.equal(numberToArabicRiyalWords(value), words, String(value));
  assert.equal(arabicRiyalWordsOverLimit(999999999999), false);
  assert.equal(arabicRiyalWordsOverLimit(1000000000000), true);
  assert.equal(numberToArabicRiyalWords(null), "");
});

const FRONTEND_COPY = path.resolve(
  __dirname,
  "../../Spark-Vision/src/components/workspace/workspace-sections/machine-valuation/mv-arabic-number-words.ts",
);

test(
  "number words: server and frontend copies write identical text",
  { skip: existsSync(FRONTEND_COPY) ? false : "frontend copy not found next to the backend checkout" },
  async () => {
    const front = (await import(pathToFileURL(FRONTEND_COPY).href)) as {
      numberToArabicRiyalWords: (value: number) => string;
      arabicRiyalWordsOverLimit: (value: number) => boolean;
    };
    const extra = [3, 10, 11, 99, 1005.5, 2.25, 0.03, 0.08, 0.13, 0.19, 0.22, 0.99, 102000, 2000002, 100, 102, 999, 1001, 2000, 2500, 12345, 202000, 570000, 1234567, 987654321, 1000000001];
    for (const value of [...CASES.map(([v]) => v), ...extra]) {
      assert.equal(front.numberToArabicRiyalWords(value), numberToArabicRiyalWords(value), String(value));
      assert.equal(front.arabicRiyalWordsOverLimit(value), arabicRiyalWordsOverLimit(value), String(value));
    }
  },
);
