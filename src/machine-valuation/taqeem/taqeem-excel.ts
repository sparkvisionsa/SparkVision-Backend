import path from "node:path";
import ExcelJS from "exceljs";
import { compactText } from "./taqeem-mapping";
import { type TaqeemAssetRow, type TaqeemBuildResult, type TaqeemStatus } from "./taqeem-package";

/**
 * ملفات إكسيل «قيمة»: ملف الأصول من القالب الرسمي، وملف المشروع الكامل للمراجعة.
 * النصوص تُكتب دائمًا قيمًا نصية؛ المعادلة الوحيدة هي عمود «الرأي النهائي للقيمة» كما في القالب.
 */

export const TAQEEM_ASSETS_SHEET = "نموذج رفع بيانات الأصول";
export const TAQEEM_LISTS_SHEET = "القوائم المنسدلة";
export const TAQEEM_FIRST_ROW = 3;
/** الصف 7 في القالب بلا أسلوب مساعد، فهو مصدر التنسيق لكل الصفوف. */
const STYLE_ROW = 7;
const COLUMN_COUNT = 20;

const TEMPLATE_PATH = () => path.resolve(process.cwd(), "assets/taqeem/taqeem-assets-template.xlsx");

const listValidation = (formula: string, promptTitle: string, prompt: string): ExcelJS.DataValidation => ({
  type: "list",
  allowBlank: true,
  showInputMessage: true,
  showErrorMessage: true,
  promptTitle,
  prompt,
  formulae: [`'${TAQEEM_LISTS_SHEET}'!${formula}`],
});

/**
 * قوائم القالب مخزنة فيه بامتداد ‎x14‎ الذي لا يقرؤه ‎exceljs‎، فتُعاد كتابتها هنا بنفس المدى والنص.
 * (بقية التحقق، أي رسائل الإدخال، تُقرأ من القالب نفسه.)
 */
const LIST_VALIDATIONS: Record<string, ExcelJS.DataValidation> = {
  C: listValidation("$A$2:$A$23", "نوع الأصل", "اختر نوع الأصل"),
  E: listValidation("$C$2:$C$3", "فرضية القيمة", "يجب أن تكون فرضية القيمة ضمن الخيارات المحددة في القائمة المنسدلة"),
  K: listValidation("$B$2:$B$8", "الحالة المادية", "حدد الحالة المادية للأصل ضمن الخيارات المحددة في القائمة المنسدلة"),
  L: listValidation("$D$2:$D$4", "أسلوب التقييم", "اختر أسلوب التقييم المستخدم ضمن الخيارات المحددة في القائمة المنسدلة"),
  P: listValidation("$D$2:$D$4", "أسلوب التقييم", "اختر أسلوب التقييم المستخدم ضمن الخيارات المحددة في القائمة المنسدلة"),
};

export function finalOpinionFormula(row: number): string {
  return `IF(O${row}+S${row}=1,O${row}*N${row}+S${row}*R${row}, "مجموع الأوزان لا يساوي 100%")`;
}

/** قيم الأعمدة A–T لصف أصل واحد، بنفس الترتيب في القالب. */
function assetCells(asset: TaqeemAssetRow, rowNumber: number): ExcelJS.CellValue[] {
  return [
    asset.no,
    asset.name,
    asset.sector,
    asset.partialDescription,
    asset.siteScope,
    asset.manufacturer,
    asset.model,
    asset.year,
    asset.origin,
    asset.location,
    asset.condition,
    asset.approach,
    asset.method,
    asset.value,
    asset.weight,
    null,
    null,
    null,
    null,
    asset.finalOpinion == null
      ? null
      : { formula: finalOpinionFormula(rowNumber), result: asset.finalOpinion },
  ];
}

const columnLetter = (index: number) => String.fromCharCode(64 + index);

type ValidationModel = { model: Record<string, ExcelJS.DataValidation | undefined> };

async function toBuffer(workbook: ExcelJS.Workbook): Promise<Buffer> {
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

/** «ملف أصول قيمة» من القالب الرسمي. يُستدعى فقط عندما لا توجد معوقات في مرحلة الأصول. */
export async function buildTaqeemAssetsWorkbook(
  assets: readonly TaqeemAssetRow[],
  templatePath = TEMPLATE_PATH(),
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(templatePath);
  const sheet = workbook.getWorksheet(TAQEEM_ASSETS_SHEET);
  if (!sheet || !workbook.getWorksheet(TAQEEM_LISTS_SHEET)) {
    throw new Error("Taqeem template is missing its expected sheets");
  }

  const styles = Array.from({ length: COLUMN_COUNT }, (_, index) => ({
    ...sheet.getCell(STYLE_ROW, index + 1).style,
  }));
  const rowHeight = sheet.getRow(STYLE_ROW).height;
  const validations = (sheet as unknown as { dataValidations: ValidationModel }).dataValidations;
  const columnValidations: Record<string, ExcelJS.DataValidation> = { ...LIST_VALIDATIONS };
  for (let index = 1; index <= COLUMN_COUNT; index += 1) {
    const letter = columnLetter(index);
    const own = validations.model[`${letter}${STYLE_ROW}`];
    if (own) columnValidations[letter] = own;
  }

  // صفوف العينة تُحذف كاملة (قيمها ومعادلاتها) فلا يبقى صف فارغ بعد البيانات.
  // ‎spliceRows‎ في ‎exceljs‎ لا تحذف آخر صفوف الورقة، لذلك تُقتطع مصفوفة الصفوف نفسها.
  (sheet as unknown as { _rows: unknown[] })._rows.length = TAQEEM_FIRST_ROW - 1;
  validations.model = {};

  assets.forEach((asset, index) => {
    const rowNumber = TAQEEM_FIRST_ROW + index;
    const row = sheet.getRow(rowNumber);
    if (rowHeight) row.height = rowHeight;
    assetCells(asset, rowNumber).forEach((value, column) => {
      const cell = row.getCell(column + 1);
      cell.value = value;
      cell.style = styles[column]!;
    });
  });

  if (assets.length > 0) {
    const last = TAQEEM_FIRST_ROW + assets.length - 1;
    for (const [letter, validation] of Object.entries(columnValidations)) {
      validations.model[`${letter}${TAQEEM_FIRST_ROW}:${letter}${last}`] = validation;
    }
  }
  return toBuffer(workbook);
}

/* ───────── ملف المشروع الكامل ───────── */

const STATUS_LABELS: Record<TaqeemStatus, string> = {
  incomplete: "غير مكتمل",
  eligible: "مؤهل للرفع",
  ready: "مستعد للرفع",
  outdated: "الاعتماد قديم",
  uploading: "جاري الرفع",
  submitted: "تم إنشاء المسودة في منصة قيمة",
  failed: "فشل الرفع",
};

const REPORT_LABELS: Record<string, string> = {
  reportNumber: "رقم التقرير",
  reportType: "نوع التقرير",
  clientName: "اسم العميل",
  purpose: "الغرض من التقييم",
  basis: "أساس القيمة",
  premise: "فرضية القيمة",
  inspectionDate: "تاريخ المعاينة",
  valuationDate: "تاريخ التقييم",
  issueDate: "تاريخ إصدار التقرير",
  overallDescription: "الوصف الكلي للأصول",
};

const FIELD_STATUS_LABELS = {
  ok: "مطابق",
  missing: "غير مكتمل",
  unmapped: "بلا مقابل في منصة قيمة",
  invalid: "غير صالح",
} as const;

const STAGE_LABELS: Record<number, string> = { 1: "بيانات التقرير", 2: "الأصول", 4: "ملف PDF" };

const ASSET_HEADERS = [
  "الرقم", "الأصل محل التقييم", "نوع الأصل", "الوصف الجزئي", "الفرضية (داخل / خارج الموقع)", "الشركة المصنعة",
  "الطراز", "سنة الصنع", "بلد المنشأ", "موقع الأصل", "الحالة المادية", "أسلوب التقييم الأساسي",
  "طريقة التقييم الأساسية", "القيمة", "الوزن", "أسلوب التقييم المساعد", "طريقة التقييم المساعدة",
  "القيمة (المساعد)", "الوزن (المساعد)", "الرأي النهائي للقيمة",
];

/**
 * إلزامي أو اختياري لكل عمود، كما في الصف الأول من نموذج قيمة الرسمي (ملف «Taqeem Assets»).
 * نموذج الرفع يحتفظ بصفه الأصلي كما هو، وهذا الصف يُكتب فوق ورقة «الأصول» في ملف المشروع الكامل.
 */
export const TAQEEM_ASSET_REQUIRED: readonly boolean[] = [
  true, true, true, false, false, true, true, true, false, false,
  true, true, true, true, true, false, false, false, false, true,
];
const REQUIRED_LABEL = "إلزامي";
const OPTIONAL_LABEL = "اختياري";
const REQUIREMENT_FILL: ExcelJS.Fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF13A59B" } };
const OPTIONAL_FILL: ExcelJS.Fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE2E8F0" } };

const HEADER_FILL: ExcelJS.Fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0E7490" } };
const MISSING_FILL: ExcelJS.Fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFEE2E2" } };

function addSheet(workbook: ExcelJS.Workbook, name: string, headers: string[], widths: number[]): ExcelJS.Worksheet {
  const sheet = workbook.addWorksheet(name, { views: [{ rightToLeft: true, state: "frozen", ySplit: 1 }] });
  sheet.columns = widths.map((width) => ({ width }));
  const header = sheet.addRow(headers);
  header.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = HEADER_FILL;
    cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
  });
  return sheet;
}

const wrapRow = (row: ExcelJS.Row) => {
  row.alignment = { vertical: "middle", wrapText: true };
};

/** «ملف المشروع الكامل»: متاح دائمًا، حتى مع وجود نواقص. */
export async function buildTaqeemFullWorkbook(result: TaqeemBuildResult, generatedAt: Date): Promise<Buffer> {
  const { package: pack } = result;
  const workbook = new ExcelJS.Workbook();
  workbook.created = generatedAt;

  const summary = addSheet(workbook, "الملخص", ["البند", "القيمة"], [34, 60]);
  const difference = pack.totals.finalValue == null ? null : pack.totals.finalValue - pack.totals.sum;
  const summaryRows: Array<[string, ExcelJS.CellValue]> = [
    ["المشروع", pack.project.name],
    ["الرقم المرجعي", pack.project.referenceNumber],
    ["الحالة", STATUS_LABELS[pack.status]],
    ["عدد المعوقات", result.blockerCount],
    ["عدد التحذيرات", result.warningCount],
    ["عدد الأصول", pack.totals.assetCount],
    ["الأصول المستبعدة", result.excludedAssets.length],
    ["مجموع الأصول", pack.totals.sum],
    ["القيمة النهائية", pack.totals.finalValue],
    ["الفرق", difference],
    ["ملف التقرير المعتمد", pack.reportPdf.name ?? "لا يوجد"],
    ["تاريخ إنشاء الملف", generatedAt.toISOString().slice(0, 10)],
  ];
  const amountRows = new Set(["مجموع الأصول", "القيمة النهائية", "الفرق"]);
  for (const values of summaryRows) {
    const row = summary.addRow(values);
    wrapRow(row);
    if (amountRows.has(values[0])) {
      row.getCell(2).numFmt = "#,##0.##";
      row.getCell(2).alignment = { horizontal: "right", vertical: "middle" };
    }
  }
  for (const asset of result.excludedAssets) {
    const details = result.assetDetails.find((row) => row.assetId === asset.assetId);
    wrapRow(summary.addRow([`أصل مستبعد: ${asset.name ?? "بلا اسم"}`, details?.excludeReason ?? null]));
  }

  const report = addSheet(workbook, "بيانات التقرير", ["الحقل", "القيمة في سبارك", "القيمة في منصة قيمة", "الحالة"], [28, 46, 46, 24]);
  for (const field of result.reportFields) {
    const row = report.addRow([
      REPORT_LABELS[field.field], field.spark || null, field.taqeem, FIELD_STATUS_LABELS[field.status],
    ]);
    wrapRow(row);
    if (field.status !== "ok") row.getCell(4).fill = MISSING_FILL;
  }

  const people = addSheet(
    workbook, "المشاركون", ["الاسم", "رقم العضوية", "الأدوار", "النسبة", "الحالة"], [32, 20, 60, 12, 26],
  );
  for (const person of pack.participants) {
    const row = people.addRow([
      person.name, person.membershipNo, person.roles.join("، "), person.percentage / 100, "محفوظ",
    ]);
    row.getCell(4).numFmt = "0.##%";
    wrapRow(row);
  }
  if (!result.participantsSaved) {
    wrapRow(people.addRow(["لم تُحفظ بيانات المشاركين بعد", null, null, null, "غير مكتمل"]));
  }

  const assets = addSheet(
    workbook, "الأصول", ASSET_HEADERS,
    [8, 28, 22, 40, 18, 20, 20, 11, 16, 26, 14, 16, 26, 16, 9, 16, 18, 14, 12, 18],
  );
  // صف «إلزامي / اختياري» فوق العناوين كما في نموذج قيمة، والعناوين تبقى مثبتة معه.
  const requirement = assets.insertRow(1, TAQEEM_ASSET_REQUIRED.map((on) => (on ? REQUIRED_LABEL : OPTIONAL_LABEL)));
  requirement.eachCell((cell, column) => {
    const on = TAQEEM_ASSET_REQUIRED[column - 1];
    cell.font = { bold: true, color: { argb: on ? "FFFFFFFF" : "FF475569" } };
    cell.fill = on ? REQUIREMENT_FILL : OPTIONAL_FILL;
    cell.alignment = { horizontal: "center", vertical: "middle" };
  });
  assets.views = [{ rightToLeft: true, state: "frozen", ySplit: 2 }];
  const required = TAQEEM_ASSET_REQUIRED.flatMap((on, index) => (on ? [index + 1] : []));
  pack.assets.forEach((asset, index) => {
    const rowNumber = index + 3;
    const row = assets.addRow(assetCells(asset, rowNumber));
    wrapRow(row);
    row.getCell(14).numFmt = "#,##0.##";
    row.getCell(15).numFmt = "0%";
    row.getCell(20).numFmt = "#,##0.##";
    for (const column of required) {
      if (row.getCell(column).value == null) row.getCell(column).fill = MISSING_FILL;
    }
  });

  const gaps = addSheet(workbook, "البيانات غير المكتملة", ["المستوى", "المرحلة", "الملاحظة"], [14, 20, 100]);
  for (const issue of [...pack.issues].sort((a, b) => Number(a.level === "warning") - Number(b.level === "warning"))) {
    wrapRow(gaps.addRow([issue.level === "blocker" ? "معوق" : "تحذير", STAGE_LABELS[issue.stage], issue.message]));
  }
  if (pack.issues.length === 0) wrapRow(gaps.addRow(["—", "—", "لا توجد بيانات غير مكتملة"]));

  return toBuffer(workbook);
}

/** ‎taqeem-<الرقم المرجعي>-assets.xlsx‎ بعد حذف الرموز غير الصالحة لأسماء الملفات. */
export function taqeemExcelFileName(reference: string | null, projectId: string, type: "assets" | "full"): string {
  const clean = String(reference ?? "")
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return `qima-${compactText(clean) ? clean : projectId}-${type}.xlsx`;
}

