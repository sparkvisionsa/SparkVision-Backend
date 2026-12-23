import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import ExcelJS from "exceljs";
import { buildTaqeemAssetsWorkbook, buildTaqeemFullWorkbook, taqeemExcelFileName } from "../src/machine-valuation/taqeem/taqeem-excel";
import { buildTaqeemPackage } from "../src/machine-valuation/taqeem/taqeem-package";
import { asset, completeInput, marketVal } from "./taqeem-fixtures";

const read = async (buffer: Buffer) => {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as never);
  return workbook;
};
const template = async () => {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(path.resolve("assets/taqeem/taqeem-assets-template.xlsx"));
  return workbook;
};
const rowValues = (sheet: ExcelJS.Worksheet, row: number) =>
  Array.from({ length: 20 }, (_, index) => sheet.getCell(row, index + 1).value);
const validation = (sheet: ExcelJS.Worksheet, address: string) => sheet.getCell(address).dataValidation;

for (const count of [1, 10, 2500]) {
  test(`assets workbook with ${count} assets matches the official template`, async () => {
    const assets = Array.from({ length: count }, (_, index) => asset(`a${index}`));
    const pack = buildTaqeemPackage(completeInput(assets)).package;
    const workbook = await read(await buildTaqeemAssetsWorkbook(pack.assets));
    const official = await template();
    assert.deepEqual(workbook.worksheets.map((sheet) => sheet.name), ["نموذج رفع بيانات الأصول", "القوائم المنسدلة"]);
    const [sheet, lists] = workbook.worksheets as [ExcelJS.Worksheet, ExcelJS.Worksheet];
    const [officialSheet, officialLists] = official.worksheets as [ExcelJS.Worksheet, ExcelJS.Worksheet];

    for (const row of [1, 2]) assert.deepEqual(rowValues(sheet, row), rowValues(officialSheet, row));
    assert.equal(sheet.getCell("G2").value, "الطراز ", "trailing space is kept");
    officialLists.eachRow((row, number) => row.eachCell((cell, column) => {
      assert.deepEqual(lists.getCell(number, column).value, cell.value);
    }));

    assert.equal(sheet.actualRowCount, count + 2, "no sample or empty rows after the data");
    const last = count + 2;
    for (const row of [3, last]) {
      assert.deepEqual(rowValues(sheet, row), [
        row - 2, "شاحنة نقل ثقيل", "المواصلات", "رأس تريلا، 440 حصان", "خارج الموقع", "مرسيدس-بنز", "Actros 3344", 2019,
        "ألمانيا", "الرياض", "جيد جداً", "السوق", "طريقة المعاملات المقارنة", 285000, 1, null, null, null, null,
        { formula: `IF(O${row}+S${row}=1,O${row}*N${row}+S${row}*R${row}, "مجموع الأوزان لا يساوي 100%")`, result: 285000 },
      ]);
      assert.equal(sheet.getCell(`O${row}`).numFmt, "0%");
      assert.equal(sheet.getRow(row).height, officialSheet.getRow(7).height);
      for (let column = 1; column <= 20; column += 1) {
        assert.deepEqual(sheet.getCell(row, column).style, officialSheet.getCell(7, column).style);
      }
      for (const column of ["B", "D", "F", "G", "H", "I", "J", "T"]) {
        assert.deepEqual(validation(sheet, `${column}${row}`), validation(officialSheet, `${column}7`), column);
      }
      const lists: Record<string, string> = { C: "$A$2:$A$23", E: "$C$2:$C$3", K: "$B$2:$B$8", L: "$D$2:$D$4", P: "$D$2:$D$4" };
      for (const [column, range] of Object.entries(lists)) {
        const rule = validation(sheet, `${column}${row}`);
        assert.equal(rule.type, "list");
        assert.deepEqual(rule.formulae, [`'القوائم المنسدلة'!${range}`]);
      }
    }
    assert.equal(validation(sheet, `C${last + 1}`), undefined);
  });
}

test("text that looks like a formula stays text", async () => {
  const names = ["=1+1", "+966", "-5", "@SUM(A1)"];
  const assets = names.map((name, index) => asset(`a${index}`, { name, brand: name }));
  const result = buildTaqeemPackage(completeInput(assets));
  const official = (await read(await buildTaqeemAssetsWorkbook(result.package.assets))).worksheets[0]!;
  const full = (await read(await buildTaqeemFullWorkbook(result, new Date()))).getWorksheet("الأصول")!;
  names.forEach((name, index) => {
    for (const cell of [official.getCell(`B${index + 3}`), official.getCell(`F${index + 3}`), full.getCell(`B${index + 3}`)]) {
      assert.equal(cell.type, ExcelJS.ValueType.String);
      assert.equal(cell.value, name);
    }
  });
});

test("full workbook is available for an incomplete project and lists its gaps", async () => {
  const input = completeInput([asset("a1", { name: "مولد كهربائي", manufactureYear: null }, marketVal("")),
    asset("a2", { taqeem: { excluded: true, excludeReason: "مكرر" } })]);
  input.project.reportData!.valuationBasis = "القيمة السوقية العادلة";
  input.project.taqeem = {};
  const result = buildTaqeemPackage(input);
  const workbook = await read(await buildTaqeemFullWorkbook(result, new Date()));
  assert.deepEqual(workbook.worksheets.map((sheet) => sheet.name), ["الملخص", "بيانات التقرير", "المشاركون", "الأصول", "البيانات غير المكتملة"]);
  const gaps = workbook.getWorksheet("البيانات غير المكتملة")!;
  assert.equal(gaps.actualRowCount, result.package.issues.length + 1);
  const sheet = workbook.getWorksheet("الأصول")!;
  assert.equal(sheet.getCell("N3").value, null);
  assert.equal(sheet.getCell("N3").fill?.type, "pattern", "a missing required value is marked");
  // صف «إلزامي / اختياري» بنفس ترتيب نموذج قيمة، ثم العناوين.
  const official = (await template()).worksheets[0]!;
  const label = (value: unknown) => String(value).replace("أختياري", "اختياري");
  assert.deepEqual(rowValues(sheet, 1), rowValues(official, 1).map(label));
  assert.equal(sheet.getCell("B2").value, "الأصل محل التقييم");
  assert.deepEqual(sheet.views[0], { ...sheet.views[0], state: "frozen", ySplit: 2 });
  const basis = workbook.getWorksheet("بيانات التقرير")!.getRow(6);
  assert.deepEqual([basis.getCell(2).value, basis.getCell(3).value, basis.getCell(4).value], ["القيمة السوقية العادلة", null, "بلا مقابل في منصة قيمة"]);
});

test("file names are cleaned", () => {
  assert.equal(taqeemExcelFileName("PO26000100", "id", "assets"), "qima-PO26000100-assets.xlsx");
  assert.equal(taqeemExcelFileName(" A/B:*? 1 ", "id", "full"), "qima-A-B-1-full.xlsx");
  assert.equal(taqeemExcelFileName("///", "id", "full"), "qima-id-full.xlsx");
});

test("both workbooks keep an asset with a quantity on one row, the quantity in its description", async () => {
  const result = buildTaqeemPackage(completeInput([asset("a1", { name: "مكيف سبليت", quantity: 3 }), asset("a2")]));
  const official = (await read(await buildTaqeemAssetsWorkbook(result.package.assets))).worksheets[0]!;
  assert.equal(official.actualRowCount, 2 + 2);
  const expected = [
    [1, "مكيف سبليت", "رأس تريلا، 440 حصان، الكمية 3", 285000 * 3, 1],
    [2, "شاحنة نقل ثقيل", "رأس تريلا، 440 حصان", 285000, 1],
  ];
  for (const row of [3, 4]) {
    const values = rowValues(official, row);
    assert.deepEqual([values[0], values[1], values[3], values[13], values[14]], expected[row - 3]);
  }
  const workbook = await read(await buildTaqeemFullWorkbook(result, new Date()));
  assert.equal(workbook.getWorksheet("الأصول")!.actualRowCount, 2 + 2);
  const fullAssets = workbook.getWorksheet("الأصول")!;
  for (const [row, total] of [[3, 285000 * 3], [4, 285000]] as const) {
    const cell = fullAssets.getCell(`T${row}`).value as { formula: string; result: number };
    assert.equal(cell.formula, `IF(O${row}+S${row}=1,O${row}*N${row}+S${row}*R${row}, "مجموع الأوزان لا يساوي 100%")`);
    assert.equal(cell.result, total);
  }
  const summary = workbook.getWorksheet("الملخص")!;
  const value = (label: string) => {
    let found: ExcelJS.CellValue = undefined as never;
    summary.eachRow((row) => { if (row.getCell(1).value === label) found = row.getCell(2).value; });
    return found;
  };
  assert.equal(value("عدد الأصول"), 2);
  assert.equal(value("مجموع الأصول"), 285000 * 4);
});
