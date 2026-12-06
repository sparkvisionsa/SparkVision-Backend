import type { MvProjectReportData } from "./types";

const SIMPLE_REPORT_DATA_REQUIRED_FIELDS = [
  "valuationMethod",
  "valuationPurpose",
  "valuePremise",
  "valuationBasis",
  "reportTitle",
  "reportIssueDate",
  "inspectionDate",
  "valuationDate",
  "inspectionLocation",
  "clientName",
] as const satisfies readonly (keyof MvProjectReportData)[];

const SIMPLE_REPORT_STEP_COUNT = 5;

function isReportFieldFilled(value: unknown): boolean {
  if (value == null) return false;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return value.trim().length > 0;
  return true;
}

function isSimpleReportDataStepComplete(data?: MvProjectReportData | null): boolean {
  if (!data) return false;
  return SIMPLE_REPORT_DATA_REQUIRED_FIELDS.every((key) => isReportFieldFilled(data[key]));
}

function isReportPreviewStepComplete(data?: MvProjectReportData | null): boolean {
  if (data?.finalValue != null && Number.isFinite(Number(data.finalValue))) return true;
  if (isReportFieldFilled(data?.reportTemplateId)) return true;
  return false;
}

export type MvProjectProgressInput = {
  reportData?: MvProjectReportData | null;
  assetImageCount?: number;
  /** عدد أصول المشروع، وعدد ما حُدّد منها «التقييم مكتمل» في «تقييم الأصول». */
  picAssetCount?: number;
  valuedAssetCount?: number;
  valuationAccountImageCount?: number;
  clientDocumentImageCount?: number;
  sceCertificateImageCount?: number;
};

/**
 * نسبة التقدّم = الخطوات المكتملة من تبويبات المشروع الخمسة بالترتيب:
 * بيانات التقرير، الأصول، تقييم الأصول، المرفقات، التقرير النهائي.
 * (نفس منطق `computeCompletedSimpleReportSteps` في الواجهة.)
 */
export function computeMvProjectProgressPct(input: MvProjectProgressInput): number {
  let completed = 0;
  const assetCount = input.picAssetCount ?? 0;

  if (isSimpleReportDataStepComplete(input.reportData)) completed += 1;
  if ((input.assetImageCount ?? 0) > 0) completed += 1;
  if (assetCount > 0 && (input.valuedAssetCount ?? 0) >= assetCount) completed += 1;
  if (
    (input.clientDocumentImageCount ?? 0) > 0 ||
    (input.sceCertificateImageCount ?? 0) > 0 ||
    (input.valuationAccountImageCount ?? 0) > 0
  ) {
    completed += 1;
  }
  if (isReportPreviewStepComplete(input.reportData)) completed += 1;

  return Math.round((completed / SIMPLE_REPORT_STEP_COUNT) * 100);
}

export function countValuationAccountImages(workspace: unknown): number {
  if (!workspace || typeof workspace !== "object") return 0;
  const images = (workspace as { images?: unknown }).images;
  if (!Array.isArray(images)) return 0;
  return images.length;
}

export function countClientDocumentImages(workspace: unknown): number {
  return countValuationAccountImages(workspace);
}
