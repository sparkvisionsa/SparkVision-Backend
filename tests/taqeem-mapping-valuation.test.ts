import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import ExcelJS from "exceljs";
import {
  mapBasis, mapCondition, mapPremise, mapPurpose, mapReportType, mapValuationMethod, splitEvenly, sparkConditionFor,
  suggestParticipants, TAQEEM_CONDITIONS, TAQEEM_SECTORS, TAQEEM_SITE_SCOPES,
} from "../src/machine-valuation/taqeem/taqeem-mapping";
import { assetValue, normalizeValuationConfig, valuationState } from "../src/machine-valuation/taqeem/taqeem-valuation";
import { numberToArabicRiyalWords } from "../src/machine-valuation/taqeem/taqeem-number-words";
import { marketVal, team } from "./taqeem-fixtures";

const value = (val: Record<string, unknown>, root: Record<string, unknown> = {}, settings: unknown = null) => {
  const config = normalizeValuationConfig(settings);
  const result = assetValue(valuationState({ ...root, valuation: { v: 1, x: { val } } }, config), config, 2026);
  return [result.unit, result.total];
};

test("valuation: the six reference examples", () => {
  assert.deepEqual(value(marketVal(300000, [-3, -2]), { quantity: 1 }), [285000, 285000]);
  assert.deepEqual(
    value({ method: "cost", rcn: "10000", vyear: "2026", life: "10" }, { quantity: 4, manufactureYear: 2021 }),
    [5000, 20000],
  );
  assert.deepEqual(value(marketVal(1000.5, [0.5], { useF: true, factor: 10 }), { quantity: 2 }), [904, 1808]);
  assert.equal(value(marketVal(1000.5, [0.5], { rnd: false }), { quantity: 2 })[0], 1005.5);
  assert.deepEqual(value(marketVal("٣٠٠٬٠٠٠"), { quantity: 1 }), [300000, 300000]);
  assert.deepEqual(value(marketVal(300000, [], { adoptId: undefined }), { quantity: 1 }), [null, null]);
});

test("valuation: no method or no price is null, never zero", () => {
  assert.deepEqual(value({ rcn: 5000 }), [null, null]);
  assert.deepEqual(value(marketVal("")), [null, null]);
  assert.deepEqual(value({ method: "cost" }), [null, null]);
});

test("valuation: project settings decide the price source and the counted columns", () => {
  const comps = [{ id: "c1", price: 100, bid: 80, basis: "price", f: { color: { k: 10 }, maker: { k: 5 } } }];
  const val = { method: "market", adoptId: "c1", comps, ctype: "car" };
  assert.equal(value(val)[0], 115);
  assert.equal(value(val, {}, { v: 1, MCO: { hp: true } })[0], 92);
  const types = [{ id: "car", cols: [{ id: "maker" }, { id: "color", hidden: true }] }];
  assert.equal(value(val, {}, { v: 1, T2: 1, TV: 2, TYPES: types })[0], 105);
});

test("mapping: every report dropdown value in both languages", () => {
  const cases: Array<[(v: unknown) => string | null, string | null, ...string[]]> = [
    [mapReportType, "سردي (شامل)", "تقرير مفصل", "Detailed report"],
    [mapReportType, null, "ملخص تقرير", "Report summary", "مراجعه مع قيمة جديدة", "Review with new value", "مراجعه بدون قيمة جديدة", "Review without new value"],
    [mapPurpose, "البيع", "البيع", "بيع", "Sale"],
    [mapPurpose, "الشراء", "الشراء", "شراء", "Purchase"],
    [mapPurpose, "رهن عقاري", "الرهن", "رهن", "Mortgage"],
    [mapPurpose, "تمويل", "التمويل", "تمويل", "Financing"],
    [mapPurpose, "أغراض محاسبية", "المحاسبة", "محاسبة", "Accounting"],
    [mapPurpose, "تصفية أو إنهاء نشاط", "الإفلاس", "افلاس", "Bankruptcy"],
    [mapPurpose, "أغراض التأمين", "التأمين", "تأمين", "Insurance"],
    [mapPurpose, "النزاعات والتقاضي", "النزاعات والتقاضي", "نزاعات و تقاضي", "Disputes and litigation"],
    [mapPurpose, "أخرى", "الأخرى", "أخرى", "Other"],
    [mapBasis, "القيمة السوقية", "القيمة السوقية", " القيمه  السوقيه ", "Market value"],
    [mapBasis, "الإيجار السوقي", "الإيجار السوقي", "الايجار السوقي", "Market rent", "MARKET RENT"],
    [mapBasis, "القيمة المنصفة", "القيمة المنصفة", "Equitable value"],
    [mapBasis, "القيمة الاستثمارية", "القيمة الاستثمارية", "Investment value"],
    [mapBasis, "القيمة التكاملية", "القيمة التكاملية", "Synergistic value"],
    [mapBasis, "قيمة التصفية", "قيمة التصفية", "Liquidation value"],
    [mapBasis, "القيمة العادلة (المعايير المحاسبية الدولية) (IFRS)", "القيمة العادلة", "Fair value"],
    [mapBasis, null, "القيمة السوقية العادلة", "Fair market value", "أخرى", "Other", ""],
    [mapPremise, "أعلى وأفضل استخدام", "الاستخدام الأعلى والأفضل", "Highest and best use"],
    [mapPremise, "الاستخدام الحالي", "الاستخدام الحالي", "Current use"],
    [mapPremise, "التصفية المنظمة", "التصفية المنظمة", "Orderly liquidation"],
    [mapPremise, "البيع القسري", "البيع القسري", "Forced sale"],
  ];
  for (const [map, expected, ...inputs] of cases) {
    for (const input of inputs) assert.equal(map(input), expected, input);
  }
});

test("mapping: conditions and valuation methods", () => {
  const expected: Record<string, string | null> = {
    new: "جديد", "جديدة": "جديد", Excellent: "ممتاز", "جيد جدًا": "جيد جداً", veryGood: "جيد جداً", "Very Good": "جيد جداً",
    good: "جيد", Fair: "مقبول", "متوسطة": "مقبول", poor: "ضعيف", "رديء": "ضعيف", scrape: "خردة", scrap: "خردة",
    "أخرى": null, "تالف": null, "": null,
  };
  for (const [input, output] of Object.entries(expected)) assert.equal(mapCondition(input), output, input);
  for (const condition of TAQEEM_CONDITIONS) {
    assert.equal(mapCondition(sparkConditionFor(condition, [])), condition, "round trip");
  }
  assert.equal(sparkConditionFor("ضعيف", ["سيئ"]), "سيئ");
  assert.deepEqual(mapValuationMethod("market"), { approach: "السوق", method: "طريقة المعاملات المقارنة" });
  assert.deepEqual(mapValuationMethod("cost"), { approach: "التكلفة", method: "تكلفة الإحلال الحديثة" });
  assert.equal(mapValuationMethod("income"), null);
});

test("mapping: lists are the literal text of the official template", async () => {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(path.resolve("assets/taqeem/taqeem-assets-template.xlsx"));
  const sheet = workbook.getWorksheet("القوائم المنسدلة")!;
  const list = (column: number) => {
    const values: unknown[] = [];
    sheet.getColumn(column).eachCell((cell, row) => { if (row > 1 && cell.value != null) values.push(cell.value); });
    return values;
  };
  assert.deepEqual(list(1), [...TAQEEM_SECTORS]);
  assert.equal(TAQEEM_SECTORS.length, 19);
  assert.deepEqual(new Set(list(2)), new Set(TAQEEM_CONDITIONS));
  assert.deepEqual(list(3), [...TAQEEM_SITE_SCOPES]);
});

test("participants: suggestion covers every role and totals exactly 100", () => {
  assert.deepEqual(splitEvenly(3), [34, 33, 33]);
  for (let count = 1; count <= 12; count += 1) assert.equal(splitEvenly(count).reduce((a, b) => a + b, 0), 100);
  const rows = suggestParticipants(team);
  assert.deepEqual(rows.map((row) => row.percentage), [50, 50, 0]);
  assert.deepEqual(rows[2]!.roles, ["المعاينة"]);
  assert.ok(rows[0]!.roles.includes("اعتماد التقرير"));
  assert.equal(new Set(rows.flatMap((row) => row.roles)).size, 5);
  assert.deepEqual(suggestParticipants([team[0]!]), [{
    memberId: "m1", percentage: 100,
    roles: ["المعاينة", "جمع وتحليل البيانات", "إعداد التقرير", "التقييم واستنتاج القيمة", "اعتماد التقرير"],
  }]);
});

test("number words match the report-data page", () => {
  assert.equal(numberToArabicRiyalWords(285000), "مائتان وخمسة وثمانون ألفًا ريال سعودي لا غير");
  assert.equal(numberToArabicRiyalWords(0), "صفر ريال سعودي لا غير");
});
