import assert from "node:assert/strict";
import test from "node:test";
import { buildTaqeemPackage, taqeemListSummary, type TaqeemPackageInput } from "../src/machine-valuation/taqeem/taqeem-package";
import { approvePdf, asset, codes, completeInput, marketVal } from "./taqeem-fixtures";

const status = (input: TaqeemPackageInput) => buildTaqeemPackage(input).package.status;

test("a complete project has no blockers and the documented shape", () => {
  const { package: pack } = buildTaqeemPackage(completeInput());
  assert.deepEqual(pack.issues, []);
  assert.equal(pack.status, "eligible");
  assert.deepEqual(pack.report, {
    reportNumber: "PO26000100", reportType: "سردي (شامل)", clientName: "شركة المثال للنقل", purpose: "البيع",
    basis: "القيمة السوقية", premise: "أعلى وأفضل استخدام", inspectionDate: "2026-12-01", valuationDate: "2026-12-05",
    issueDate: "2026-12-10", overallDescription: "أسطول نقل ومعدات",
  });
  assert.deepEqual(pack.assets[0], {
    assetId: "a1", no: 1, name: "شاحنة نقل ثقيل", sector: "المواصلات", partialDescription: "رأس تريلا، 440 حصان",
    siteScope: "خارج الموقع", manufacturer: "مرسيدس-بنز", model: "Actros 3344", year: 2019, origin: "ألمانيا",
    location: "الرياض", condition: "جيد جداً", approach: "السوق", method: "طريقة المعاملات المقارنة",
    unitValue: 285000, quantity: 1, value: 285000, weight: 1, finalOpinion: 285000,
  });
  assert.deepEqual(pack.totals, { assetCount: 1, sum: 285000, finalValue: 285000 });
  assert.deepEqual(Object.keys(pack), [
    "schemaVersion", "project", "status", "contentHash", "report", "participants", "assets", "totals", "reportPdf",
    "issues", "submission",
  ]);
});

test("each report blocker appears on its own", () => {
  const fields: Record<string, string> = {
    reportTypeLabel: "reportType", clientName: "clientName", valuationPurpose: "purpose", valuationBasis: "basis",
    valuePremise: "premise", inspectionDate: "inspectionDate", valuationDate: "valuationDate",
    reportIssueDate: "issueDate", assetSubjectDescription: "overallDescription",
  };
  for (const [key, field] of Object.entries(fields)) {
    const input = completeInput();
    input.project.reportData![key] = "";
    approvePdf(input);
    const issues = buildTaqeemPackage(input).package.issues.filter((issue) => issue.level === "blocker");
    assert.deepEqual(issues.map((issue) => [issue.code, issue.field]), [["report_field_missing", field]], key);
  }
  const noReference = completeInput();
  noReference.project.referenceNumber = null;
  approvePdf(noReference);
  assert.deepEqual(codes(noReference), ["report_field_missing"]);

  const unmapped = completeInput();
  unmapped.project.reportData!.valuationBasis = "القيمة السوقية العادلة";
  approvePdf(unmapped);
  const [issue] = buildTaqeemPackage(unmapped).package.issues;
  assert.equal(issue!.code, "report_value_unmapped");
  assert.match(issue!.message, /القيمة السوقية العادلة/);

  const badDate = completeInput();
  badDate.project.reportData!.valuationDate = "2026-02-31";
  approvePdf(badDate);
  assert.ok(codes(badDate).includes("report_date_invalid"));
});

test("report reference wins over the project serial", () => {
  const input = completeInput();
  input.project.reportData!.reportReference = "R-9";
  assert.equal(buildTaqeemPackage(input).package.report.reportNumber, "R-9");
});

test("each participant blocker appears on its own", () => {
  const change = (mutate: (input: TaqeemPackageInput) => void) => {
    const input = completeInput();
    input.team = structuredClone(input.team);
    mutate(input);
    approvePdf(input);
    return codes(input);
  };
  const rows = (input: TaqeemPackageInput) => input.project.taqeem!.participants!;
  assert.deepEqual(change((input) => { input.project.taqeem!.participants = undefined; }), ["participants_not_saved"]);
  assert.deepEqual(change((input) => { input.team[1]!.membershipNo = ""; }), ["participant_membership_missing"]);
  assert.deepEqual(change((input) => { rows(input)[0]!.percentage = 49; }), ["percentage_total"]);
  assert.deepEqual(
    change((input) => { rows(input)[0]!.roles = rows(input)[0]!.roles.filter((role) => role !== "جمع وتحليل البيانات"); }),
    ["role_unassigned"],
  );
  assert.deepEqual(change((input) => { rows(input)[1]!.roles.push("اعتماد التقرير"); }), ["approval_not_manager"]);
  assert.deepEqual(change((input) => { input.team.splice(2, 1); }), ["participant_unknown"]);
  assert.deepEqual(
    change((input) => { rows(input)[0]!.roles.push("المعاينة"); rows(input)[2]!.roles = []; }),
    ["participant_without_role"],
  );
});

test("each asset blocker names the asset and the field", () => {
  const cases: Array<[Parameters<typeof asset>[1], Record<string, unknown> | undefined, string, string]> = [
    [{ name: "" }, undefined, "asset_name_missing", "name"],
    // بلا نوع ولا شيء يُقرَّب منه: اسم عام، بلا وصف، وتصنيف «أخرى».
    [{ name: "أصل 1", writtenDescription: "", assetType: "other", taqeem: { siteScope: "خارج الموقع" } }, undefined,
      "asset_sector_missing", "sector"],
    [{ brand: null }, undefined, "asset_manufacturer_missing", "manufacturer"],
    [{ brand: "غير محدد" }, undefined, "asset_manufacturer_missing", "manufacturer"],
    [{ model: "" }, undefined, "asset_model_missing", "model"],
    [{ manufactureYear: null }, undefined, "asset_year_missing", "year"],
    [{ manufactureYear: "19" }, undefined, "asset_year_invalid", "year"],
    [{ condition: null }, undefined, "asset_condition_missing", "condition"],
    [{ condition: "أخرى" }, undefined, "asset_condition_unmapped", "condition"],
    [{}, marketVal(300000, [-3, -2], { done: false }), "asset_valuation_incomplete", "done"],
  ];
  for (const [overrides, val, code, field] of cases) {
    const input = completeInput([asset("a1", overrides, val)]);
    const issues = buildTaqeemPackage(input).package.issues.filter((issue) => issue.level === "blocker");
    assert.deepEqual(issues.map((issue) => [issue.code, issue.field, issue.assetId]), [[code, field, "a1"]], code);
    assert.match(issues[0]!.message, /^الأصل رقم 1 \(/);
  }
  const missingValue = completeInput([asset("a1"), asset("a2", { name: "مولد كهربائي" }, marketVal(300000, [], { adoptId: null }))]);
  assert.deepEqual(codes(missingValue), ["asset_value_missing"]);
  assert.equal(buildTaqeemPackage(missingValue).package.assets[1]!.value, null);
  const zero = completeInput([asset("a1", { quantity: 0 })]);
  assert.deepEqual(codes(zero), ["asset_value_not_positive"]);
  const year = completeInput([asset("a1"), asset("a2"), asset("a3"), asset("a4", { name: "مولد كهربائي", manufactureYear: "" })]);
  assert.equal(buildTaqeemPackage(year).package.issues[0]!.message, "الأصل رقم 4 (مولد كهربائي): سنة الصنع مطلوبة");
  assert.ok(codes(completeInput([])).includes("no_assets"));
});

test("«غير محدد» only when the user turned it on", () => {
  const input = completeInput([asset("a1", {
    brand: "", model: "", taqeem: { sector: "المواصلات", brandUnavailable: true, modelUnavailable: true },
  })]);
  const row = buildTaqeemPackage(input).package.assets[0]!;
  assert.deepEqual([row.manufacturer, row.model], ["غير محدد", "غير محدد"]);
  assert.deepEqual(codes(input), []);
});

test("project defaults fill assets without their own value, ahead of a close sector", () => {
  const plain = { name: "أصل 1", writtenDescription: "", assetType: "other", taqeem: {} as never };
  const input = completeInput([
    asset("a1", plain),
    asset("a2"),
    asset("a3", { name: "مكيف سبليت", taqeem: {} as never }),
    asset("a4", { name: "مكيف سبليت", taqeem: { sector: "المياه" } }),
  ]);
  input.project.taqeem!.defaultSector = "أعمال البناء";
  input.project.taqeem!.defaultSiteScope = "داخل الموقع";
  const result = buildTaqeemPackage(input);
  assert.deepEqual(result.package.assets.map((row) => [row.sector, row.siteScope]), [
    ["أعمال البناء", "داخل الموقع"], ["المواصلات", "خارج الموقع"], ["أعمال البناء", "داخل الموقع"], ["المياه", "داخل الموقع"],
  ]);
  assert.deepEqual(result.assetDetails.map((row) => [row.sectorSource, row.sectorGuess?.value ?? null]), [
    ["project", null], ["asset", null], ["project", "الكهرباء"], ["asset", null],
  ], "the close sector is still offered as a suggestion when the project default is uploaded");
  assert.ok(!result.package.issues.some((issue) => issue.code === "asset_sector_approximated"),
    "no approximation warning when the sector comes from the project");
});

test("no own, default or close sector: the sector blocks and has no source", () => {
  const input = completeInput([asset("a1", { name: "أصل 1", writtenDescription: "", assetType: "other", taqeem: {} as never })]);
  const result = buildTaqeemPackage(input);
  assert.equal(result.assetDetails[0]!.sectorSource, null);
  assert.equal(result.package.assets[0]!.sector, null);
  assert.ok(result.package.issues.some((issue) => issue.code === "asset_sector_missing" && issue.level === "blocker"));
});

test("a sector or condition with no exact Qima value is approximated for upload only, with a warning", () => {
  const input = completeInput([
    asset("a1", { name: "سيارة تويوتا", condition: "سكراب", taqeem: { siteScope: "خارج الموقع" } }),
    asset("a2", { name: "مكيف", condition: "ردئ جدا", taqeem: { sector: "المياه", siteScope: "خارج الموقع" } }),
    asset("a3", { condition: "ضعيف" }),
  ]);
  const before = JSON.stringify(input.assets);
  const result = buildTaqeemPackage(input);
  assert.equal(JSON.stringify(input.assets), before, "the asset itself is never changed");
  assert.deepEqual(result.package.assets.map((row) => [row.sector, row.condition]), [
    ["المواصلات", "خردة"], ["المياه", "ضعيف"], ["المواصلات", "ضعيف"],
  ]);
  assert.deepEqual(result.assetDetails.map((row) => [row.sector, row.sectorGuess, row.conditionGuess, row.spark.condition]), [
    [null, { value: "المواصلات", source: "name", from: "سيارة" }, { value: "خردة", from: "سكراب" }, "سكراب"],
    ["المياه", null, { value: "ضعيف", from: "رديء" }, "ردئ جدا"],
    ["المواصلات", null, null, "ضعيف"],
  ]);
  assert.deepEqual(result.assetDetails.map((row) => row.sectorSource), ["guess", "asset", "asset"]);
  const warnings = result.package.issues.filter((issue) => issue.level === "warning");
  assert.deepEqual(warnings.map((issue) => [issue.code, issue.assetId, issue.field]), [
    ["asset_sector_approximated", "a1", "sector"],
    ["asset_condition_approximated", "a1", "condition"],
    ["asset_condition_approximated", "a2", "condition"],
  ]);
  assert.equal(warnings[0]!.message, "الأصل رقم 1 (سيارة تويوتا): نوع الأصل «المواصلات» مقارب من «سيارة»، راجعه");
  assert.equal(warnings[1]!.message, "الأصل رقم 1 (سيارة تويوتا): الحالة «سكراب» قُرّبت إلى «خردة»، راجعها");
  assert.equal(result.blockerCount, 0, "approximations never block the upload");
});

test("exclusion needs a written reason and leaves numbering and totals without the asset", () => {
  const excluded = asset("a1", { taqeem: { excluded: true, excludeReason: "مكرر" } });
  const result = buildTaqeemPackage(completeInput([excluded, asset("a2")]));
  assert.deepEqual(result.package.assets.map((row) => [row.assetId, row.no]), [["a2", 1]]);
  assert.equal(result.package.totals.sum, 285000);
  assert.equal(result.excludedAssets.length, 1);
  const noReason = buildTaqeemPackage(completeInput([asset("a1", { taqeem: { excluded: true, sector: "المواصلات" } })]));
  assert.equal(noReason.package.assets.length, 1);
});

test("final value mismatch beyond one riyal is a blocker", () => {
  const input = completeInput();
  input.project.reportData!.finalValue = 285001;
  approvePdf(input);
  assert.deepEqual(codes(input), []);
  input.project.reportData!.finalValue = 1469802;
  approvePdf(input);
  const [issue] = buildTaqeemPackage(input).package.issues;
  assert.equal(issue!.message, "القيمة النهائية 1,469,802 لا تساوي مجموع الأصول 285,000");
  input.project.reportData!.finalValue = null;
  approvePdf(input);
  assert.deepEqual(codes(input), ["final_value_missing"]);
});

test("report PDF must exist and match the current content", () => {
  const input = completeInput();
  input.reportPdfAvailable = false;
  assert.deepEqual(codes(input), ["report_pdf_missing"]);
  input.reportPdfAvailable = true;
  input.project.reportData!.clientName = "عميل آخر";
  assert.deepEqual(codes(input), ["report_pdf_outdated"]);
});

test("warnings never block", () => {
  const cost = { method: "cost", rcn: 10000, life: 10, done: true };
  const input = completeInput([asset("a1", {
    asset_location: null, isPresent: false, specs: { origin: "" }, taqeem: { sector: "المواصلات" },
  }, cost)]);
  input.project.reportData!.reportIssueDate = "2026-12-01";
  input.project.reportData!.assetSubjectDescription = "الات ومعدات واجهزة متنوعه";
  approvePdf(input);
  assert.deepEqual(codes(input), []);
  assert.deepEqual(new Set(codes(input, "warning")), new Set([
    "asset_location_missing", "asset_origin_missing", "asset_not_present", "asset_site_scope_missing",
    "issue_before_valuation", "overall_description_default",
  ]));
  input.currentYear = 2027;
  assert.ok(!codes(input, "warning").includes("asset_vyear_differs"), "the page uses the valuation-date year too");
  assert.equal(buildTaqeemPackage(input).package.assets[0]!.value, 3000, "still valued with the valuation-date year");
});

test("empty valuation year: no warning, Asset valuation uses the same valuation-date year", () => {
  const cost = { method: "cost", rcn: 10000, life: 10, done: true };
  const input = completeInput([asset("a1", { taqeem: { sector: "المواصلات" } }, cost)]);
  const valueYear = Number(input.project.reportData!.valuationDate!.slice(0, 4));
  for (const currentYear of [valueYear, valueYear + 1, valueYear + 5]) {
    input.currentYear = currentYear;
    assert.ok(!codes(input, "warning").includes("asset_vyear_differs"), `device year ${currentYear}`);
  }
  const value = buildTaqeemPackage(input).package.assets[0]!.value;
  input.currentYear = valueYear;
  assert.equal(buildTaqeemPackage(input).package.assets[0]!.value, value, "the device year never changes the value");
  input.project.reportData!.valuationDate = undefined;
  input.currentYear = valueYear + 1;
  assert.ok(!codes(input, "warning").includes("asset_vyear_differs"), "no valuation date: the current year on both sides");
});

test("ready becomes outdated after an asset value changes, and back when it returns", () => {
  const input = completeInput();
  const hash = buildTaqeemPackage(input).package.contentHash;
  input.project.taqeem!.ready = { contentHash: hash, at: new Date(), by: "m1" };
  assert.equal(status(input), "ready");
  const original = input.assets;
  input.assets = [asset("a1", {}, marketVal(310000, [-3, -2]))];
  assert.equal(status(input), "outdated");
  assert.notEqual(buildTaqeemPackage(input).package.contentHash, hash);
  input.assets = original;
  assert.equal(status(input), "ready");
  input.reportPdfAvailable = false;
  assert.equal(status(input), "outdated");
});

test("submission states follow the content they were made from", () => {
  const input = completeInput();
  const taqeem = input.project.taqeem!;
  const contentHash = buildTaqeemPackage(input).package.contentHash;
  taqeem.ready = { contentHash, at: new Date(), by: "m1" };
  for (const [stored, expected] of [["uploading", "uploading"], ["failed", "failed"], ["draft_created", "submitted"]] as const) {
    taqeem.submission = { status: stored, contentHash, at: new Date(), by: "m1" };
    assert.equal(status(input), expected);
  }
  input.project.reportData!.clientName = "عميل آخر";
  assert.equal(status(input), "outdated");
});

test("content hash ignores key order, technical dates and the PDF", () => {
  const input = completeInput();
  const hash = buildTaqeemPackage(input).package.contentHash;
  input.project.reportData = Object.fromEntries(Object.entries(input.project.reportData!).reverse());
  input.project.taqeem = { ...input.project.taqeem, reportPdf: undefined, lastCheck: undefined };
  input.currentYear = 2030;
  assert.equal(buildTaqeemPackage(input).package.contentHash, hash);
});

test("list summary uses stored fields only", () => {
  assert.equal(taqeemListSummary(undefined), null);
  assert.equal(taqeemListSummary({ defaultSector: "المياه" }), null);
  const at = new Date();
  const lastCheck = { eligible: true, blockerCount: 0, warningCount: 1, assetCount: 2, total: 5, contentHash: "h", at };
  assert.equal(taqeemListSummary({ lastCheck })!.status, "eligible");
  assert.equal(taqeemListSummary({ lastCheck: { ...lastCheck, eligible: false, blockerCount: 3 } })!.status, "incomplete");
  assert.equal(taqeemListSummary({ lastCheck, ready: { contentHash: "h", at, by: null } })!.status, "ready");
  assert.equal(taqeemListSummary({ lastCheck, ready: { contentHash: "old", at, by: null } })!.status, "outdated");
});

test("an asset with a quantity stays one row: full value, quantity in the description", () => {
  const input = completeInput([
    asset("a1"),
    asset("a2", { name: "مكيف سبليت", quantity: 3 }),
    asset("a3", { quantity: 2 }, marketVal(1000.5, [0.5], { rnd: false })),
    asset("a4", { quantity: 4, taqeem: { excluded: true, excludeReason: "مكرر" } }),
  ]);
  const result = buildTaqeemPackage(input);
  const { assets, totals, issues } = result.package;
  assert.deepEqual(issues, []);
  assert.deepEqual(assets.map((row) => [row.assetId, row.no, row.unitValue, row.quantity, row.value, row.finalOpinion]), [
    ["a1", 1, 285000, 1, 285000, 285000],
    ["a2", 2, 285000, 3, 285000 * 3, 285000 * 3],
    ["a3", 3, 1005.5, 2, 2011, 2011],
  ]);
  assert.deepEqual(assets.map((row) => row.partialDescription), [
    "رأس تريلا، 440 حصان", "رأس تريلا، 440 حصان، الكمية 3", "رأس تريلا، 440 حصان، الكمية 2",
  ]);
  assert.equal(assets[1]!.name, "مكيف سبليت");
  assert.deepEqual(totals, { assetCount: 3, sum: 285000 * 4 + 2011, finalValue: 285000 * 4 + 2011 });
  assert.deepEqual(result.excludedAssets.map((row) => [row.no, row.quantity, row.value]), [[0, 4, 285000 * 4]]);
  assert.equal(result.assetDetails[1]!.spark.quantity, 3, "the valuation page keeps the full quantity");
});


