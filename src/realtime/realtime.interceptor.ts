import { Injectable, NestInterceptor, ExecutionContext, CallHandler, Logger } from "@nestjs/common";
import { tap } from "rxjs";
import type { Request } from "express";
import { ObjectId } from "mongodb";
import { requestContextOnce, resolveRequestContext } from "../server/auth-tracking/context";
import { getMongoDb } from "../server/mongodb";
import { MV_PROJECTS_COLLECTION } from "../machine-valuation/collections";
import { RealtimeService } from "./realtime.service";

/** Header a browser tab sends with its writes, so it can recognise its own echo. */
export const REALTIME_CLIENT_HEADER = "x-sv-client-id";
const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const PROJECT_IN_PATH = /\/projects\/([a-f\d]{24})(?:\/|$)/i;

/**
 * What part of a resource a write touched, taken from its path only:
 *  - `/api/mv/projects/:pid`             → "project"
 *  - `/api/mv/projects/:pid/files/:fid`  → "files"
 *  - `/api/mv/trash/:id/restore`         → "trash"
 * Clients use it to skip refreshes that cannot concern the screen they show.
 */
export function realtimeScope(path: string, resource: string): string {
  const segments = path.split("/").filter(Boolean).slice(2); // drop "api" and the resource
  if (resource === "mv" && segments[0] === "projects" && /^[a-f\d]{24}$/i.test(segments[1] ?? "")) {
    return segments[2] ?? "project";
  }
  return segments[0] ?? resource;
}

/** `companyId` of a project returned by a write (`{...project}` or `{ project }`). */
export function companyIdOfResponse(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const row = value as { companyId?: unknown; project?: { companyId?: unknown } | null };
  const raw = row.companyId ?? row.project?.companyId;
  const id = raw == null ? "" : String(raw);
  return /^[a-f\d]{24}$/i.test(id) ? id : null;
}

/** The company that owns a project, read before the write (a permanent delete removes the record). */
async function projectCompanyId(projectId: string): Promise<string | null> {
  const db = await getMongoDb();
  const project = await db.collection(MV_PROJECTS_COLLECTION)
    .findOne({ _id: new ObjectId(projectId) }, { projection: { companyId: 1 } });
  return project?.companyId ? String(project.companyId) : null;
}

@Injectable()
export class RealtimeInterceptor implements NestInterceptor {
  private readonly logger = new Logger(RealtimeInterceptor.name);
  constructor(private readonly realtime: RealtimeService) {}
  intercept(context: ExecutionContext, next: CallHandler) {
    const req = context.switchToHttp().getRequest<Request>();
    const path = req.originalUrl.split("?")[0];
    // "company" covers the company settings (report templates, branding, users).
    const resource = /^\/api\/(mv|transactions|organization|clients|assets|company)(?:\/|$)/.exec(path)?.[1];
    if (!resource || !["POST", "PUT", "PATCH", "DELETE"].includes(req.method)) return next.handle();
    // Plans and original documents do not change visible report images. Publish
    // pages/completion instead of triggering project reloads for every checkpoint.
    if (/\/attachment-jobs\/[^/]+\/(?:plan|original\/[^/]+)$/.test(path)) return next.handle();
    // Building a Word/PowerPoint file only reads the project: nothing to refresh.
    if (/\/(?:word|pptx)-template\/merge$/.test(path)) return next.handle();
    const header = req.headers[REALTIME_CLIENT_HEADER];
    const origin = typeof header === "string" && CLIENT_ID.test(header) ? header : undefined;
    const projectId = PROJECT_IN_PATH.exec(path)?.[1];
    // The project's own company hears every write to it, whoever made it: a super
    // admin works across companies, so their active company is not always the owner.
    const ownerCompany = resource === "mv" && projectId
      ? projectCompanyId(projectId).catch(() => null)
      : Promise.resolve(null);
    return next.handle().pipe(tap((value: unknown) => {
      // Invalidations carry no records, only a hint to refetch through authorized APIs.
      // مسارات ‎/mv‎ لا تغيّر الجلسة: سياق الـ guard لنفس الطلب يكفي، بلا قراءة المستخدم والشركة مرة ثالثة.
      const actorContext = resource === "mv" ? requestContextOnce(req) : resolveRequestContext(req);
      void Promise.all([actorContext, ownerCompany]).then(([actor, owner]) => {
        if (!actor.user || actor.isUserBlocked || actor.isIdentityBlocked) return;
        const companies = [
          actor.company ? String(actor.company._id) : null,
          owner,
          resource === "mv" ? companyIdOfResponse(value) : null,
        ];
        this.realtime.resourceChanged(companies, String(actor.user._id), resource, projectId,
          { scope: realtimeScope(path, resource), method: req.method, origin, actorId: String(actor.user._id) });
      }).catch(() => this.logger.warn("Could not publish resource invalidation"));
    }));
  }
}
