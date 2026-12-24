import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { Readable } from "node:stream";
import { after, before, test } from "node:test";
import ExcelJS from "exceljs";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { ObjectId, type Db } from "mongodb";
import { PDFDocument } from "pdf-lib";
import { MachineValuationService } from "../src/machine-valuation/machine-valuation.service";
import { loadTaqeemTeam } from "../src/machine-valuation/taqeem/taqeem-team";
import { TAQEEM_REPORT_PDF_MAX_BYTES, TaqeemService } from "../src/machine-valuation/taqeem/taqeem.service";
import { TAQEEM_REPORT_PDF_CHUNK_BYTES, TaqeemReportPdfUploadsService } from "../src/machine-valuation/taqeem/taqeem-report-pdf-uploads.service";
import type { MvAccessContext } from "../src/machine-valuation/types";
import { permissionRequirementForRequest } from "../src/permissions/permissions.guard";
import { getMongoDb } from "../src/server/mongodb";
import { marketVal } from "./taqeem-fixtures";

/** قاعدة بيانات في الذاكرة فقط: لا يلمس هذا الاختبار أي بيانات حقيقية. */
let mongo: MongoMemoryServer;
let db: Db;
let mv: MachineValuationService;
let taqeem: TaqeemService;

const companyId = new ObjectId();
const otherCompanyId = new ObjectId();
const managerId = new ObjectId();
const preparerId = new ObjectId();
const inspectorId = new ObjectId();
const ctx: MvAccessContext = {
  userId: managerId.toString(), companyId: companyId.toString(), isSuperAdmin: false, userRole: "admin",
};
const stranger: MvAccessContext = { ...ctx, userId: new ObjectId().toString(), companyId: otherCompanyId.toString() };

before(async () => {
  mongo = await MongoMemoryServer.create();
  process.env.MONGO_URL_SCRAPPING = mongo.getUri();
  process.env.MONGO_DBNAME_SCRAPPING = "taqeem-test";
  db = await getMongoDb();
  mv = new MachineValuationService({ isReady: () => false } as never);
  taqeem = new TaqeemService(mv);
  await db.collection("companies").insertOne({
    _id: companyId, name: "شركة", adminUserId: managerId, valueTechProductIds: ["machine-valuation", "real-estate-valuation"],
  });
  await db.collection("users").insertMany([
    { _id: managerId, username: "manager", valuationReportDisplayName: "مدير الشركة", valuationReportMembershipNo: "1210000001" },
    { _id: preparerId, username: "0500000000", valuationReportDisplayName: "معد التقرير", valuationReportMembershipNo: "1210000002" },
    { _id: inspectorId, username: "inspector", valuationReportDisplayName: "المعاين", valuationReportMembershipNo: "1210000003" },
  ]);
  await db.collection("user_company_memberships").insertMany([
    { userId: managerId, companyId, role: "company_admin" },
    { userId: preparerId, companyId, role: "member" },
    { userId: inspectorId, companyId, role: "member", productIds: ["machine-valuation"] },
  ]);
});

after(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

async function seedProject(assetCount = 2, overrides: Record<string, unknown> = {}) {
  const projectId = new ObjectId();
  const photos = new ObjectId();
  const city = new ObjectId();
  const now = new Date(Date.now() - 60_000);
  await db.collection("mv_projects").insertOne({
    _id: projectId, name: "تقييم أسطول نقل", companyId, userId: managerId, createdAt: now, updatedAt: now, displayNumber: 1,
    referenceNumber: "PO26000100",
    reportData: {
      reportTypeLabel: "تقرير مفصل", clientName: "شركة المثال", valuationPurpose: "البيع", valuationBasis: "القيمة السوقية",
      valuePremise: "الاستخدام الأعلى والأفضل", inspectionDate: "2026-12-01", valuationDate: "2026-12-05",
      reportIssueDate: "2026-12-10", assetSubjectDescription: "أسطول نقل", finalValue: 285000 * assetCount,
      finalValueWords: "قديم", reportPresentationDraft: false, notTouched: "keep",
      valuationTeam: [
        { id: preparerId.toString(), name: "معد التقرير", role: "إعداد التقرير" },
        { id: inspectorId.toString(), name: "المعاين", role: "المعاينة" },
        { id: new ObjectId().toString(), name: "موظف سابق", role: "المعاينة" },
      ],
    },
    ...overrides,
  });
  await db.collection("items").insertMany([
    { _id: photos, projectId, parent: null, name: "2.صور المعاينة", createdAt: now, updatedAt: now },
    { _id: city, projectId, parent: photos, name: "الرياض", createdAt: now, updatedAt: now },
  ]);
  const ids = Array.from({ length: assetCount }, () => new ObjectId());
  if (ids.length) await db.collection("assets").insertMany(ids.map((_id, index) => ({
    _id, projectId, parent: city, isAssetFolder: true, name: `${index + 1}. شاحنة`, lable: `${index + 1}. شاحنة`,
    assetType: "vehicles", brand: "مرسيدس-بنز", model: "Actros", manufactureYear: 2019, quantity: 1, condition: "veryGood",
    asset_location: "الرياض", writtenDescription: "رأس تريلا", isPresent: true, createdAt: now, updatedAt: now,
    images: [{ url: "https://x/y.jpg" }],
    valuation: { v: 1, x: { specs: { origin: "ألمانيا", power: "440 حصان" }, notes2: "keep", val: marketVal(300000, [-3, -2]) } },
    taqeem: { sector: "المواصلات", siteScope: "خارج الموقع" },
  })));
  return { id: projectId.toString(), projectId, assetIds: ids.map(String) };
}

const pdfFile = async (name = "التقرير النهائي.pdf", buffer?: Buffer) => {
  const pdf = await PDFDocument.create();
  pdf.addPage();
  return {
    originalname: name, mimetype: "application/pdf", buffer: buffer ?? Buffer.from(await pdf.save()),
  } as Express.Multer.File;
};

const project = (id: ObjectId) => db.collection("mv_projects").findOne({ _id: id });
const blockers = (pack: { issues: Array<{ level: string; code: string }> }) =>
  pack.issues.filter((issue) => issue.level === "blocker").map((issue) => issue.code);
const rejects = (promise: Promise<unknown>, status: number, code?: string) =>
  assert.rejects(promise, (error: { getStatus?: () => number; getResponse?: () => { error?: string } }) => {
    assert.equal(error.getStatus?.(), status, String(error));
    if (code) assert.equal(error.getResponse?.().error, code);
    return true;
  });

async function makeReady(id: string) {
  const screen = await taqeem.getScreen(id, ctx);
  await taqeem.patchSettings(id, ctx, { participants: screen.screen.suggestedParticipants });
  await taqeem.approveReportPdf(id, ctx, await pdfFile(), { ageMs: "0" });
  return taqeem.markReady(id, ctx, {});
}

test("full path: suggestion → participants → PDF → ready → outdated → cancel", async () => {
  const { id, projectId, assetIds } = await seedProject();
  const first = await taqeem.getScreen(id, ctx);
  assert.deepEqual(blockers(first), ["participants_not_saved", "report_pdf_missing"]);
  assert.equal(first.status, "incomplete");
  assert.deepEqual(first.screen.team.map((row) => row.name), ["مدير الشركة", "معد التقرير", "المعاين"]);
  assert.deepEqual(first.screen.suggestedParticipants.map((row) => row.percentage), [50, 50, 0]);
  await rejects(taqeem.markReady(id, ctx, {}), 409, "not_eligible");
  assert.equal((await project(projectId))!.taqeem.ready, undefined);

  const ready = await makeReady(id);
  assert.equal(ready.status, "ready");
  assert.equal(ready.screen.ready!.by, "مدير الشركة");
  assert.deepEqual(ready.reportPdf, {
    available: true, name: "التقرير النهائي.pdf", url: `/api/mv/projects/${id}/taqeem/report-pdf`,
  });

  const stored = (await project(projectId))!;
  assert.equal(stored.reportData.notTouched, "keep", "report data is untouched");
  assert.equal(stored.taqeem.lastCheck.contentHash, ready.contentHash);
  const row = (await mv.listProjects(ctx)).find((item) => item._id === id)!;
  assert.equal(row.taqeem!.status, "ready");
  assert.deepEqual((await taqeem.listProjects(ctx, {})).items.map((item) => [item.id, item.status]), [[id, "ready"]]);

  await db.collection("assets").updateOne(
    { _id: new ObjectId(assetIds[0]!) }, { $set: { "valuation.x.val.comps.0.price": 310000 } },
  );
  const changed = await taqeem.getPackage(id, ctx);
  assert.equal(changed.status, "outdated");
  assert.ok(blockers(changed).includes("report_pdf_outdated"));
  assert.ok(blockers(changed).includes("final_value_mismatch"));
  assert.equal((await mv.listProjects(ctx)).find((item) => item._id === id)!.taqeem!.status, "outdated");

  const cancelled = await taqeem.cancelReady(id, ctx);
  assert.equal(cancelled.status, "incomplete");
  assert.equal(cancelled.screen.ready, null);
});

test("another company never sees or changes the project", async () => {
  const { id, assetIds, projectId } = await seedProject(1);
  const before = JSON.stringify(await project(projectId));
  await rejects(taqeem.getPackage(id, stranger), 404);
  await rejects(taqeem.getScreen(id, stranger), 404);
  await rejects(taqeem.patchSettings(id, stranger, { defaultSector: "المياه" }), 404);
  await rejects(taqeem.patchAssets(id, stranger, { assetIds, set: { sector: "المياه" } }), 404);
  await rejects(taqeem.markReady(id, stranger, {}), 404);
  await rejects(taqeem.cancelReady(id, stranger), 404);
  await rejects(taqeem.excel(id, stranger, "full"), 404);
  await rejects(taqeem.approveReportPdf(id, stranger, await pdfFile(), {}), 404);
  await rejects(taqeem.downloadReportPdf(id, stranger), 404);
  await rejects(taqeem.patchSubmission(id, stranger, { status: "failed", contentHash: "a".repeat(64) }), 404);
  assert.equal((await taqeem.listProjects(stranger, { scope: "all" })).total, 0);
  await rejects(taqeem.listProjects({ ...ctx, companyId: null }, { scope: "all" }), 403);
  assert.equal(JSON.stringify(await project(projectId)), before);

  // أصل من مشروع آخر لا يُعدَّل حتى لمستخدم له صلاحية على المشروع المطلوب.
  const other = await seedProject(1);
  await rejects(taqeem.patchAssets(id, ctx, { assetIds: other.assetIds, set: { sector: "المياه" } }), 404);
});

test("every Taqeem route has an explicit permission", () => {
  const grant = (method: string, path: string) => {
    const requirement = permissionRequirementForRequest({ method, path, query: {}, body: {} } as never);
    return requirement && "grant" in requirement ? requirement.grant : requirement;
  };
  const base = "/api/mv/projects/665f00000000000000000001/taqeem";
  const expected: Array<[string, string, string]> = [
    ["GET", "/api/mv/taqeem/projects", "reports.access"],
    ["GET", base, "reports.access"],
    ["PATCH", base, "project_workflow.edit"],
    ["PATCH", `${base}/assets`, "project_workflow.edit"],
    ["POST", `${base}/ready`, "reports.generate"],
    ["DELETE", `${base}/ready`, "reports.generate"],
    ["GET", `${base}/excel`, "reports.download"],
    ["POST", `${base}/report-pdf`, "reports.generate"],
    ["GET", `${base}/report-pdf`, "reports.download"],
    ["POST", `${base}/report-pdf/uploads`, "reports.generate"],
    ["PATCH", `${base}/report-pdf/uploads/0b8f4a2e-1c3d-4e5f-8a9b-0c1d2e3f4a5b`, "reports.generate"],
    ["POST", `${base}/report-pdf/uploads/0b8f4a2e-1c3d-4e5f-8a9b-0c1d2e3f4a5b/complete`, "reports.generate"],
    ["DELETE", `${base}/report-pdf/uploads/0b8f4a2e-1c3d-4e5f-8a9b-0c1d2e3f4a5b`, "reports.generate"],
    ["PATCH", `${base}/submission`, "reports.edit"],
    ["PATCH", `${base}/`, "project_workflow.edit"],
    ["GET", "/api/mv/projects/665f00000000000000000001/final-value", "projects.access"],
    ["PATCH", "/api/mv/projects/665f00000000000000000001/final-value", "project_workflow.edit"],
  ];
  for (const [method, path, value] of expected) assert.equal(grant(method, path), value, `${method} ${path}`);
  // المسارات القديمة كما كانت.
  assert.equal(grant("GET", "/api/mv/projects"), "projects.access");
  assert.equal(grant("PATCH", "/api/mv/projects/665f00000000000000000001/subprojects/1"), "asset_data.edit");
  assert.equal(grant("POST", "/api/mv/projects/665f00000000000000000001/word-template/merge"), "reports.generate");
});

test("asset edits land in the original fields without losing the valuation", async () => {
  const { id, assetIds } = await seedProject();
  const [assetId] = assetIds as [string];
  const original = (await db.collection("assets").findOne({ _id: new ObjectId(assetId) }))!;
  assert.equal(TaqeemService.touchesCoreFields({ set: { year: "2020" } }), true);
  assert.equal(TaqeemService.touchesCoreFields({ set: { sector: "المياه" } }), false);

  const result = await taqeem.patchAssets(id, ctx, {
    assetIds: [assetId],
    set: { name: "شاحنة معدلة", manufacturer: "فولفو", model: "FH", year: "٢٠٢٠", origin: "السويد", location: "جدة", condition: "ضعيف", description: "وصف" },
  });
  assert.equal(result.assets.length, 1, "only the changed rows come back");
  const { partialDescription, ...row } = result.assets[0]!;
  assert.equal(partialDescription, "وصف، 440 حصان");
  assert.deepEqual(
    [row.name, row.manufacturer, row.model, row.year, row.origin, row.location, row.condition, row.value],
    ["شاحنة معدلة", "فولفو", "FH", 2020, "السويد", "جدة", "ضعيف", 285000],
  );
  const stored = (await db.collection("assets").findOne({ _id: new ObjectId(assetId) }))!;
  assert.deepEqual(
    [stored.name, stored.lable, stored.brand, stored.model, String(stored.manufactureYear), stored.asset_location, stored.condition],
    ["شاحنة معدلة", "1. شاحنة", "فولفو", "FH", "2020", "جدة", "رديء"],
  );
  assert.deepEqual(stored.valuation.x.val, original.valuation.x.val);
  assert.equal(stored.valuation.x.notes2, "keep");
  assert.deepEqual(stored.valuation.x.specs, {
    origin: "السويد", power: "440 حصان", maker: "فولفو", model: "FH", year: "2020", loc: "جدة",
  });
  assert.deepEqual(stored.images, original.images);

  const bulk = await taqeem.patchAssets(id, ctx, { assetIds, set: { sector: "أعمال البناء", siteScope: null, brandUnavailable: true } });
  assert.deepEqual(bulk.assets.map((item) => [item.sector, item.siteScope]), [["أعمال البناء", null], ["أعمال البناء", null]]);
  assert.equal(bulk.assets.find((item) => item.assetId === assetId)!.manufacturer, "فولفو", "a real brand always wins over the flag");

  await rejects(taqeem.patchAssets(id, ctx, { assetIds, set: { name: "x" } }), 400);
  await rejects(taqeem.patchAssets(id, ctx, { assetIds, set: { sector: "قطاع وهمي" } }), 400);
  await rejects(taqeem.patchAssets(id, ctx, { assetIds: [assetId], set: { year: "20" } }), 400);
  await rejects(taqeem.patchAssets(id, ctx, { assetIds: [assetId], set: { valuation: {} } }), 400);
  await rejects(taqeem.patchAssets(id, ctx, { assetIds: [assetId], set: { excluded: true } }), 400);
  const excluded = await taqeem.patchAssets(id, ctx, { assetIds: [assetId], set: { excluded: true, excludeReason: "مكرر" } });
  assert.deepEqual([excluded.assets.length, excluded.screen.excludedAssets.length, excluded.totals.assetCount], [0, 1, 1]);
  const back = await taqeem.patchAssets(id, ctx, { assetIds: [assetId], set: { excluded: false } });
  assert.equal(back.totals.assetCount, 2);
});

test("origin is kept for an asset that was never opened in the valuation page", async () => {
  const { id, assetIds } = await seedProject(3);
  const [none, nullValue, noSpecs] = assetIds.map((value) => new ObjectId(value)) as [ObjectId, ObjectId, ObjectId];
  const assets = db.collection("assets");
  await assets.updateOne({ _id: none }, { $unset: { valuation: "" } });
  await assets.updateOne({ _id: nullValue }, { $set: { valuation: null } });
  await assets.updateOne({ _id: noSpecs }, { $unset: { "valuation.x.specs": "" } });
  for (const assetId of assetIds) {
    const { assets: [row] } = await taqeem.patchAssets(id, ctx, { assetIds: [assetId], set: { origin: "اليابان" } });
    assert.equal(row!.origin, "اليابان");
  }
  assert.equal((await assets.findOne({ _id: noSpecs }))!.valuation.x.val.method, "market");
});

test("project settings save only their own fields", async () => {
  const { id, projectId } = await seedProject();
  await taqeem.patchSettings(id, ctx, { defaultSector: "التعدين" });
  const after = await taqeem.patchSettings(id, ctx, { defaultSiteScope: "داخل الموقع" });
  assert.deepEqual(after.screen.settings, { defaultSector: "التعدين", defaultSiteScope: "داخل الموقع" });
  const cleared = await taqeem.patchSettings(id, ctx, { defaultSector: null });
  assert.equal(cleared.screen.settings.defaultSector, null);
  assert.equal(cleared.screen.settings.defaultSiteScope, "داخل الموقع");
  await rejects(taqeem.patchSettings(id, ctx, { defaultSector: "أي شيء" }), 400);
  await rejects(taqeem.patchSettings(id, ctx, { companyId: "x" }), 400);
  await rejects(taqeem.patchSettings(id, ctx, {}), 400);
  const roles = ["اعتماد التقرير"];
  await rejects(taqeem.patchSettings(id, ctx, { participants: [{ memberId: preparerId.toString(), roles, percentage: 100 }] }), 400);
  await rejects(taqeem.patchSettings(id, ctx, { participants: [{ memberId: new ObjectId().toString(), roles: [], percentage: 0 }] }), 400);
  await rejects(taqeem.patchSettings(id, ctx, {
    participants: [
      { memberId: preparerId.toString(), roles: [], percentage: 60 },
      { memberId: inspectorId.toString(), roles: [], percentage: 40.01 },
    ],
  }), 400);
  await rejects(taqeem.patchSettings(id, ctx, {
    participants: [
      { memberId: preparerId.toString(), roles: [], percentage: 60 },
      { memberId: inspectorId.toString(), roles: [], percentage: 39.99 },
    ],
  }), 400);
  await rejects(taqeem.patchSettings(id, ctx, { participants: [] }), 400);
  assert.equal((await project(projectId))!.taqeem.participants, undefined);
});

test("adopting the assets total needs the total the user confirmed", async () => {
  const { id, projectId } = await seedProject();
  await db.collection("mv_projects").updateOne({ _id: projectId }, { $set: { "reportData.finalValue": 1469802 } });
  await rejects(taqeem.patchSettings(id, ctx, { adoptAssetsTotal: { expectedTotal: 1 } }), 409, "total_changed");
  await rejects(taqeem.patchSettings(id, ctx, { adoptAssetsTotal: {} }), 409, "total_changed");
  const result = await taqeem.patchSettings(id, ctx, { adoptAssetsTotal: { expectedTotal: 570000 } });
  assert.equal(result.totals.finalValue, 570000);
  const stored = (await project(projectId))!.reportData;
  assert.deepEqual([stored.finalValue, stored.finalValueWords], [570000, "خمسمائة وسبعون ألف ريال سعودي لا غير"]);
  assert.equal(stored.clientName, "شركة المثال");
});

test("report PDF: a draft report can be approved; fake, stale and undated files are refused; a replaced version is deleted", async () => {
  const { id, projectId } = await seedProject();
  // بلا قيمة محفوظة = وضع «المسودة». الفحوص كلها تجري فيه: المسودة لا تمنع الاعتماد، والملفات السيئة تبقى مرفوضة.
  await db.collection("mv_projects").updateOne({ _id: projectId }, { $unset: { "reportData.reportPresentationDraft": "" } });
  assert.equal((await taqeem.getScreen(id, ctx)).screen.reportDraft, true);
  await rejects(taqeem.approveReportPdf(id, ctx, undefined, {}), 400);
  await rejects(taqeem.approveReportPdf(id, ctx, await pdfFile("a.pdf", Buffer.from("not a pdf")), {}), 400);
  await rejects(taqeem.approveReportPdf(id, ctx, await pdfFile("a.pdf", Buffer.from("%PDF-1.7 broken")), {}), 400);
  await rejects(taqeem.approveReportPdf(id, ctx, await pdfFile(), { ageMs: "600000" }), 409, "report_outdated");
  await rejects(taqeem.approveReportPdf(id, ctx, await pdfFile(), { capturedAt: String(Date.now() - 600_000) }), 409, "report_outdated");
  // بلا ‎ageMs‎ ولا ‎capturedAt‎: لا يُعرف متى أُنتج الملف
  await rejects(taqeem.approveReportPdf(id, ctx, await pdfFile(), {}), 400);
  await rejects(taqeem.approveReportPdf(id, ctx, await pdfFile(), { ageMs: "" }), 400);
  await rejects(taqeem.approveReportPdf(id, ctx, await pdfFile(), { ageMs: "-5" }), 400);
  await rejects(taqeem.downloadReportPdf(id, ctx), 404);

  const file = await pdfFile();
  await taqeem.approveReportPdf(id, ctx, file, { ageMs: "0" });
  const firstId = (await project(projectId))!.taqeem.reportPdf.fileId;
  const download = await taqeem.downloadReportPdf(id, ctx);
  const chunks: Buffer[] = [];
  for await (const chunk of download.stream as AsyncIterable<Buffer>) chunks.push(chunk);
  assert.ok(Buffer.concat(chunks).equals(file.buffer));

  // المسودة المفعّلة صراحة من الشاشة لا تمنع الاعتماد أيضًا
  await taqeem.patchSettings(id, ctx, { reportDraft: true });
  assert.equal((await project(projectId))!.reportData.reportPresentationDraft, true);
  await taqeem.approveReportPdf(id, ctx, await pdfFile("v2.pdf"), { capturedAt: String(Date.now()) });
  const files = await db.collection("mv_files.files").find({ "metadata.projectId": projectId }).toArray();
  // الجديدة محفوظة ومعتمدة، والسابقة حُذفت من التخزين (وثيقتها وأجزاؤها)
  assert.equal(files.length, 1);
  assert.notEqual(String(files[0]!._id), firstId);
  assert.equal(String(files[0]!._id), (await project(projectId))!.taqeem.reportPdf.fileId);
  assert.equal(await db.collection("mv_files.chunks").countDocuments({ files_id: new ObjectId(firstId) }), 0);

  await mv.deleteProjectFile(id, (await project(projectId))!.taqeem.reportPdf.fileId, ctx);
  const pack = await taqeem.getPackage(id, ctx);
  assert.equal(pack.reportPdf.available, false);
  assert.ok(blockers(pack).includes("report_pdf_missing"));
});

test("report PDF: company report settings or signatories changed after the file was made are refused", async () => {
  // المشروع وأصوله آخر تعديل لها قبل دقيقة، والملف أُنشئ قبل ‎30‎ ثانية
  const { id } = await seedProject();
  const companies = db.collection("companies");
  try {
    await companies.updateOne({ _id: companyId }, { $set: { reportSettingsUpdatedAt: new Date(Date.now() - 10_000) } });
    await rejects(taqeem.approveReportPdf(id, ctx, await pdfFile(), { ageMs: "30000" }), 409, "report_outdated");
    await companies.updateOne({ _id: companyId }, { $set: { reportSettingsUpdatedAt: new Date(Date.now() - 120_000) } });
    await taqeem.approveReportPdf(id, ctx, await pdfFile(), { ageMs: "30000" });
  } finally {
    await companies.updateOne({ _id: companyId }, { $unset: { reportSettingsUpdatedAt: "" } });
  }
});

/** جزء رفع كما يصل من المتصفح: جسم خام ورأسا الموضع والطول. */
const uploadPart = (bytes: Buffer, offset: number, length = bytes.length) =>
  Object.assign(Readable.from([bytes]), {
    headers: { "x-upload-offset": String(offset), "x-upload-length": String(length) },
  }) as unknown as import("express").Request;

/** PDF صالح أكبر من جزأين (ملف مرفق عشوائي لا يُضغط). */
async function bigPdf(extraBytes = TAQEEM_REPORT_PDF_CHUNK_BYTES + 512 * 1024) {
  const pdf = await PDFDocument.create();
  pdf.addPage();
  await pdf.attach(randomBytes(extraBytes), "pad.bin", { mimeType: "application/octet-stream" });
  return Buffer.from(await pdf.save());
}

async function uploadAll(uploads: TaqeemReportPdfUploadsService, id: string, bytes: Buffer, who = ctx) {
  const { uploadId, chunkSize } = await uploads.begin(id, who, { name: "تقرير كبير.pdf", size: bytes.length });
  assert.equal(chunkSize, TAQEEM_REPORT_PDF_CHUNK_BYTES);
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const part = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
    assert.deepEqual(await uploads.append(id, who, uploadId, uploadPart(part, offset)), { offset: offset + part.length });
  }
  return uploadId;
}

const uploadPath = (uploads: TaqeemReportPdfUploadsService, uploadId: string) =>
  (uploads as unknown as { uploads: Map<string, { path: string }> }).uploads.get(uploadId)?.path;

/** كل خدمة رفع في الاختبارات تُغلق في النهاية (كإيقاف الخادم) فلا تبقى ملفات مؤقتة. */
const openedUploads: TaqeemReportPdfUploadsService[] = [];
const newUploads = () => {
  const uploads = new TaqeemReportPdfUploadsService(taqeem);
  openedUploads.push(uploads);
  return uploads;
};
after(async () => {
  for (const uploads of openedUploads) await uploads.onModuleDestroy();
});

test("report PDF in parts: begin, parts in order, complete approves the same file as the single-file route", async () => {
  const { id, projectId } = await seedProject();
  const uploads = newUploads();
  const bytes = await bigPdf();
  assert.ok(bytes.length > TAQEEM_REPORT_PDF_CHUNK_BYTES, "needs more than one part");
  const uploadId = await uploadAll(uploads, id, bytes);
  const path = uploadPath(uploads, uploadId)!;
  assert.ok(existsSync(path));
  const screen = await uploads.complete(id, ctx, uploadId, { ageMs: "0" });
  assert.equal(screen.screen.reportPdf?.size, bytes.length);
  assert.equal(existsSync(path), false, "temporary file removed");
  const saved = (await project(projectId))!.taqeem.reportPdf;
  assert.equal(saved.size, bytes.length);
  assert.equal(saved.sha256, createHash("sha256").update(bytes).digest("hex"));
  assert.equal(saved.name, "تقرير كبير.pdf");
  const download = await taqeem.downloadReportPdf(id, ctx);
  const chunks: Buffer[] = [];
  for await (const chunk of download.stream as AsyncIterable<Buffer>) chunks.push(chunk);
  assert.ok(Buffer.concat(chunks).equals(bytes));
  // الجلسة انتهت بالإكمال
  await rejects(uploads.complete(id, ctx, uploadId, { ageMs: "0" }), 400);
});

test("report PDF in parts: wrong order, sizes over the limit and broken parts are refused", async () => {
  const { id } = await seedProject();
  const uploads = newUploads();
  const bytes = await bigPdf();
  const { uploadId } = await uploads.begin(id, ctx, { name: "a.pdf", size: bytes.length });
  // جزء بترتيب غلط: مرفوض والجلسة باقية من حيث توقفت
  const second = bytes.subarray(TAQEEM_REPORT_PDF_CHUNK_BYTES, TAQEEM_REPORT_PDF_CHUNK_BYTES * 2);
  await rejects(uploads.append(id, ctx, uploadId, uploadPart(second, TAQEEM_REPORT_PDF_CHUNK_BYTES)), 400);
  const first = bytes.subarray(0, TAQEEM_REPORT_PDF_CHUNK_BYTES);
  assert.deepEqual(await uploads.append(id, ctx, uploadId, uploadPart(first, 0)), { offset: first.length });
  // إكمال قبل وصول كل الأجزاء
  await rejects(uploads.complete(id, ctx, uploadId, { ageMs: "0" }), 400);
  // جزء أكبر من 3 ميجا، أو رؤوس غير صالحة
  await rejects(uploads.append(id, ctx, uploadId, uploadPart(Buffer.alloc(1), first.length, TAQEEM_REPORT_PDF_CHUNK_BYTES + 1)), 400);
  await rejects(uploads.append(id, ctx, uploadId, uploadPart(Buffer.alloc(1), -1)), 400);
  await rejects(uploads.append(id, ctx, "not-an-id", uploadPart(Buffer.alloc(1), 0)), 404);
  // جسم أطول من الطول المعلن: الجلسة تُلغى ويُحذف ملفها
  const path = uploadPath(uploads, uploadId)!;
  await rejects(uploads.append(id, ctx, uploadId, uploadPart(Buffer.alloc(10), first.length, 5)), 400);
  assert.equal(uploadPath(uploads, uploadId), undefined);
  assert.equal(existsSync(path), false);

  // حجم معلن أكبر من المسموح، أو غير صالح
  await rejects(uploads.begin(id, ctx, { name: "a.pdf", size: TAQEEM_REPORT_PDF_MAX_BYTES + 1 }), 400);
  await rejects(uploads.begin(id, ctx, { name: "a.pdf", size: 0 }), 400);
  await rejects(uploads.begin(id, ctx, { name: "a.pdf" }), 400);
  // أجزاء تتجاوز الحجم المعلن
  const small = await uploads.begin(id, ctx, { name: "a.pdf", size: 10 });
  await rejects(uploads.append(id, ctx, small.uploadId, uploadPart(Buffer.alloc(11), 0)), 400);
});

test("report PDF in parts: tied to the user and the project; another company cannot start one", async () => {
  const { id } = await seedProject();
  const other = await seedProject();
  const uploads = newUploads();
  await rejects(uploads.begin(id, stranger, { name: "a.pdf", size: 10 }), 404);
  const { uploadId } = await uploads.begin(id, ctx, { name: "a.pdf", size: 10 });
  const colleague: MvAccessContext = { ...ctx, userId: preparerId.toString() };
  // زميل في نفس الشركة، أو نفس المستخدم على مشروع آخر، أو شركة أخرى: لا يرى الجلسة
  await rejects(uploads.append(id, colleague, uploadId, uploadPart(Buffer.alloc(10), 0)), 400);
  await rejects(uploads.append(other.id, ctx, uploadId, uploadPart(Buffer.alloc(10), 0)), 400);
  await rejects(uploads.append(id, stranger, uploadId, uploadPart(Buffer.alloc(10), 0)), 400);
  await uploads.cancel(id, colleague, uploadId);
  await uploads.cancel(other.id, ctx, uploadId);
  assert.ok(uploadPath(uploads, uploadId), "others cannot cancel it");
  assert.deepEqual(await uploads.append(id, ctx, uploadId, uploadPart(Buffer.alloc(10), 0)), { offset: 10 });
  await rejects(uploads.complete(id, colleague, uploadId, { ageMs: "0" }), 400);
  // إيقاف الخادم يحذف ملفات الجلسات المفتوحة
  const path = uploadPath(uploads, uploadId)!;
  await uploads.onModuleDestroy();
  assert.equal(existsSync(path), false);
});

test("report PDF in parts: cancel removes the upload and its temporary file", async () => {
  const { id, projectId } = await seedProject();
  const uploads = newUploads();
  const bytes = await bigPdf();
  const { uploadId } = await uploads.begin(id, ctx, { name: "a.pdf", size: bytes.length });
  await uploads.append(id, ctx, uploadId, uploadPart(bytes.subarray(0, TAQEEM_REPORT_PDF_CHUNK_BYTES), 0));
  const path = uploadPath(uploads, uploadId)!;
  assert.deepEqual(await uploads.cancel(id, ctx, uploadId), { ok: true });
  assert.equal(existsSync(path), false);
  await rejects(uploads.append(id, ctx, uploadId, uploadPart(bytes.subarray(TAQEEM_REPORT_PDF_CHUNK_BYTES), TAQEEM_REPORT_PDF_CHUNK_BYTES)), 400);
  await rejects(uploads.complete(id, ctx, uploadId, { ageMs: "0" }), 400);
  assert.deepEqual(await uploads.cancel(id, ctx, uploadId), { ok: true });
  assert.equal((await project(projectId))!.taqeem?.reportPdf, undefined);
});

test("report PDF in parts: complete runs the same checks as approving one file", async () => {
  const { id, projectId } = await seedProject();
  const uploads = newUploads();
  // ليس PDF بعد التجميع
  const fake = Buffer.concat([Buffer.from("not a pdf "), randomBytes(TAQEEM_REPORT_PDF_CHUNK_BYTES)]);
  let uploadId = await uploadAll(uploads, id, fake);
  let path = uploadPath(uploads, uploadId)!;
  await rejects(uploads.complete(id, ctx, uploadId, { ageMs: "0" }), 400);
  assert.equal(existsSync(path), false);
  const broken = Buffer.concat([Buffer.from("%PDF-1.7 broken "), randomBytes(1024)]);
  await rejects(uploads.complete(id, ctx, await uploadAll(uploads, id, broken), { ageMs: "0" }), 400);
  // ملف أقدم من آخر تعديل، أو بلا عمر
  const bytes = await bigPdf(1024);
  await rejects(uploads.complete(id, ctx, await uploadAll(uploads, id, bytes), { ageMs: "600000" }), 409, "report_outdated");
  await rejects(uploads.complete(id, ctx, await uploadAll(uploads, id, bytes), { capturedAt: String(Date.now() - 600_000) }), 409, "report_outdated");
  uploadId = await uploadAll(uploads, id, bytes);
  path = uploadPath(uploads, uploadId)!;
  await rejects(uploads.complete(id, ctx, uploadId, {}), 400);
  assert.equal(existsSync(path), false);
  assert.equal((await project(projectId))!.taqeem?.reportPdf, undefined, "nothing approved by a refused file");
  // المسودة لا تمنع الاعتماد، والنسخة السابقة تُستبدل وتُحذف كما في المسار القديم
  await taqeem.patchSettings(id, ctx, { reportDraft: true });
  await uploads.complete(id, ctx, await uploadAll(uploads, id, bytes), { ageMs: "0" });
  const firstId = (await project(projectId))!.taqeem.reportPdf.fileId;
  const second = await bigPdf(2048);
  await uploads.complete(id, ctx, await uploadAll(uploads, id, second), { capturedAt: String(Date.now()) });
  const files = await db.collection("mv_files.files").find({ "metadata.projectId": projectId }).toArray();
  assert.equal(files.length, 1);
  assert.notEqual(String(files[0]!._id), firstId);
  assert.equal((await project(projectId))!.taqeem.reportPdf.size, second.length);
});

test("report PDF in parts: a fourth open upload of the same user drops the oldest", async () => {
  const { id } = await seedProject();
  const uploads = newUploads();
  const ids: string[] = [];
  for (let i = 0; i < 4; i += 1) ids.push((await uploads.begin(id, ctx, { name: "a.pdf", size: 10 })).uploadId);
  assert.equal(uploadPath(uploads, ids[0]!), undefined);
  for (const uploadId of ids.slice(1)) assert.ok(uploadPath(uploads, uploadId));
  for (const uploadId of ids.slice(1)) await uploads.cancel(id, ctx, uploadId);
});

test("Excel: assets file needs complete assets, full file is always available", async () => {
  const { id, assetIds } = await seedProject();
  const assets = await taqeem.excel(id, ctx, "assets");
  assert.equal(assets.fileName, "qima-PO26000100-assets.xlsx");
  await db.collection("assets").updateOne({ _id: new ObjectId(assetIds[1]!) }, { $set: { manufactureYear: null } });
  await rejects(taqeem.excel(id, ctx, "assets"), 409, "assets_incomplete");
  const full = await taqeem.excel(id, ctx, "full");
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(full.buffer as never);
  assert.equal(workbook.worksheets.length, 5);
  await rejects(taqeem.excel(id, ctx, "other"), 400);
});

test("submission: matching content, ready project and explicit confirmation for a repeat", async () => {
  const { id, projectId } = await seedProject();
  const { contentHash } = await taqeem.getPackage(id, ctx);
  await rejects(taqeem.patchSubmission(id, ctx, { status: "uploading", contentHash }), 409, "not_ready");
  await makeReady(id);
  const send = (body: Record<string, unknown>) => taqeem.patchSubmission(id, ctx, { contentHash: hash, ...body });
  let hash = (await taqeem.getPackage(id, ctx)).contentHash;

  await rejects(send({ status: "uploading", contentHash: "a".repeat(64) }), 409, "content_changed");
  await rejects(send({ status: "done" }), 400);
  assert.equal((await send({ status: "uploading" })).status, "uploading");
  await rejects(send({ status: "uploading" }), 409, "upload_in_progress");
  assert.equal((await send({ status: "failed", error: "انقطع الاتصال" })).status, "failed");
  assert.equal((await send({ status: "uploading" })).status, "uploading");
  await rejects(send({ status: "draft_created" }), 400);
  const created = await send({ status: "draft_created", taqeemReportId: "T-1" });
  assert.deepEqual([created.status, created.submission!.taqeemReportId], ["submitted", "T-1"]);

  await rejects(send({ status: "uploading" }), 409, "already_submitted");
  await send({ status: "uploading", confirmReupload: true });
  const failed = await send({ status: "failed" });
  assert.equal(failed.submission!.taqeemReportId, "T-1", "the earlier draft id is never lost");
  await rejects(send({ status: "uploading" }), 409, "already_submitted");

  // تغيّر المشروع أثناء الرفع: نتيجة الرفع الجاري تُسجَّل، ورفع جديد بالبصمة القديمة يُرفض.
  await send({ status: "uploading", confirmReupload: true });
  await db.collection("mv_projects").updateOne({ _id: projectId }, { $set: { "reportData.clientName": "عميل آخر" } });
  const late = await send({ status: "draft_created", taqeemReportId: "T-2" });
  assert.deepEqual([late.status, late.submission!.taqeemReportId], ["outdated", "T-2"]);
  await rejects(send({ status: "uploading", confirmReupload: true }), 409, "content_changed");
});

test("two devices starting at once: one wins", async () => {
  const { id } = await seedProject(1);
  const { contentHash } = await makeReady(id);
  const results = await Promise.allSettled(
    [1, 2, 3].map(() => taqeem.patchSubmission(id, ctx, { status: "uploading", contentHash })),
  );
  assert.equal(results.filter((row) => row.status === "fulfilled").length, 1);
});

test("copies never carry the Taqeem approval", async () => {
  const { id } = await seedProject(1);
  await makeReady(id);
  const copy = await mv.duplicateProject(id, ctx, "ar" as never) as unknown as { _id?: string; project?: { _id: string } };
  const copyId = new ObjectId(copy._id ?? copy.project!._id);
  assert.equal((await project(copyId))!.taqeem, undefined);
  const target = await seedProject(1);
  await mv.cloneReportDataFromProject(target.id, id, ctx);
  assert.equal((await project(target.projectId))!.reportData.clientName, "شركة المثال");
  assert.equal((await project(target.projectId))!.taqeem, undefined);
});

test("a copy whose number could not be reserved never keeps the source report number", async () => {
  const { id, projectId } = await seedProject(1);
  await db.collection("mv_projects").updateOne({ _id: projectId }, { $set: { "reportData.reportReference": "PO26000100" } });
  // فشل حجز الرقم داخل ‎createProject‎: النسخة تُنشأ بلا رقم ولا رقم مرجعي
  const original = mv.createProject.bind(mv);
  const stub = async (...args: Parameters<typeof original>) => {
    const created = await original(...args);
    await db.collection("mv_projects").updateOne(
      { _id: new ObjectId(String(created._id)) },
      { $unset: { displayNumber: "", referenceNumber: "", "reportData.reportReference": "" } },
    );
    return { ...created, displayNumber: undefined, referenceNumber: null, reportData: {} } as unknown as Awaited<ReturnType<typeof original>>;
  };
  (mv as unknown as { createProject: typeof original }).createProject = stub as typeof original;
  let copyId: ObjectId;
  try {
    const copy = await mv.duplicateProject(id, ctx, "ar" as never) as unknown as { _id?: string; project?: { _id: string } };
    copyId = new ObjectId(copy._id ?? copy.project!._id);
  } finally {
    delete (mv as unknown as { createProject?: unknown }).createProject;
  }
  await mv.getProject(copyId.toString(), ctx, { picAssetMode: "summary" });
  const stored = (await project(copyId))!;
  assert.equal(stored.reportData.clientName, "شركة المثال");
  assert.notEqual(stored.reportData.reportReference, "PO26000100");
  assert.ok(stored.referenceNumber && stored.referenceNumber !== "PO26000100", "the copy gets its own number when opened");
  assert.equal(stored.reportData.reportReference, stored.referenceNumber);
});

test("old projects open and save as before", async () => {
  const { id, projectId } = await seedProject(1);
  const opened = await mv.getProject(id, ctx, { picAssetMode: "summary" });
  assert.equal("taqeem" in opened.project, false);
  assert.equal((await mv.listProjects(ctx)).find((row) => row._id === id)!.taqeem, null);
  await makeReady(id);
  await mv.updateProject(id, ctx, { name: "اسم جديد", reportData: { clientName: "شركة المثال" } });
  const stored = (await project(projectId))!;
  assert.ok(stored.taqeem.ready && stored.taqeem.participants, "a normal save never clears Taqeem data");
});

test("asset order and values equal the valuation page for 2,500 assets", async () => {
  const { id, projectId } = await seedProject(2500);
  const started = Date.now();
  const pack = await taqeem.getPackage(id, ctx);
  const elapsed = Date.now() - started;
  assert.equal(pack.assets.length, 2500);
  assert.deepEqual([pack.assets[0]!.name, pack.assets[9]!.name, pack.assets[2499]!.name], ["1. شاحنة", "10. شاحنة", "2500. شاحنة"]);
  assert.equal(pack.totals.sum, 285000 * 2500);
  assert.ok(elapsed < 10_000, `took ${elapsed}ms`);
  console.log(`2,500 assets evaluated in ${elapsed}ms`);
  await db.collection("assets").deleteMany({ projectId });
});

test("final value: follows the assets total once every asset is complete", async () => {
  const { id, projectId, assetIds } = await seedProject(3);
  const sum = 285000 * 3;
  const first = await taqeem.getFinalValue(id, ctx);
  assert.deepEqual(
    first, { assetCount: 3, pendingCount: 0, complete: true, sum, finalValue: sum, matches: true, excludedIds: [] });

  // قيمة مكتوبة يدويًا: تُستبدل بالمجموع مع القيمة كتابةً، ولا يُمس غيرهما.
  await db.collection("mv_projects").updateOne({ _id: projectId }, { $set: { "reportData.finalValue": 123 } });
  const before = (await project(projectId))!;
  assert.equal((await taqeem.getFinalValue(id, ctx)).matches, false);
  assert.deepEqual(await project(projectId), before, "reading writes nothing");
  await rejects(taqeem.saveFinalValue(id, ctx, { expectedTotal: sum - 1 }), 409, "total_changed");
  await rejects(taqeem.saveFinalValue(id, ctx, {}), 409, "total_changed");
  await rejects(taqeem.saveFinalValue(id, ctx, { expectedTotal: sum, finalValue: 5 }), 400);
  assert.equal((await taqeem.saveFinalValue(id, ctx, { expectedTotal: sum })).matches, true);
  const saved = (await project(projectId))!;
  assert.equal(saved.reportData.finalValue, sum);
  assert.match(saved.reportData.finalValueWords, /ثمانمائة|ثمانمئة/);
  assert.deepEqual(
    { ...saved, updatedAt: 0, reportData: { ...saved.reportData, finalValue: 0, finalValueWords: "" } },
    { ...before, updatedAt: 0, reportData: { ...before.reportData, finalValue: 0, finalValueWords: "" } });

  // أصل غير مكتمل: لا حفظ، إلا إن كان مستبعدًا من المجموع.
  const last = { _id: new ObjectId(assetIds[2]!) };
  await db.collection("assets").updateOne(last, { $set: { "valuation.x.val.done": false } });
  const partial = await taqeem.getFinalValue(id, ctx);
  assert.deepEqual([partial.complete, partial.pendingCount], [false, 1]);
  await rejects(taqeem.saveFinalValue(id, ctx, { expectedTotal: sum }), 409, "assets_incomplete");
  await db.collection("assets").updateOne(last, { $set: { "taqeem.excluded": true, "taqeem.excludeReason": "سبب" } });
  const excluded = await taqeem.getFinalValue(id, ctx);
  assert.deepEqual([excluded.complete, excluded.sum, excluded.excludedIds], [true, 285000 * 2, [assetIds[2]]]);

  await rejects(taqeem.getFinalValue(id, stranger), 404);
  await rejects(taqeem.saveFinalValue(id, stranger, { expectedTotal: 285000 * 2 }), 404);
});

test("final value: an empty field or missing report data is filled", async () => {
  for (const overrides of [{ reportData: {} }, { reportData: null }, { reportData: undefined }]) {
    const { id, projectId } = await seedProject(1, overrides);
    assert.equal((await taqeem.getFinalValue(id, ctx)).finalValue, null);
    await taqeem.saveFinalValue(id, ctx, { expectedTotal: 285000 });
    assert.equal((await project(projectId))!.reportData.finalValue, 285000);
  }
  const empty = await seedProject(0);
  assert.equal((await taqeem.getFinalValue(empty.id, ctx).catch(() => ({ complete: false }))).complete, false);
});

test("report team: same people and names as the report data page", async () => {
  const company = new ObjectId();
  const [manager, valuer, estateOnly] = [new ObjectId(), new ObjectId(), new ObjectId()];
  await db.collection("companies").insertOne({
    _id: company, name: "شركة الفريق", adminUserId: manager, valueTechProductIds: ["machine-valuation", "real-estate-valuation"],
    logoDataUrl: `data:image/png;base64,${"A".repeat(200_000)}`,
    reportOnlySignatories: [
      { id: "ext-mv", name: "معد خارجي", membershipNo: "1210000009", productIds: [] },
      { id: "ext-re", name: "معد عقار", membershipNo: "1210000010", productIds: ["real-estate-valuation"] },
    ],
  });
  await db.collection("users").insertMany([
    { _id: manager, username: "+966500000000", valuationReportDisplayName: "حمد عبدالله", valuationReportMembershipNo: "1210000414" },
    { _id: valuer, username: "valuer", valuationReportDisplayName: "", valuationReportMembershipNo: "1210000011" },
    { _id: estateOnly, username: "estate", valuationReportDisplayName: "مقيم عقار" },
  ]);
  await db.collection("user_company_memberships").insertMany([
    { userId: manager, companyId: company, role: "company_admin" },
    { userId: valuer, companyId: company, role: "valuer", productIds: ["machine-valuation"] },
    { userId: estateOnly, companyId: company, role: "valuer", productIds: ["real-estate-valuation"] },
  ]);
  const team = await loadTaqeemTeam(db, company, [
    // اسم قديم محفوظ في بيانات التقرير: الاسم الحالي في إعدادات المستخدم هو المعروض.
    { id: manager.toString(), name: "company manager", role: "اعتماد" },
    { id: valuer.toString(), name: "اسم محفوظ" },
    { id: estateOnly.toString(), name: "مقيم عقار" },
    { id: "ext-mv", name: "معد خارجي" },
    { id: "ext-re", name: "معد عقار" },
  ]);
  assert.deepEqual(
    team.map(({ memberId, name, isManager }) => [memberId, name, isManager]),
    [
      [manager.toString(), "حمد عبدالله", true],
      // بلا اسم عرض: اسم الدخول إن كان اسمًا كما في صفحة «بيانات التقرير».
      [valuer.toString(), "valuer", false],
      ["ext-mv", "معد خارجي", false],
    ],
  );
});

test("screen response: asset issues are sent once per kind, the upload package keeps every text", async () => {
  const { id, assetIds } = await seedProject(3);
  await db.collection("assets").updateOne({ _id: new ObjectId(assetIds[0]!) }, { $set: { asset_location: "" } });
  const screen = await taqeem.getScreen(id, ctx);
  const pack = await taqeem.getPackage(id, ctx);
  const { at, kinds, byAsset } = screen.screen.assetIssues;
  // نفس ما تفعله الواجهة (‎mv-taqeem-api.ts‎): إعادة البناء تعطي نواقص الحزمة نفسها وبترتيبها، بلا النصوص.
  const rebuilt = [
    ...screen.issues.slice(0, at),
    ...byAsset.flatMap(([assetId, list]) => list.map((kind) => ({ ...kinds[kind]!, assetId }))),
    ...screen.issues.slice(at),
  ];
  assert.ok(pack.issues.some((issue) => issue.assetId === assetIds[0]));
  assert.deepEqual(rebuilt, pack.issues.map((issue) =>
    issue.assetId
      ? { code: issue.code, level: issue.level, stage: issue.stage, field: issue.field, assetId: issue.assetId }
      : issue));
  assert.ok(screen.issues.every((issue) => !issue.assetId));
  assert.match(String(pack.issues.find((issue) => issue.assetId)!.message), /الأصل رقم/);
});

test("quantity: one row per asset in the package, the screen and the projects list", async () => {
  const { id, projectId, assetIds } = await seedProject(2);
  await db.collection("mv_projects").updateOne({ _id: projectId }, { $set: { "reportData.finalValue": 285000 * 4 } });
  await db.collection("assets").updateOne({ _id: new ObjectId(assetIds[1]!) }, { $set: { quantity: 3 } });
  const pack = await taqeem.getPackage(id, ctx);
  assert.deepEqual(pack.assets.map((row) => [row.no, row.assetId, row.quantity, row.value]), [
    [1, assetIds[0], 1, 285000], [2, assetIds[1], 3, 285000 * 3],
  ]);
  assert.match(pack.assets[1]!.partialDescription ?? "", /، الكمية 3$/);
  assert.deepEqual(pack.totals, { assetCount: 2, sum: 285000 * 4, finalValue: 285000 * 4 });
  const screen = await taqeem.getScreen(id, ctx);
  assert.deepEqual(screen.assets, pack.assets);
  assert.deepEqual(screen.totals, pack.totals);
  const final = await taqeem.getFinalValue(id, ctx);
  assert.deepEqual([final.assetCount, final.sum, final.matches], [2, 285000 * 4, true], "the valuation page counts project assets");
  const stored = (await project(projectId))!;
  assert.equal(stored.taqeem.lastCheck.assetCount, 2, "the projects list counts assets, not units");
  await db.collection("assets").deleteMany({ projectId });
});

test("projects list: report number is the one uploaded, in both scopes, and searchable", async () => {
  const withReport = await seedProject(1, { referenceNumber: "PO26000100" });
  // قاعدة البيانات هنا في الذاكرة فقط.
  await db.collection("mv_projects").updateOne(
    { _id: withReport.projectId }, { $set: { "reportData.reportReference": " R-2026-01 " } },
  );
  const ready = await makeReady(withReport.id);
  assert.equal(ready.status, "ready");
  assert.equal(ready.report.reportNumber, "R-2026-01");

  for (const scope of ["ready", "all"]) {
    const { items } = await taqeem.listProjects(ctx, { scope, q: "R-2026", limit: "50" });
    const item = items.find((row) => row.id === withReport.id);
    assert.ok(item, `${scope}: found by the report number`);
    assert.equal(item.reportNumber, "R-2026-01", scope);
    assert.equal(item.referenceNumber, "PO26000100", scope);
  }

  const noReport = await seedProject(1, { referenceNumber: "PO26000999" });
  await db.collection("mv_projects").updateOne(
    { _id: noReport.projectId }, { $set: { "reportData.reportReference": "" } },
  );
  const { items } = await taqeem.listProjects(ctx, { scope: "all", q: "PO26000999" });
  assert.deepEqual(items.map((row) => [row.id, row.reportNumber, row.referenceNumber]), [
    [noReport.id, "PO26000999", "PO26000999"],
  ]);
});

test("concurrent reads share one evaluation; a read after a save evaluates again", async () => {
  const { id, projectId } = await seedProject(2);
  const original = mv.loadTaqeemAssets.bind(mv);
  let loads = 0;
  mv.loadTaqeemAssets = async (pid) => {
    loads += 1;
    return original(pid);
  };
  try {
    const [pack, screen, excel] = await Promise.all([
      taqeem.getPackage(id, ctx),
      taqeem.getScreen(id, ctx, undefined, { shareInFlight: true }),
      taqeem.excel(id, ctx, "full"),
    ]);
    assert.equal(loads, 1, "package, screen and excel arriving together load the assets once");
    assert.equal(screen.contentHash, pack.contentHash);
    assert.ok(excel.buffer.length > 0);
    assert.deepEqual(await taqeem.getPackage(id, ctx), pack, "the same result as a request on its own");

    // بعد انتهاء التقييم لا يُعاد: تعديل ثم قراءة يرى التعديل.
    await db.collection("mv_projects").updateOne({ _id: projectId }, { $set: { "reportData.clientName": "عميل جديد" } });
    loads = 0;
    const after = await taqeem.getPackage(id, ctx);
    assert.equal(loads, 1);
    assert.notEqual(after.contentHash, pack.contentHash);
    assert.equal(after.report.clientName, "عميل جديد");
  } finally {
    mv.loadTaqeemAssets = original;
  }
});

test("submission response equals a fresh evaluation, without reading the assets again", async () => {
  const { id } = await seedProject(2);
  await makeReady(id);
  const { contentHash } = await taqeem.getPackage(id, ctx);
  const original = mv.loadTaqeemAssets.bind(mv);
  let loads = 0;
  mv.loadTaqeemAssets = async (pid) => {
    loads += 1;
    return original(pid);
  };
  try {
    for (const body of [{ status: "uploading" }, { status: "draft_created", taqeemReportId: "T-9" }]) {
      loads = 0;
      const response = await taqeem.patchSubmission(id, ctx, { contentHash, ...body });
      assert.equal(loads, 1, "one assets read per submission");
      const fresh = await taqeem.getPackage(id, ctx);
      assert.deepEqual(response, {
        schemaVersion: 1, status: fresh.status, contentHash: fresh.contentHash, submission: fresh.submission,
      });
    }
  } finally {
    mv.loadTaqeemAssets = original;
  }
});
