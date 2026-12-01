import { Injectable, NestInterceptor, ExecutionContext, CallHandler, Logger } from "@nestjs/common";
import { tap } from "rxjs";
import type { Request } from "express";
import { resolveRequestContext } from "../server/auth-tracking/context";
import { RealtimeService } from "./realtime.service";

/** Header a browser tab sends with its writes, so it can recognise its own echo. */
export const REALTIME_CLIENT_HEADER = "x-sv-client-id";
const CLIENT_ID = /^[A-Za-z0-9_-]{8,64}$/;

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
    return next.handle().pipe(tap(() => {
      // Invalidations carry no records, only a hint to refetch through authorized APIs.
      void resolveRequestContext(req).then(actor => {
        if (!actor.user || actor.isUserBlocked || actor.isIdentityBlocked) return;
        this.realtime.resourceChanged(actor.company ? String(actor.company._id) : null, String(actor.user._id), resource,
          /\/projects\/([a-f\d]{24})(?:\/|$)/i.exec(path)?.[1],
          { scope: realtimeScope(path, resource), method: req.method, origin, actorId: String(actor.user._id) });
      }).catch(() => this.logger.warn("Could not publish resource invalidation"));
    }));
  }
}
