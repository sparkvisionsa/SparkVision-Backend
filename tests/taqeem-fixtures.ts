import type { TaqeemPackageAssetInput, TaqeemPackageInput } from "../src/machine-valuation/taqeem/taqeem-package";
import { buildTaqeemPackage } from "../src/machine-valuation/taqeem/taqeem-package";
import { suggestParticipants, type TaqeemTeamMember } from "../src/machine-valuation/taqeem/taqeem-mapping";

export const CURRENT_YEAR = 2026;

export function marketVal(price: unknown, adjustments: unknown[] = [], extra: Record<string, unknown> = {}) {
  const ids = ["maker", "model", "year", "cond"];
  return {
    method: "market",
    done: true,
    adoptId: "c1",
    comps: [{ id: "c1", price, f: Object.fromEntries(adjustments.map((k, i) => [ids[i], { k }])) }],
    ...extra,
  };
}

export function asset(id: string, overrides: Record<string, unknown> = {}, val: Record<string, unknown> = marketVal(300000, [-3, -2])): TaqeemPackageAssetInput {
  const { specs, taqeem, ...root } = overrides as { specs?: Record<string, unknown>; taqeem?: never };
  return {
    assetId: id,
    subProjectId: id,
    name: "شاحنة نقل ثقيل",
    writtenDescription: "رأس تريلا",
    condition: "veryGood",
    quantity: 1,
    brand: "مرسيدس-بنز",
    model: "Actros 3344",
    manufactureYear: 2019,
    asset_location: "الرياض",
    assetType: "vehicles",
    isPresent: true,
    valuation: { v: 1, x: { specs: { power: "440 حصان", origin: "ألمانيا", ...(specs ?? {}) }, val } },
    taqeem: taqeem ?? { sector: "المواصلات", siteScope: "خارج الموقع" },
    ...root,
  };
}

export const team: TaqeemTeamMember[] = [
  { memberId: "m1", name: "مدير الشركة", membershipNo: "1210000001", jobTitle: "", reportRole: "", isManager: true },
  { memberId: "m2", name: "معد التقرير", membershipNo: "1210000002", jobTitle: "", reportRole: "إعداد التقرير", isManager: false },
  { memberId: "m3", name: "المعاين", membershipNo: "1210000003", jobTitle: "", reportRole: "المعاينة", isManager: false },
];

/** مشروع مكتمل بلا أي معوقات، ومعه ملف PDF معتمد بنفس البصمة. */
export function completeInput(assets: TaqeemPackageAssetInput[] = [asset("a1")]): TaqeemPackageInput {
  const input: TaqeemPackageInput = {
    project: {
      id: "p1",
      name: "تقييم أسطول نقل",
      referenceNumber: "PO26000100",
      reportData: {
        reportTypeLabel: "تقرير مفصل",
        clientName: "شركة المثال للنقل",
        valuationPurpose: "Sale",
        valuationBasis: "Market value",
        valuePremise: "Highest and best use",
        inspectionDate: "2026-12-01",
        valuationDate: "2026-12-05",
        reportIssueDate: "2026-12-10",
        assetSubjectDescription: "أسطول نقل ومعدات",
      },
      taqeem: { participants: suggestParticipants(team) },
    },
    assets,
    team,
    reportPdfAvailable: true,
    currentYear: CURRENT_YEAR,
  };
  input.project.reportData!.finalValue = buildTaqeemPackage(input).package.totals.sum;
  approvePdf(input);
  return input;
}

export function approvePdf(input: TaqeemPackageInput) {
  input.project.taqeem = {
    ...input.project.taqeem,
    reportPdf: {
      fileId: "f1", name: "report.pdf", size: 10, sha256: "x", at: new Date(), by: "m1",
      contentHash: buildTaqeemPackage(input).package.contentHash,
    },
  };
}

export const codes = (input: TaqeemPackageInput, level: "blocker" | "warning" = "blocker") =>
  buildTaqeemPackage(input).package.issues.filter((issue) => issue.level === level).map((issue) => issue.code);
