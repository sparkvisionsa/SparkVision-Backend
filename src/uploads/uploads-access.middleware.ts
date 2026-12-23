import { HttpException, Logger } from "@nestjs/common";
import type { NextFunction, Request, Response } from "express";
import { extname, join } from "path";
import { getMongoDb } from "@/server/mongodb";
import { authTrackingConfig } from "@/server/auth-tracking/config";
import { resolveRequestContext, type RequestContext } from "@/server/auth-tracking/context";
import {
  actorFromContext,
  findTransactionAccessDoc,
  resolveTransactionAccess,
} from "@/transactions/transaction-access";
import {
  ATTACHMENTS_COLLECTION,
  IMAGES_COLLECTION,
} from "@/transactions/transactions-media.model";
import { UPLOAD_OWNERS_COLLECTION, type UploadOwnerDoc } from "./upload-owners";
import { skipStartupMaintenance } from "@/server/startup-maintenance";

/**
 * Replaces `express.static("uploads")`.
 *
 * Every file under /uploads now needs a signed-in user who may see what the
 * file belongs to. File URLs stay the same (`/uploads/<name>`), so stored paths
 * and the frontend keep working; the browser sends the session cookie because
 * the frontend serves /uploads from its own origin.
 *
 *   uploads/<file>                                   → transaction attachment, image or
 *                                                      create-time template file: same
 *                                                      rules as the transaction itself
 *   uploads/company-report-templates/<companyId>/... → members of that company
 *   uploads/real-estate-templates/<companyId>/...    → members of that company
 *   uploads/asset-descriptions/<file>                → any signed-in user (shared catalogue)
 *   anything else                                    → 404
 *
 * Unknown files and files the caller may not see both return 404.
 */

const logger = new Logger("UploadsAccess");
const UPLOADS_ROOT = join(process.cwd(), "uploads");
const COMPANY_FOLDERS = new Set(["company-report-templates", "real-estate-templates"]);
const SHARED_FOLDERS = new Set(["asset-descriptions"]);

/** Shown in the browser; everything else is downloaded so it can never run as a page. */
const INLINE_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp",
  ".pdf",
  ".mp4", ".webm", ".mov", ".mp3", ".m4a", ".wav", ".ogg",
]);

/** Blocks scripts, forms and plugins if a file is ever opened as a page. Not set on PDFs:
 *  Chrome refuses to show a PDF in a sandboxed document. */
const FILE_CSP = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox";

let indexesReady: Promise<unknown> | null = null;

function ensureLookupIndexes() {
  indexesReady ??= skipStartupMaintenance() ? Promise.resolve() : getMongoDb()
    .then((db) =>
      Promise.all([
        db.collection(ATTACHMENTS_COLLECTION).createIndex({ filePath: 1 }),
        db.collection(IMAGES_COLLECTION).createIndex({ filePath: 1 }),
      ]),
    )
    .catch((error) => {
      indexesReady = null;
      logger.warn(`index creation failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  return indexesReady;
}

function sendStatus(res: Response, status: number, message: string) {
  res.setHeader("Cache-Control", "no-store");
  res.status(status).json({ statusCode: status, message });
}

/** Splits the path after /uploads into safe segments, or null if it is not acceptable. */
function parseSegments(rawPath: string): string[] | null {
  let segments: string[];
  try {
    segments = rawPath.split("/").filter(Boolean).map((segment) => decodeURIComponent(segment));
  } catch {
    return null;
  }
  if (segments.length === 0 || segments.length > 6) return null;
  for (const segment of segments) {
    if (
      segment === "." ||
      segment === ".." ||
      segment.startsWith(".") ||
      /[\\/\0]/.test(segment) ||
      segment.length > 255
    ) {
      return null;
    }
  }
  return segments;
}

async function transactionIdForFile(fileName: string): Promise<string | null> {
  await ensureLookupIndexes();
  const db = await getMongoDb();

  const owner = await db
    .collection<UploadOwnerDoc>(UPLOAD_OWNERS_COLLECTION)
    .findOne({ _id: fileName }, { projection: { transactionId: 1 } });
  if (owner?.transactionId) return owner.transactionId;

  const paths = [`uploads/${fileName}`, `/uploads/${fileName}`];
  for (const collection of [ATTACHMENTS_COLLECTION, IMAGES_COLLECTION]) {
    const row = await db
      .collection<{ transactionId?: unknown }>(collection)
      .findOne({ filePath: { $in: paths } }, { projection: { transactionId: 1 } });
    if (row?.transactionId) return String(row.transactionId);
  }
  return null;
}

async function canReadFile(context: RequestContext, segments: string[]): Promise<boolean> {
  const actor = actorFromContext(context);

  if (segments.length === 1) {
    const transactionId = await transactionIdForFile(segments[0]!);
    if (!transactionId) return false;
    const tx = await findTransactionAccessDoc(transactionId);
    return Boolean(tx && resolveTransactionAccess(actor, tx));
  }

  const [folder, owner] = segments;
  if (COMPANY_FOLDERS.has(folder!) && segments.length >= 3) {
    if (actor.isSuperAdmin) return true;
    return context.companyMemberships.some((membership) => String(membership.companyId) === owner);
  }
  if (SHARED_FOLDERS.has(folder!) && segments.length === 2) return true;
  return false;
}

export function uploadsAccessMiddleware() {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD");
      sendStatus(res, 405, "Method not allowed");
      return;
    }

    const segments = parseSegments(req.path);
    if (!segments) {
      sendStatus(res, 404, "Not found");
      return;
    }

    // No session cookie: answer before resolveRequestContext creates a guest session.
    if (!req.cookies?.[authTrackingConfig.sessionCookieName]) {
      sendStatus(res, 401, "يجب تسجيل الدخول.");
      return;
    }

    try {
      const context = await resolveRequestContext(req);
      if (!(await canReadFile(context, segments))) {
        sendStatus(res, 404, "Not found");
        return;
      }
    } catch (error) {
      if (error instanceof HttpException) {
        sendStatus(res, error.getStatus(), error.message);
        return;
      }
      next(error);
      return;
    }

    const fileName = segments[segments.length - 1]!;
    const extension = extname(fileName).toLowerCase();
    const inline = INLINE_EXTENSIONS.has(extension);
    const headers: Record<string, string> = {
      "Cache-Control": "private, max-age=300",
      "Vary": "Cookie",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-site",
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(fileName)}`,
    };
    if (extension !== ".pdf") headers["Content-Security-Policy"] = FILE_CSP;

    res.sendFile(segments.join("/"), { root: UPLOADS_ROOT, dotfiles: "deny", headers }, (error) => {
      if (!error || res.headersSent) return;
      const status = (error as { status?: number; statusCode?: number }).status
        ?? (error as { statusCode?: number }).statusCode;
      sendStatus(res, status === 416 ? 416 : 404, status === 416 ? "Range not satisfiable" : "Not found");
    });
  };
}
