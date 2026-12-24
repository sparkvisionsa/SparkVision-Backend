import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from "@nestjs/common";
import type { Request } from "express";
import { getMongoDb } from "@/server/mongodb";
import { rememberGuardRequestContext, resolveRequestContext } from "@/server/auth-tracking/context";
import type { ValueTechProductId } from "@/server/auth-tracking/types";
import { timed } from "@/common/request-timing";
import { effectivePermissionGrants } from "./permissions.service";

type Requirement =
  /** ‎grant‎ مصفوفة = يكفي أيٌّ منها. */
  | { productId: ValueTechProductId; grant: string | readonly string[] }
  | { adminOnly: true }
  | { superAdminOnly: true }
  /** مسارات خاصة بالمستخدم نفسه (السلة، إعدادات التقييم): دخول وعضوية بلا صلاحية محددة؛ الخدمة تقصرها عليه. */
  | { memberOnly: true };

function methodAction(method: string) {
  if (method === "POST") return "create";
  if (method === "PUT" || method === "PATCH") return "edit";
  if (method === "DELETE") return "delete";
  return "access";
}

function requestProduct(request: Request, fallback: ValueTechProductId): ValueTechProductId {
  const q = Array.isArray(request.query?.productId) ? request.query.productId[0] : request.query?.productId;
  const b = (request.body as { productId?: unknown } | undefined)?.productId;
  const raw = q ?? b;
  return raw === "machine-valuation" || raw === "real-estate-valuation" ? raw : fallback;
}

/**
 * تكامل «قيمة»: كل مسار مذكور صراحة، وقبل قواعد ‎/mv/projects‎ العامة (التي تطابق كلمات مثل ‎report‎ و‎assets‎).
 * تعديل حقول الأصل نفسها يتطلب أيضًا ‎asset_data.edit‎، ويُفحص في ‎TaqeemController‎.
 */
function taqeemGrantFor(path: string, method: string): string | null {
  const read = method === "GET" || method === "HEAD";
  if (/\/mv\/taqeem(\/|$)/.test(path)) return read ? "reports.access" : "reports.edit";
  const rest = /\/mv\/projects\/[^/]+\/taqeem(\/.*)?$/.exec(path);
  if (!rest) return null;
  const sub = (rest[1] ?? "").replace(/\/+$/, "");
  // اعتماد ملف التقرير على أجزاء: كل خطواته بصلاحية ‎POST /report-pdf‎ نفسها.
  if (/^\/report-pdf\/uploads(\/|$)/.test(sub)) return "reports.generate";
  switch (sub) {
    case "":
    case "/assets":
      return read ? "reports.access" : "project_workflow.edit";
    case "/ready":
      return read ? "reports.access" : "reports.generate";
    case "/excel":
      return "reports.download";
    case "/report-pdf":
      return read ? "reports.download" : "reports.generate";
    default:
      return read ? "reports.access" : "reports.edit";
  }
}

/** Maps protected API operations to the same stable keys shown in the permission matrix. */
export function permissionRequirementForRequest(request: Request): Requirement | null {
  const path = String(request.path || request.url || "").split("?")[0]!.toLowerCase();
  const method = request.method.toUpperCase();

  if (path.includes("/company/permissions")) return null;

  // سلة المحذوفات متاحة لكل الأدوار: الخدمة تقصر كل مستخدم على ما حذفه بنفسه
  // (ومدير الشركة على شركته) وتحصر الحذف النهائي في المدير.
  if (/\/mv\/trash(\/|$)/.test(path)) return { memberOnly: true };

  // «إعدادات التقييم» خاصة بكل مستخدم: الخدمة تقصر القراءة والحفظ على إعدادات المستخدم نفسه.
  if (/\/mv\/valuation-settings(\/|$)/.test(path)) return { memberOnly: true };

  if (/\/locations\//.test(path)) {
    return method === "GET" ? null : { superAdminOnly: true };
  }

  if (path.includes("/mv/data-extraction")) {
    return { productId: "machine-valuation", grant: `data_extraction.${methodAction(method)}` };
  }

  // «القيمة النهائية = مجموع الأصول»: حقل من بيانات التقرير، فصلاحية حفظه صلاحية حفظها.
  if (/\/mv\/projects\/[^/]+\/final-value\/?$/.test(path)) {
    return { productId: "machine-valuation", grant: method === "GET" ? "projects.access" : "project_workflow.edit" };
  }

  const taqeemGrant = taqeemGrantFor(path, method);
  if (taqeemGrant) return { productId: "machine-valuation", grant: taqeemGrant };

  if (path.includes("/mv/projects") || path.includes("/mv/sheets") || path.includes("/mv/upload")) {
    if (path.includes("/attachment-jobs")) {
      // البدء يحدد حقل المهمة (‎body.field‎) فيُفحص بصلاحيته. باقي خطوات المهمة: صلاحية رفع في أحد الحقلين هنا،
      // والمتحكم يفحص صلاحية حقل المهمة المحفوظ في الخادم (‎AttachmentUploadService.assertJobGrant‎)
      // بدل ‎?permissionScope‎ الذي يرسله المتصفح.
      const bodyField = (request.body as { field?: unknown } | undefined)?.field;
      const action = method === "GET" ? "access" : "upload";
      if (method === "POST" && /\/attachment-jobs\/[^/]+$/.test(path) && bodyField !== undefined) {
        return {
          productId: "machine-valuation",
          grant: bodyField === "valuationAccountingWorkspace" ? `valuation.${action}` : `asset_media.${action}`,
        };
      }
      return { productId: "machine-valuation", grant: [`valuation.${action}`, `asset_media.${action}`] };
    }
    // كل مسار باسمه: ‎clone-report-data‎ حفظ لبيانات التقرير، و‎report-selection‎ اختيار صور الأصول للتقرير.
    if (/\/mv\/projects\/[^/]+\/clone-report-data$/.test(path)) {
      return { productId: "machine-valuation", grant: "project_workflow.edit" };
    }
    if (/\/mv\/projects\/[^/]+\/asset-image-files\/report-selection$/.test(path)) {
      return { productId: "machine-valuation", grant: "asset_media.edit" };
    }
    if (/\/(word-template|pptx-template)(\/|$)/.test(path)) {
      const action = method === "GET" ? "download" : method === "DELETE" ? "edit" : "generate";
      return { productId: "machine-valuation", grant: `reports.${action}` };
    }
    if (/valuation/.test(path)) {
      const action = method === "GET" ? (path.includes("download") ? "download" : "access") : method === "POST" ? "upload" : "edit";
      return { productId: "machine-valuation", grant: `valuation.${action}` };
    }
    if (/asset-image|inspectorfiles|attachment|\/files/.test(path)) {
      const valuationAccounting = Array.isArray(request.query?.valuationAccounting)
        ? request.query.valuationAccounting[0]
        : request.query?.valuationAccounting;
      // ‎valuationAccounting=1‎ يحدد مكان الحفظ (ملفات حسابات القيمة على مستوى المشروع) فيطابق صلاحيته؛
      // لا يُقبل إلا في رفع ‎/files‎ الذي يحفظ هناك فعلًا.
      const valuationAccountingOn =
        valuationAccounting === "1" || String(valuationAccounting || "").toLowerCase() === "true";
      if (valuationAccountingOn && method === "POST" && /^\/api\/mv\/projects\/[^/]+\/files$/.test(path)) {
        return { productId: "machine-valuation", grant: "valuation.upload" };
      }
      const disposition = Array.isArray(request.query?.attachment) ? request.query.attachment[0] : request.query?.attachment;
      const projectFileDownload = /\/files\/[^/]+\/download$/.test(path);
      const action = method === "GET" ? (projectFileDownload || disposition === "1" ? "download" : "access") : method === "POST" ? "upload" : methodAction(method);
      return { productId: "machine-valuation", grant: `asset_media.${action}` };
    }
    if (/inspectors|workflow/.test(path)) {
      return { productId: "machine-valuation", grant: `project_workflow.${method === "GET" ? "access" : path.includes("inspector") ? "assign" : "edit"}` };
    }
    if (/subproject|sheets|asset-import/.test(path)) {
      return { productId: "machine-valuation", grant: `asset_data.${path.includes("import") ? "import" : methodAction(method)}` };
    }
    if (method === "PATCH" && /^\/api\/mv\/projects\/[^/]+$/.test(path) && request.body) {
      const permissionScope = Array.isArray(request.query?.permissionScope)
        ? request.query.permissionScope[0]
        : request.query?.permissionScope;
      if (permissionScope === "reports") {
        return { productId: "machine-valuation", grant: "reports.edit" };
      }
      if ("valuationAccountingWorkspace" in request.body) {
        return { productId: "machine-valuation", grant: "valuation.edit" };
      }
      if ("clientDocumentsWorkspace" in request.body || "sceCertificateWorkspace" in request.body) {
        return { productId: "machine-valuation", grant: "asset_media.delete" };
      }
      if ("reportData" in request.body) {
        return { productId: "machine-valuation", grant: "project_workflow.edit" };
      }
    }
    const action = path.includes("duplicate") ? "duplicate" : /archive|restore|permanent/.test(path) ? "archive" : methodAction(method);
    return { productId: "machine-valuation", grant: `projects.${action}` };
  }

  if (path.includes("/assets")) {
    const action = path.includes("import") ? "import" : methodAction(method);
    return { productId: "machine-valuation", grant: `asset_data.${action}` };
  }

  if (path.includes("/mv/")) {
    return { productId: "machine-valuation", grant: `asset_data.${methodAction(method)}` };
  }

  if (path.includes("/transactions")) {
    if (/\/transactions\/(freelance-inspectors|company-inspectors)$/.test(path)) {
      return { productId: "real-estate-valuation", grant: "transactions.assign" };
    }
    if (method === "DELETE" && /\/transactions\/[^/]+$/.test(path)) return { adminOnly: true };
    if (/\/images|\/attachments/.test(path)) {
      const action = method === "GET" ? "access" : method === "POST" ? "upload" : methodAction(method);
      return { productId: "real-estate-valuation", grant: `property_media.${action}` };
    }
    if (/\/pdf/.test(path)) {
      const disposition = Array.isArray(request.query?.disposition) ? request.query.disposition[0] : request.query?.disposition;
      return { productId: "real-estate-valuation", grant: disposition === "inline" ? "reports.access" : "reports.download" };
    }
    if (/\/inspectors/.test(path)) return { productId: "real-estate-valuation", grant: "transactions.assign" };
    if (/\/notes(?:\/|$)/.test(path)) {
      return { productId: "real-estate-valuation", grant: `transactions.${method === "GET" ? "access" : "edit"}` };
    }
    if (/completed|status/.test(path)) return { productId: "real-estate-valuation", grant: "transactions.status" };
    if (/\/core$/.test(path)) return { productId: "real-estate-valuation", grant: "valuation.edit" };
    if (/\/transactions\/[^/]+$/.test(path)) {
      if (method === "GET") return { productId: "real-estate-valuation", grant: "valuation.access" };
      if (method === "PATCH" || method === "PUT") return { productId: "real-estate-valuation", grant: "valuation.edit" };
    }
    return { productId: "real-estate-valuation", grant: `transactions.${methodAction(method)}` };
  }

  if (path.includes("/clients") || path.includes("/client-types") || path.includes("/form-templates")) {
    const productId = requestProduct(request, "real-estate-valuation");
    return { productId, grant: `clients.${methodAction(method)}` };
  }

  if (path.includes("/company/asset-descriptions")) {
    return { productId: "machine-valuation", grant: `settings_assets.${methodAction(method)}` };
  }
  if (path.includes("/company/admin/report-defaults") || path.includes("/company/real-estate-report-template")) {
    const productId = requestProduct(request, path.includes("real-estate") ? "real-estate-valuation" : "machine-valuation");
    if (productId === "real-estate-valuation") return method === "GET" ? null : { adminOnly: true };
    return { productId, grant: `settings_reports.${method === "GET" ? "access" : "edit"}` };
  }
  if (path.includes("/company/admin/serial-numbering")) {
    return { productId: "machine-valuation", grant: `settings_serial.${method === "GET" ? "access" : "edit"}` };
  }

  return null;
}

@Injectable()
export class PermissionsGuard implements CanActivate {
  async canActivate(executionContext: ExecutionContext): Promise<boolean> {
    const request = executionContext.switchToHttp().getRequest<Request>();
    const requirement = permissionRequirementForRequest(request);
    if (!requirement) return true;

    const context = await timed("guard.context", () => resolveRequestContext(request));
    // المتحكم يعيد استخدامه لنفس الطلب (‎requestContextOnce‎) بدل حسابه مرة ثانية.
    rememberGuardRequestContext(request, context);

    // الحساب الموقوف (أو هويته الموقوفة) يُرفض في كل مسار محمي، قبل أي استثناء.
    if (!context.user) throw new UnauthorizedException("يجب تسجيل الدخول.");
    if (context.isUserBlocked || context.user.isBlocked || context.isIdentityBlocked) {
      throw new ForbiddenException("الحساب موقوف.");
    }
    const isSuperAdmin = context.user.role === "super_admin";
    // مسارات الآلات والمعدات لأعضاء الشركة فقط (ومدير المنصة): بلا عضوية لا مشروع ولا حدّ للذكاء الاصطناعي.
    const mvPath = /\/mv(\/|$)/.test(String(request.path || request.url || "").split("?")[0]!.toLowerCase());
    if (mvPath && !isSuperAdmin && !context.companyMembership) {
      throw new ForbiddenException("عضوية الشركة مطلوبة.");
    }
    if ("memberOnly" in requirement) return true;

    if ("adminOnly" in requirement || "superAdminOnly" in requirement) {
      const isSuper = isSuperAdmin;
      const isAdmin = isSuper || context.companyMembership?.role === "company_admin";
      if ("superAdminOnly" in requirement ? isSuper : isAdmin) return true;
      throw new ForbiddenException("هذا الإجراء متاح للمدير فقط.");
    }

    // Users without a company membership (super admins; outside machine valuation also
    // assigned external inspectors) are authorized by the services and access helpers themselves.
    if (!context.companyMembership) return true;
    if (context.user.role === "super_admin" || context.companyMembership.role === "company_admin") return true;

    const grants = await timed("guard.grants", async () =>
      effectivePermissionGrants(await getMongoDb(), context, requirement.productId));
    const accepted = typeof requirement.grant === "string" ? [requirement.grant] : requirement.grant;
    if (grants === null || accepted.some((grant) => grants.includes(grant))) return true;
    throw new ForbiddenException("ليس لديك صلاحية لتنفيذ هذا الإجراء داخل هذا النظام.");
  }
}
