import assert from "node:assert/strict";
import { test } from "node:test";
import { ForbiddenException } from "@nestjs/common";
import { MachineValuationService, MV_PROJECT_FIELD_GRANTS } from "../src/machine-valuation/machine-valuation.service";
import { permissionRequirementForRequest } from "../src/permissions/permissions.guard";
import type { MvProjectDoc } from "../src/machine-valuation/types";

/** اختبار سريع بلا قاعدة بيانات: طلب وهمي بالمسار والطريقة والجسم فقط. */
function need(method: string, path: string, body?: unknown, query: Record<string, string> = {}) {
  const [pathname, search] = path.split("?");
  const q = { ...Object.fromEntries(new URLSearchParams(search ?? "")), ...query };
  return permissionRequirementForRequest({ method, path: pathname, url: path, body, query: q } as never);
}
const grant = (method: string, path: string, body?: unknown) => {
  const req = need(method, path, body);
  assert.ok(req && "grant" in req, `${method} ${path} has a grant`);
  return req.grant;
};
const P = "/api/mv/projects/6b2a40c545c313e5030199f8";

test("every ValueTech route (machinesHandlers.js 50–61) maps to a clear permission", () => {
  // ‎/api/auth/me‎ خارج الحارس (لا صلاحية منتج)
  assert.equal(need("GET", "/api/auth/me"), null);
  const table: Array<[string, string, unknown, string]> = [
    ["GET", "/api/mv/taqeem/projects?scope=all", undefined, "reports.access"],
    ["GET", `${P}/taqeem`, undefined, "reports.access"],
    ["PATCH", `${P}/taqeem`, {}, "project_workflow.edit"],
    ["PATCH", `${P}/taqeem/assets`, {}, "project_workflow.edit"],
    ["POST", `${P}/taqeem/ready`, {}, "reports.generate"],
    ["DELETE", `${P}/taqeem/ready`, undefined, "reports.generate"],
    ["PATCH", `${P}/taqeem/submission`, {}, "reports.edit"],
    ["GET", `${P}/final-value`, undefined, "projects.access"],
    ["PATCH", `${P}/final-value`, {}, "project_workflow.edit"],
    ["PATCH", P, { reportData: { clientName: "x" } }, "project_workflow.edit"],
    // ما يقرؤه ValueTech أيضًا عند الرفع
    ["GET", `${P}/taqeem/excel?type=assets`, undefined, "reports.download"],
    ["GET", `${P}/taqeem/report-pdf`, undefined, "reports.download"],
  ];
  for (const [method, path, body, expected] of table) {
    assert.equal(grant(method, path, body), expected, `${method} ${path}`);
  }
});

test("important screen routes keep their permission", () => {
  const table: Array<[string, string, unknown, string | readonly string[]]> = [
    ["GET", "/api/mv/projects", undefined, "projects.access"],
    ["POST", "/api/mv/projects", {}, "projects.create"],
    ["DELETE", P, undefined, "projects.delete"],
    ["POST", `${P}/duplicate`, {}, "projects.duplicate"],
    ["POST", `${P}/clone-report-data`, {}, "project_workflow.edit"],
    ["GET", `${P}/report-reference-usage?ref=PO1`, undefined, "projects.access"],
    ["POST", `${P}/taqeem/report-pdf`, {}, "reports.generate"],
    ["PATCH", P, { valuationAccountingWorkspace: {} }, "valuation.edit"],
    ["PATCH", P, { clientDocumentsWorkspace: {} }, "asset_media.delete"],
    ["PATCH", `${P}?permissionScope=reports`, { reportData: {} }, "reports.edit"],
    ["GET", `${P}/system-inspectors`, undefined, "project_workflow.access"],
    ["PATCH", `${P}/subprojects/6b2a40f845c313e503019a10`, {}, "asset_data.edit"],
    ["GET", "/api/mv/data-extraction/history", undefined, "data_extraction.access"],
    ["POST", `${P}/word-template/merge`, {}, "reports.generate"],
  ];
  for (const [method, path, body, expected] of table) {
    assert.deepEqual(grant(method, path, body), expected, `${method} ${path}`);
  }
  assert.deepEqual(need("GET", "/api/mv/trash"), { memberOnly: true });
  assert.deepEqual(need("PUT", "/api/mv/valuation-settings"), { memberOnly: true });
});

test("a field sent again with its stored value needs no permission; a changed one does", () => {
  const mv = new MachineValuationService({ isReady: () => false } as never);
  const check = (current: Partial<MvProjectDoc>, $set: Record<string, unknown>, grants: string[]) =>
    (mv as unknown as {
      assertProjectFieldGrants(c: MvProjectDoc, s: Record<string, unknown>, g: readonly string[]): void;
    }).assertProjectFieldGrants(current as MvProjectDoc, $set, grants);
  const current = { name: "مشروع", reportType: "simple", locations: [{ id: "a" }], reportData: { clientName: "عميل" } };

  // نفس الاسم والنوع مع بيانات التقرير: يكفي صلاحية بيانات التقرير
  assert.doesNotThrow(() => check(current, { name: "مشروع", reportType: "simple", reportData: { clientName: "جديد" } }, ["project_workflow.edit"]));
  // المواقع كما هي بلا ‎projects.edit‎: ليس تعديلًا
  assert.doesNotThrow(() => check(current, { locations: [{ id: "a" }] }, []));
  // المواقع تغيّرت بلا ‎projects.edit‎: مرفوض
  assert.throws(() => check(current, { locations: [{ id: "b" }] }, []), ForbiddenException);
  assert.doesNotThrow(() => check(current, { locations: [{ id: "b" }] }, ["projects.edit"]));
  // بيانات التقرير تغيّرت بلا صلاحيتها: مرفوض
  assert.throws(() => check(current, { reportData: { clientName: "جديد" } }, ["valuation.edit"]), ForbiddenException);
  // حفظ شاشة فيها حقل مسموح أعاد حقلًا غير مسموح بقيمة مختلفة: رسالة «تغيّرت من مستخدم آخر»
  assert.throws(
    () => check(current, { reportData: { clientName: "جديد" }, locations: [{ id: "z" }] }, ["project_workflow.edit"]),
    /البيانات اتغيرت من مستخدم آخر/,
  );
  // كل حقل في القائمة له صلاحية واحدة على الأقل
  for (const [field, grants] of Object.entries(MV_PROJECT_FIELD_GRANTS)) assert.ok(grants.length > 0, field);
});
