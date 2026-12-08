import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import type { Request, Response } from "express";
import { ObjectId } from "mongodb";
import { promises as fs } from "fs";
import { getMongoDb } from "@/server/mongodb";
import {
  applyContextCookies,
  resolveRequestContext,
  type RequestContext,
} from "@/server/auth-tracking/context";
import {
  USER_COMPANY_MEMBERSHIPS_COLLECTION,
  USERS_COLLECTION,
} from "@/server/auth-tracking/collections";
import { CLIENTS_COLLECTION } from "@/server/models/clientsModule";
import { TRANSACTIONS_COLLECTION, type TransactionDoc } from "./transactions.model";

/**
 * Central authorization for real-estate transactions.
 *
 * Every `/transactions/:id/...` route must go through `assertTransactionAccess`
 * before touching the transaction, its media, notes, OCR or PDF. Rules:
 *
 *  - Not signed in                          → 401
 *  - super_admin                            → any transaction
 *  - Same active company as the transaction → allowed, except company inspectors,
 *                                             who only see transactions assigned to them
 *  - User listed in `assignedInspectorIds`  → allowed, but always treated as an
 *                                             inspector (covers external/freelance inspectors)
 *  - Legacy transaction with no companyId   → only its creator (and super_admin)
 *  - Anything else                          → 404 (do not reveal that the id exists)
 *
 * Admin and inspector rights are worked out per transaction: being company_admin
 * of *another* company gives no admin rights here.
 */

const NOT_FOUND = { message: "المعاملة غير موجودة" };

/** Role string the freelance-inspector list uses (see `listFreelanceInspectors`). */
export const FREELANCE_INSPECTOR_ROLE = "Freelance Inspector";

export interface TransactionActor {
  context: RequestContext;
  userId: string;
  /** Active company of the session. */
  companyId: string | null;
  isSuperAdmin: boolean;
  /** company_admin of the *active* company (or super admin). */
  isCompanyAdmin: boolean;
  /** inspector in the active company, or a company-less user with the inspector role. */
  isInspector: boolean;
}

export type TransactionAccessDoc = Pick<
  TransactionDoc,
  "_id" | "companyId" | "assignedInspectorIds" | "createdByUserId"
>;

export interface TransactionAccess {
  actor: TransactionActor;
  tx: TransactionAccessDoc;
  /** May delete the transaction and moderate other people's notes. */
  canAdmin: boolean;
  /** Limited to inspector actions (no status, completion, inspectors or core fields). */
  actsAsInspector: boolean;
}

/** Builds the actor from an already-resolved request context. Throws 401/403. */
export function actorFromContext(
  context: RequestContext,
  options: { requireCompany?: boolean } = {},
): TransactionActor {
  const user = context.user;
  if (!user) throw new UnauthorizedException("يجب تسجيل الدخول.");
  if (context.isUserBlocked || user.isBlocked) {
    throw new ForbiddenException("الحساب موقوف.");
  }

  const isSuperAdmin = user.role === "super_admin";
  const companyId = context.company?._id ? String(context.company._id) : null;
  const memberRole = context.companyMembership?.role ?? null;

  if (options.requireCompany && !companyId && !isSuperAdmin) {
    throw new ForbiddenException("يجب اختيار الشركة النشطة أولاً.");
  }

  return {
    context,
    userId: user._id.toString(),
    companyId,
    isSuperAdmin,
    isCompanyAdmin: isSuperAdmin || memberRole === "company_admin",
    isInspector: memberRole === "inspector" || (!memberRole && user.role === "inspector"),
  };
}

export async function requireTransactionActor(
  req: Request,
  res?: Response,
  options: { requireCompany?: boolean } = {},
): Promise<TransactionActor> {
  const context = await resolveRequestContext(req);
  if (res) applyContextCookies(res, context);
  return actorFromContext(context, options);
}

/** Returns what this actor may do with the transaction, or null when it must look like a 404. */
export function resolveTransactionAccess(
  actor: TransactionActor,
  tx: TransactionAccessDoc,
): TransactionAccess | null {
  if (actor.isSuperAdmin) {
    return { actor, tx, canAdmin: true, actsAsInspector: false };
  }

  const assigned = (tx.assignedInspectorIds ?? []).map(String).includes(actor.userId);
  const txCompanyId = tx.companyId ? String(tx.companyId) : null;

  if (txCompanyId && actor.companyId && txCompanyId === actor.companyId) {
    if (actor.isInspector && !assigned) return null;
    return {
      actor,
      tx,
      canAdmin: actor.isCompanyAdmin,
      actsAsInspector: actor.isInspector && !actor.isCompanyAdmin,
    };
  }

  // Reached only through the assignment (external / freelance inspector, or a
  // member of another company): inspector rights only, whatever their role elsewhere.
  if (assigned) return { actor, tx, canAdmin: false, actsAsInspector: true };

  // Legacy rows created before companyId was stored: creator only.
  if (!txCompanyId && tx.createdByUserId && String(tx.createdByUserId) === actor.userId) {
    return { actor, tx, canAdmin: actor.isCompanyAdmin, actsAsInspector: actor.isInspector };
  }
  return null;
}

/** Kept for callers that only need a yes/no. */
export function canAccessTransaction(actor: TransactionActor, tx: TransactionAccessDoc): boolean {
  return resolveTransactionAccess(actor, tx) !== null;
}

export async function findTransactionAccessDoc(id: string): Promise<TransactionAccessDoc | null> {
  if (!ObjectId.isValid(id)) return null;
  const db = await getMongoDb();
  return db
    .collection<TransactionDoc>(TRANSACTIONS_COLLECTION)
    .findOne(
      { _id: new ObjectId(id) },
      { projection: { _id: 1, companyId: 1, assignedInspectorIds: 1, createdByUserId: 1 } },
    );
}

export async function assertTransactionAccess(
  req: Request,
  res: Response | undefined,
  id: string,
  options: { adminOnly?: boolean; noInspectors?: boolean } = {},
): Promise<TransactionAccess> {
  const actor = await requireTransactionActor(req, res);
  const tx = await findTransactionAccessDoc(id);
  const access = tx ? resolveTransactionAccess(actor, tx) : null;
  if (!access) throw new NotFoundException(NOT_FOUND);

  if (options.adminOnly && !access.canAdmin) {
    throw new ForbiddenException("هذا الإجراء متاح للمدير فقط.");
  }
  if (options.noInspectors && access.actsAsInspector) {
    throw new ForbiddenException("ليس لديك صلاحية لتنفيذ هذا الإجراء.");
  }
  return access;
}

/**
 * Which rows `GET /transactions` may return for this actor.
 * Super admin without an active company → every company (null/null).
 * Users without a company (external inspectors) → only transactions assigned to them.
 */
export function transactionListScope(actor: TransactionActor): {
  companyId: string | null;
  inspectorId: string | null;
} {
  if (actor.isSuperAdmin) return { companyId: actor.companyId, inspectorId: null };
  if (!actor.companyId) return { companyId: null, inspectorId: actor.userId };
  return {
    companyId: actor.companyId,
    inspectorId: actor.isInspector && !actor.isCompanyAdmin ? actor.userId : null,
  };
}

/**
 * Mongo filter for "belongs to this company". Older rows store companyId as a
 * string, newer ones as an ObjectId; null/missing (legacy) is allowed only when
 * `includeLegacy` is set.
 */
export function companyIdMatch(companyId: string, includeLegacy = false) {
  return {
    $in: [
      ...(ObjectId.isValid(companyId) ? [new ObjectId(companyId)] : []),
      companyId,
      ...(includeLegacy ? [null] : []),
    ],
  };
}

/** The client must belong to the transaction's company (legacy clients with no company are allowed). */
export async function assertClientInCompany(clientId: unknown, companyId: string | null) {
  const raw = typeof clientId === "string" ? clientId.trim() : "";
  if (!raw || !ObjectId.isValid(raw)) {
    throw new BadRequestException({ message: "العميل غير صالح" });
  }
  const filter: Record<string, unknown> = { _id: new ObjectId(raw) };
  if (companyId) filter.companyId = companyIdMatch(companyId, true);
  const db = await getMongoDb();
  const client = await db
    .collection(CLIENTS_COLLECTION)
    .findOne(filter, { projection: { _id: 1 } });
  if (!client) throw new BadRequestException({ message: "العميل غير موجود" });
}

/**
 * Inspector ids may only point at members of the transaction's company or at
 * freelance inspectors. Anyone else would be handed access to the transaction.
 */
export async function assertAssignableInspectors(
  inspectorIds: string[],
  companyId: string | null,
): Promise<void> {
  if (inspectorIds.length === 0) return;
  if (inspectorIds.some((id) => !ObjectId.isValid(id))) {
    throw new BadRequestException({ message: "معرّف مُعاين غير صالح" });
  }
  const oids = inspectorIds.map((id) => new ObjectId(id));
  const db = await getMongoDb();
  const allowed = new Set<string>();

  if (companyId && ObjectId.isValid(companyId)) {
    const members = await db
      .collection(USER_COMPANY_MEMBERSHIPS_COLLECTION)
      .find({ companyId: new ObjectId(companyId), userId: { $in: oids } }, { projection: { userId: 1 } })
      .toArray();
    for (const m of members) allowed.add(String(m.userId));
  }
  const freelancers = await db
    .collection(USERS_COLLECTION)
    .find(
      { _id: { $in: oids }, role: FREELANCE_INSPECTOR_ROLE, isBlocked: { $ne: true } },
      { projection: { _id: 1 } },
    )
    .toArray();
  for (const f of freelancers) allowed.add(String(f._id));

  if (inspectorIds.some((id) => !allowed.has(id))) {
    throw new BadRequestException({ message: "لا يمكن إسناد المعاملة لهذا المستخدم" });
  }
}

/** Removes files multer already wrote to disk when the request is rejected afterwards. */
export async function discardUploadedFiles(files: Express.Multer.File[] | undefined) {
  await Promise.all(
    (files ?? []).map((file) => (file?.path ? fs.unlink(file.path).catch(() => {}) : undefined)),
  );
}

/**
 * Fixed-window rate limit stored in Mongo (same approach as `support_limits`),
 * so it holds across multiple backend instances. Used for expensive endpoints
 * (Puppeteer PDF, Gemini OCR).
 */
let rateLimitIndexReady: Promise<unknown> | null = null;

export async function enforceRateLimit(key: string, limit: number, windowMs = 60_000) {
  const db = await getMongoDb();
  const collection = db.collection<{ _id: string; count: number; expiresAt: Date }>(
    "transaction_rate_limits",
  );
  rateLimitIndexReady ??= collection
    .createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 })
    .catch(() => undefined);
  await rateLimitIndexReady;

  const bucket = Math.floor(Date.now() / windowMs);
  const state = await collection.findOneAndUpdate(
    { _id: `${key}:${bucket}` },
    { $inc: { count: 1 }, $setOnInsert: { expiresAt: new Date((bucket + 2) * windowMs) } },
    { upsert: true, returnDocument: "after" },
  );
  if ((state?.count ?? 0) > limit) {
    throw new HttpException("طلبات كثيرة؛ حاول بعد قليل", HttpStatus.TOO_MANY_REQUESTS);
  }
}
