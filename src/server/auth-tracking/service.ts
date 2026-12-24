import type { Db, Filter } from "mongodb";
import { GridFSBucket, ObjectId } from "mongodb";
import type { Request } from "express";
import { timed } from "@/common/request-timing";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import { getMongoDb } from "@/server/mongodb";
import {
  CARS_HARAJ_COLLECTION,
  HARAJ_SCRAPE_COLLECTION,
} from "@/server/models/harajScrape";
import { SYARAH_COLLECTION, SYARAH_NEW_COLLECTION } from "@/server/models/syarah";
import {
  YALLA_MOTOR_LEGACY_COLLECTION,
  YALLA_MOTOR_NEW_CARS_COLLECTION,
  YALLA_MOTOR_USED_COLLECTION,
} from "@/server/models/yallaMotor";
import {
  ensureAuthTrackingInitialized,
  getAuthCollections,
} from "./collections";
import { authTrackingConfig } from "./config";
import {
  invalidateSystemConfigCache,
  getEffectiveSessionTimeoutMinutes,
  resolveRequestContext,
  type RequestContext,
} from "./context";
import { tryParseObjectId } from "@/common/object-id.util";
import { zodRequestMessage } from "@/common/zod-request-message";
import {
  createMvTrashEntry,
  diffRemovedEmbeddedItems,
  isMvProductRequest,
  mvTrashActorFromContext,
  mvTrashObjectId,
  onMvTrashRestored,
  registerMvTrashKind,
  trashEmbeddedRemovals,
  type MvEmbeddedSpec,
  type MvTrashEntry,
} from "@/machine-valuation/mv-trash";
import { hashPassword, randomId, verifyPassword } from "./crypto";
import { consumeRateLimit } from "./rate-limit";
import { deleteCachedSession, writeCachedSession } from "./session-store";
import type {
  ActivityDoc,
  AdminConfigDoc,
  CompanyDoc,
  CompanyAiReportTemplate,
  CompanyReportCustomGroup,
  CompanyReportCustomSection,
  CompanyReportDataModel,
  CompanyReportDataModelField,
  CompanyReportDataModelSection,
  CompanyReportSectionModel,
  CompanyReportSectionModelItem,
  CompanyReportSectionModelSection,
  CompanyMongoDoc,
  CompanyMembershipRole,
  CompanyReportDefaults,
  CompanyReportSystemTemplate,
  CompanyReportSystemTemplateDefinition,
  CompanyReportTemplateCanvasElement,
  CompanyReportSummaryTable,
  CompanyReportSummaryTableField,
  CompanyReportOnlySignatory,
  CompanyReportPptxTemplate,
  CompanyReportSignatoryRow,
  CompanyReportTemplateExcludedVariables,
  CompanyReportTemplateKind,
  CompanyReportTemplateVariableMapping,
  CompanyReportTemplateVariableMappings,
  CompanyReportWordTemplate,
  GuestAccessStatus,
  PublicUser,
  PublicUserProfile,
  SessionDoc,
  SessionPayloadInput,
  TrackingActionInput,
  UserCompanyMembershipDoc,
  UserCompanyMembershipMongoDoc,
  UserDoc,
  UserMongoDoc,
  UserProfileDoc,
  UserProfileMongoDoc,
  UserRole,
  ValueTechProductId,
} from "./types";
import { COMPANY_MEMBER_ROLES } from "./types";
import {
  buildDefaultCompanyReportDefaults,
  buildDefaultCompanyReportSectionModels,
} from "./company-report-defaults.constants";
import {
  formatReferenceNumber,
  resolveSerialNumberingSettings,
  sanitizePrefixLetters,
} from "@/organization/serial-numbering";

const COMPANY_MEMBERSHIP_ROLE_LABELS_AR: Record<CompanyMembershipRole, string> = {
  company_admin: "مدير الشركة",
  department_head: "رئيس قسم",
  valuer: "مقيم أساسي",
  associate_valuer: "مقيم منتسب",
  accredited_valuer: "مقيم معتمد",
  data_entry: "مدخل بيانات",
  reviewer: "مراجع",
  inspector: "معاين",
};

const VALUE_TECH_PRODUCT_IDS = [
  "real-estate-valuation",
  "machine-valuation",
  "evaluation-source",
  "value-tech-app",
  "asset-inventory",
  "asset-inspection",
] as const satisfies readonly ValueTechProductId[];

const VALUE_TECH_PRODUCT_ID_SET = new Set<string>(VALUE_TECH_PRODUCT_IDS);

function normalizeValueTechProductId(value: unknown): ValueTechProductId | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return VALUE_TECH_PRODUCT_ID_SET.has(trimmed) ? (trimmed as ValueTechProductId) : null;
}

function normalizeProductIds(value: unknown): ValueTechProductId[] {
  const raw = Array.isArray(value) ? value : [];
  const seen = new Set<ValueTechProductId>();
  const out: ValueTechProductId[] = [];
  for (const item of raw) {
    const productId = normalizeValueTechProductId(item);
    if (!productId || seen.has(productId)) continue;
    seen.add(productId);
    out.push(productId);
  }
  return out;
}

function readQueryString(request: Request, key: string): string | undefined {
  const value = request.query?.[key];
  if (Array.isArray(value)) return typeof value[0] === "string" ? value[0] : undefined;
  return typeof value === "string" ? value : undefined;
}

function readProductIdFromRequest(request: Request): ValueTechProductId | null {
  return normalizeValueTechProductId(readQueryString(request, "productId"));
}

function membershipProductIds(
  membership: UserCompanyMembershipMongoDoc | UserCompanyMembershipDoc | null | undefined,
  company: CompanyMongoDoc | null | undefined
): ValueTechProductId[] {
  const companyProductIds = normalizeProductIds(company?.valueTechProductIds);
  if (!membership) return companyProductIds;
  if (membership.role === "company_admin") return companyProductIds;
  const explicit = normalizeProductIds((membership as { productIds?: unknown }).productIds);
  if (explicit.length === 0) return companyProductIds;
  if (companyProductIds.length === 0) return [];
  return explicit.filter((id) => companyProductIds.includes(id));
}

function membershipHasProductAccess(
  membership: UserCompanyMembershipMongoDoc | UserCompanyMembershipDoc,
  productId: ValueTechProductId,
  company: CompanyMongoDoc | null | undefined
) {
  if (membership.role === "company_admin") return true;
  return membershipProductIds(membership, company).includes(productId);
}

function mergeProductIds(
  current: unknown,
  productId: ValueTechProductId | null,
  company: CompanyMongoDoc | null | undefined
): ValueTechProductId[] {
  const existing = normalizeProductIds(current);
  if (!productId) return existing;
  const companyProductIds = normalizeProductIds(company?.valueTechProductIds);
  if (companyProductIds.length > 0 && !companyProductIds.includes(productId)) {
    return existing;
  }
  return existing.includes(productId) ? existing : [...existing, productId];
}

export class HttpError extends Error {
  status: number;
  code: string;
  details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/**
 * خطأ تحقّق يشرح للمستخدم الحقل والقاعدة بالعربية بدل رسالة تقنية عامة.
 * `details.issues` تبقى للتشخيص في سجلات المتصفح.
 */
function invalidPayload(error: z.ZodError): HttpError {
  return new HttpError(400, "invalid_payload", zodRequestMessage(error), {
    issues: error.flatten(),
  });
}

type UsersCollection = ReturnType<typeof getAuthCollections>["users"];

function normalizePhoneIdentifier(value?: string | null): string | undefined {
  if (typeof value !== "string") return undefined;
  const raw = value.replace(/\u0000/g, "").trim();
  if (!raw) return undefined;

  const explicitInternationalPrefix = raw.startsWith("+") || raw.startsWith("00");
  let digits = raw.replace(/\D/g, "");
  if (raw.startsWith("00") && digits.startsWith("00")) {
    digits = digits.slice(2);
  }

  if (!explicitInternationalPrefix || digits.length < 6 || digits.length > 15 || digits.startsWith("0")) {
    return undefined;
  }
  return `+${digits}`;
}

function isValidPhoneIdentifier(value: string) {
  return Boolean(normalizePhoneIdentifier(value));
}

function requirePhoneIdentifier(value: string, message = "Phone number must include country code.") {
  const phone = normalizePhoneIdentifier(value);
  if (!phone) {
    throw new HttpError(400, "invalid_phone", message);
  }
  return phone;
}

function isSafeValuationReportName(value?: string | null): value is string {
  const normalized = normalizeOptionalText(value);
  if (!normalized) return false;
  // Login identifiers are phone numbers in the current system. A legacy
  // username is accepted only when it clearly looks like a person's name.
  return (
    !/[0-9\u0660-\u0669\u06f0-\u06f9]/.test(normalized) &&
    /[A-Za-z\u00c0-\u024f\u0600-\u06ff]/.test(normalized)
  );
}

function resolveValuationReportDisplayName(
  user: Pick<UserDoc, "username" | "valuationReportDisplayName">,
): string | null {
  const configured = normalizeOptionalText(user.valuationReportDisplayName);
  if (configured && isSafeValuationReportName(configured)) return configured;
  const legacyUsername = normalizeOptionalText(user.username);
  return legacyUsername && isSafeValuationReportName(legacyUsername) ? legacyUsername : null;
}

function phoneIdentifierVariants(phone: string, raw?: string) {
  const phoneDigits = phone.slice(1);
  const variants = new Set([phone, phoneDigits]);
  if (raw) variants.add(raw.trim());
  if (phoneDigits.startsWith("966")) {
    variants.add(`0${phoneDigits.slice(3)}`);
  }
  return [...variants].filter(Boolean);
}

async function assertPhoneIdentifierAvailable(
  users: UsersCollection,
  phone: string,
  excludeUserId?: UserMongoDoc["_id"]
) {
  const existing = await users.findOne({
    $or: [
      { usernameLower: phone.toLowerCase() },
      { phone: { $in: phoneIdentifierVariants(phone) } },
    ],
  });
  if (existing && (!excludeUserId || !existing._id.equals(excludeUserId))) {
    throw new HttpError(409, "phone_exists", "Phone number is already in use.");
  }
}

async function findUserByLoginIdentifier(users: UsersCollection, value: string) {
  const raw = value.trim();
  const phone = normalizePhoneIdentifier(raw);
  if (phone) {
    return users.findOne({
      $or: [
        { usernameLower: phone.toLowerCase() },
        { phone: { $in: phoneIdentifierVariants(phone, raw) } },
      ],
    });
  }
  return users.findOne({ usernameLower: raw.toLowerCase() });
}

const loginSchema = z.object({
  username: z.string().trim().min(3).max(64).optional(),
  phone: z.string().trim().min(3).max(64).optional(),
  password: z.string().min(1).max(128),
  rememberMe: z.boolean().optional(),
}).superRefine((data, ctx) => {
  if (!data.username?.trim() && !data.phone?.trim()) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["phone"],
      message: "أدخل رقم الجوال أو اسم المستخدم.",
    });
  }
});

const profileSchema = z.object({
  email: z.string().email().optional().nullable(),
  phone: z.string().max(32).optional().nullable(),
  valuationReportJobTitle: z.string().trim().max(160).optional().nullable(),
  valuationReportMembershipNo: z.string().trim().max(80).optional().nullable(),
  additionalInfo: z.record(z.unknown()).optional().nullable(),
});

const adminConfigSchema = z.object({
  guestAttemptLimit: z.number().int().min(0).max(1000).optional(),
  registrationRequired: z.boolean().optional(),
  sessionTimeoutMinutes: z.number().int().min(5).max(1440).optional(),
  dataRetentionDays: z.number().int().min(1).max(3650).optional(),
  enableTracking: z.boolean().optional(),
});

const adminUserActionSchema = z.object({
  action: z.enum(["block", "unblock", "force_logout"]),
  targetType: z.enum(["user", "identity"]),
  targetId: z.string().trim().min(1).max(128),
  identityIds: z.array(z.string().trim().min(1).max(128)).max(200).optional(),
  reason: z.string().trim().max(200).optional(),
});

const actionSchema = z.object({
  actionType: z.string().trim().min(1).max(100),
  actionDetails: z.record(z.unknown()).optional(),
  pageUrl: z.string().trim().max(2000).optional(),
  route: z.string().trim().max(200).optional(),
  timestamp: z.string().optional(),
});

function toIso(value?: Date | null) {
  return value ? value.toISOString() : null;
}

function isWithinHours(value: string | null, hours: number) {
  if (!value) return false;
  const timestamp = new Date(value).getTime();
  if (Number.isNaN(timestamp)) return false;
  return Date.now() - timestamp <= hours * 60 * 60 * 1000;
}

function readHeader(request: Request, name: string) {
  const value = request.headers[name.toLowerCase()];
  if (Array.isArray(value)) {
    return value[0] ?? null;
  }
  return typeof value === "string" ? value : null;
}

function readCookie(request: Request, name: string) {
  if (request.cookies && typeof request.cookies[name] === "string") {
    return request.cookies[name] as string;
  }
  const rawCookie = readHeader(request, "cookie");
  if (!rawCookie) return undefined;
  const cookies = rawCookie.split(";");
  for (const entry of cookies) {
    const [key, ...valueParts] = entry.trim().split("=");
    if (key === name) {
      return decodeURIComponent(valueParts.join("="));
    }
  }
  return undefined;
}

function resolveValueTechProductIds(
  user: UserMongoDoc,
  company: CompanyMongoDoc | null,
  membership?: UserCompanyMembershipMongoDoc | null
): string[] | null {
  if (user.role === "super_admin") return null;
  if (!company) return null;
  return membershipProductIds(membership ?? null, company);
}

function effectivePublicRole(
  user: UserMongoDoc,
  membership: UserCompanyMembershipMongoDoc | null
): UserRole {
  if (user.role === "super_admin") return "super_admin";
  if (membership) {
    const mr = membership.role as string;
    if (mr === "viewer") return "valuer";
    return membership.role;
  }
  const ur = user.role as string;
  if (ur === "viewer") return "valuer";
  return user.role;
}

function toPublicUser(
  user: UserMongoDoc | null,
  company: CompanyMongoDoc | null = null,
  opts?: {
    membership?: UserCompanyMembershipMongoDoc | null;
    allCompanyIds?: string[];
  }
): PublicUser | null {
  if (!user) return null;
  const companyIds =
    opts?.allCompanyIds ??
    (company ? [company._id.toString()] : []);
  return {
    id: user._id.toString(),
    username: user.username,
    email: user.email ?? null,
    phone: user.phone ?? null,
    valuationReportDisplayName: user.valuationReportDisplayName ?? null,
    valuationReportJobTitle: user.valuationReportJobTitle ?? null,
    valuationReportMembershipNo: user.valuationReportMembershipNo ?? null,
    role: effectivePublicRole(user, opts?.membership ?? null),
    companyId:
      company?._id.toString() ?? (user.company ? user.company.toString() : null),
    companyIds,
    companyName: company?.name ?? null,
    valueTechProductIds: resolveValueTechProductIds(user, company, opts?.membership ?? null),
    createdAt: user.createdAt.toISOString(),
    lastLoginAt: toIso(user.lastLoginAt),
  };
}

function toPublicUserProfile(
  doc: UserProfileMongoDoc | null,
  fallback?: { userId: UserMongoDoc["_id"]; email?: string | null; phone?: string | null; updatedAt: Date }
): PublicUserProfile | null {
  if (!doc && !fallback) return null;
  if (doc) {
    return {
      id: doc._id.toString(),
      userId: doc.userId.toString(),
      email: doc.email ?? null,
      phone: doc.phone ?? null,
      additionalInfo: doc.additionalInfo ?? null,
      updatedAt: doc.updatedAt.toISOString(),
    };
  }
  const f = fallback!;
  return {
    userId: f.userId.toString(),
    email: f.email ?? null,
    phone: f.phone ?? null,
    additionalInfo: null,
    updatedAt: f.updatedAt.toISOString(),
  };
}

function publicUserFromContext(context: RequestContext): PublicUser | null {
  if (!context.user) return null;
  const ids = context.companyMemberships.map((m) => m.companyId.toString());
  return toPublicUser(context.user, context.company, {
    membership: context.companyMembership,
    allCompanyIds: ids,
  });
}

function coerceDate(input?: string) {
  if (!input) return null;
  const date = new Date(input);
  if (Number.isNaN(date.getTime())) return null;
  return date;
}

function escapeRegex(input: string) {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeOptionalText(value?: string | null) {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim();
  return normalized.length > 0 ? normalized : undefined;
}

function isDuplicateKeyError(error: unknown) {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code?: number }).code === 11000
  );
}

const LEGACY_UNTAGGED_PRODUCT_ID: ValueTechProductId = "machine-valuation";

function reportOnlySignatoryMatchesProduct(
  row: Pick<CompanyReportOnlySignatory, "productIds">,
  productId: ValueTechProductId | null,
): boolean {
  if (!productId) return true; // no filter requested — show all
  const ids = row.productIds ?? [];
  // Untagged rows are not scoped to any single product — treat them as
  // available everywhere, rather than silently defaulting to
  // machine-valuation only.
  if (ids.length === 0) return true;
  return ids.includes(productId) || ids.includes("all" as ValueTechProductId);
}

function stripUnknown(input: Record<string, unknown> | undefined) {
  if (!input) return undefined;
  return JSON.parse(JSON.stringify(input)) as Record<string, unknown>;
}

function startOfDay(date = new Date()) {
  const output = new Date(date);
  output.setHours(0, 0, 0, 0);
  return output;
}

function startOfWeek(date = new Date()) {
  const output = startOfDay(date);
  const day = output.getDay();
  const diff = day === 0 ? 6 : day - 1;
  output.setDate(output.getDate() - diff);
  return output;
}

function startOfMonth(date = new Date()) {
  return new Date(date.getFullYear(), date.getMonth(), 1);
}

function toCsv(rows: Array<Array<string | number>>) {
  const escape = (value: string | number) => {
    const cell = String(value);
    if (/[",\r\n]/.test(cell)) {
      return `"${cell.replace(/"/g, '""')}"`;
    }
    return cell;
  };
  return rows.map((row) => row.map(escape).join(",")).join("\r\n");
}

type SourceStatsDateFieldMode = "date" | "epoch_seconds" | "epoch_mixed";

type SourceStatsDateFieldSpec = {
  path: string;
  mode?: SourceStatsDateFieldMode;
};

type SourceCollectionStatsSpec = {
  sourceId: string;
  sourceLabel: string;
  collectionName: string;
  collectionLabel: string;
  dateFields: SourceStatsDateFieldSpec[];
  priceFields: string[];
  imageFields: string[];
  phoneFields: string[];
};

type SourceCollectionAggregateRow = {
  totalRecords: number;
  oldestRecordAt: Date | null;
  newestRecordAt: Date | null;
  recordsInLast24Hours: number;
  recordsInLast7Days: number;
  recordsWithPrice: number;
  recordsWithImages: number;
  recordsWithPhone: number;
};

type SourceCollectionStatsRow = {
  sourceId: string;
  sourceLabel: string;
  collectionName: string;
  collectionLabel: string;
  totalRecords: number;
  oldestRecordAt: Date | null;
  newestRecordAt: Date | null;
  recordsInLast24Hours: number;
  recordsInLast7Days: number;
  recordsWithPrice: number;
  recordsWithImages: number;
  recordsWithPhone: number;
};

type RecordStatsSummary = {
  totalRecords: number;
  oldestRecordAt: Date | null;
  newestRecordAt: Date | null;
  recordsInLast24Hours: number;
  recordsInLast7Days: number;
};

const EPOCH_MILLISECONDS_THRESHOLD = 1_000_000_000_000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const ADMIN_ANALYTICS_CACHE_TTL_MS = 15_000;
const ADMIN_SOURCE_RECORD_STATS_CACHE_TTL_MS = 60_000;
const ADMIN_SOURCE_RECORD_STATS_PERSISTED_MAX_AGE_MS = 10 * 60 * 1000;
const ADMIN_METRICS_CACHE_COLLECTION = "admin_metrics_cache";
const ADMIN_SOURCE_RECORD_STATS_CACHE_KEY = "source_record_stats_v2";
const CARS_PAGE_HARAJ_TAG0 = "\u062d\u0631\u0627\u062c\u0020\u0627\u0644\u0633\u064a\u0627\u0631\u0627\u062a";
const CARS_PAGE_HARAJ_EXCLUDED_TAG1 = [
  "\u0642\u0637\u0639\u0020\u063a\u064a\u0627\u0631\u0020\u0648\u0645\u0644\u062d\u0642\u0627\u062a",
  "\u0634\u0627\u062d\u0646\u0627\u062a\u0020\u0648\u0645\u0639\u062f\u0627\u062a\u0020\u062b\u0642\u064a\u0644\u0629",
];

type AdminMetricsCacheDoc = {
  _id: string;
  payload: Record<string, unknown>;
  generatedAt: Date;
  updatedAt: Date;
};

const SOURCE_COLLECTION_STATS_SPECS: SourceCollectionStatsSpec[] = [
  {
    sourceId: "haraj",
    sourceLabel: "Haraj",
    collectionName: HARAJ_SCRAPE_COLLECTION,
    collectionLabel: "Haraj Primary",
    dateFields: [
      { path: "lastSeenAt", mode: "date" },
      { path: "firstSeenAt", mode: "date" },
      { path: "postDate", mode: "epoch_mixed" },
      { path: "item.updateDate", mode: "epoch_mixed" },
      { path: "item.postDate", mode: "epoch_mixed" },
    ],
    priceFields: ["priceNumeric", "item.price.numeric", "item.price.formattedPrice"],
    imageFields: ["hasImage", "imagesList", "item.imagesList"],
    phoneFields: ["phone"],
  },
  {
    sourceId: "haraj",
    sourceLabel: "Haraj",
    collectionName: CARS_HARAJ_COLLECTION,
    collectionLabel: "CarsHaraj",
    dateFields: [
      { path: "lastSeenAt", mode: "date" },
      { path: "firstSeenAt", mode: "date" },
      { path: "postDate", mode: "epoch_mixed" },
      { path: "item.updateDate", mode: "epoch_mixed" },
      { path: "item.postDate", mode: "epoch_mixed" },
    ],
    priceFields: ["priceNumeric", "item.price.numeric", "item.price.formattedPrice"],
    imageFields: ["hasImage", "imagesList", "item.imagesList"],
    phoneFields: ["phone"],
  },
  {
    sourceId: "yallamotor",
    sourceLabel: "YallaMotor",
    collectionName: YALLA_MOTOR_LEGACY_COLLECTION,
    collectionLabel: "Yalla Legacy",
    dateFields: [
      { path: "detailScrapedAt", mode: "date" },
      { path: "scrapedAt", mode: "date" },
      { path: "fetchedAt", mode: "date" },
      { path: "lastSeenAt", mode: "date" },
    ],
    priceFields: ["price", "cardPriceText", "priceComparison.markerPrice", "detail.priceBox"],
    imageFields: ["images", "detail.images"],
    phoneFields: ["phone"],
  },
  {
    sourceId: "yallamotor",
    sourceLabel: "YallaMotor",
    collectionName: YALLA_MOTOR_USED_COLLECTION,
    collectionLabel: "Yalla Used",
    dateFields: [
      { path: "detailScrapedAt", mode: "date" },
      { path: "scrapedAt", mode: "date" },
      { path: "fetchedAt", mode: "date" },
      { path: "lastSeenAt", mode: "date" },
    ],
    priceFields: ["price", "cardPriceText", "priceComparison.markerPrice", "detail.priceBox"],
    imageFields: ["images", "detail.images"],
    phoneFields: ["phone"],
  },
  {
    sourceId: "yallamotor",
    sourceLabel: "YallaMotor",
    collectionName: YALLA_MOTOR_NEW_CARS_COLLECTION,
    collectionLabel: "Yalla New Cars",
    dateFields: [
      { path: "detailScrapedAt", mode: "date" },
      { path: "scrapedAt", mode: "date" },
      { path: "fetchedAt", mode: "date" },
      { path: "lastSeenAt", mode: "date" },
    ],
    priceFields: ["price", "cardPriceText", "priceComparison.markerPrice", "detail.priceBox"],
    imageFields: ["images", "detail.images"],
    phoneFields: ["phone"],
  },
  {
    sourceId: "syarah",
    sourceLabel: "Syarah",
    collectionName: SYARAH_COLLECTION,
    collectionLabel: "Syarah",
    dateFields: [{ path: "fetchedAt", mode: "epoch_mixed" }],
    priceFields: ["price_cash", "price_monthly"],
    imageFields: ["images", "featured_image"],
    phoneFields: [],
  },
  {
    sourceId: "syarah",
    sourceLabel: "Syarah",
    collectionName: SYARAH_NEW_COLLECTION,
    collectionLabel: "Syarah New",
    dateFields: [{ path: "fetchedAt", mode: "epoch_mixed" }],
    priceFields: ["price_cash", "price_monthly"],
    imageFields: ["images", "featured_image"],
    phoneFields: [],
  },
];

function roundToSingleDecimal(value: number) {
  return Math.round(value * 10) / 10;
}

function toCoveragePercentage(part: number, whole: number) {
  if (!whole) return 0;
  return roundToSingleDecimal((part / whole) * 100);
}

function pickOldestDate(values: Array<Date | null>) {
  return values.reduce<Date | null>((oldest, value) => {
    if (!value) return oldest;
    if (!oldest) return value;
    return value.getTime() < oldest.getTime() ? value : oldest;
  }, null);
}

function pickNewestDate(values: Array<Date | null>) {
  return values.reduce<Date | null>((newest, value) => {
    if (!value) return newest;
    if (!newest) return value;
    return value.getTime() > newest.getTime() ? value : newest;
  }, null);
}

function buildDateFieldExpression(spec: SourceStatsDateFieldSpec): Record<string, unknown> {
  const fieldValue = `$${spec.path}`;
  if (spec.mode === "epoch_seconds" || spec.mode === "epoch_mixed") {
    return {
      $let: {
        vars: {
          numericValue: {
            $convert: {
              input: fieldValue,
              to: "double",
              onError: null,
              onNull: null,
            },
          },
          directDate: {
            $convert: {
              input: fieldValue,
              to: "date",
              onError: null,
              onNull: null,
            },
          },
        },
        in: {
          $ifNull: [
            {
              $convert: {
                input: {
                  $cond: [
                    { $eq: ["$$numericValue", null] },
                    null,
                    spec.mode === "epoch_seconds"
                      ? { $multiply: ["$$numericValue", 1000] }
                      : {
                          $cond: [
                            { $gt: ["$$numericValue", EPOCH_MILLISECONDS_THRESHOLD] },
                            "$$numericValue",
                            { $multiply: ["$$numericValue", 1000] },
                          ],
                        },
                  ],
                },
                to: "date",
                onError: null,
                onNull: null,
              },
            },
            "$$directDate",
          ],
        },
      },
    };
  }

  return {
    $convert: {
      input: fieldValue,
      to: "date",
      onError: null,
      onNull: null,
    },
  };
}

function buildDateExpression(
  dateFields: SourceStatsDateFieldSpec[]
): Record<string, unknown> | null {
  const [firstField, ...otherFields] = dateFields.map((field) =>
    buildDateFieldExpression(field)
  );
  if (!firstField) return null;
  return otherFields.reduce<Record<string, unknown>>(
    (expression, candidate) => ({
      $ifNull: [expression, candidate],
    }),
    firstField
  );
}

function buildFieldHasDataExpression(path: string): Record<string, unknown> {
  const fieldValue = `$${path}`;
  return {
    $let: {
      vars: {
        value: fieldValue,
        valueType: { $type: fieldValue },
      },
      in: {
        $switch: {
          branches: [
            {
              case: { $in: ["$$valueType", ["missing", "null", "undefined"]] },
              then: false,
            },
            {
              case: { $eq: ["$$valueType", "bool"] },
              then: "$$value",
            },
            {
              case: { $eq: ["$$valueType", "array"] },
              then: { $gt: [{ $size: "$$value" }, 0] },
            },
            {
              case: { $eq: ["$$valueType", "object"] },
              then: { $gt: [{ $size: { $objectToArray: "$$value" } }, 0] },
            },
            {
              case: { $eq: ["$$valueType", "string"] },
              then: {
                $gt: [{ $strLenCP: { $trim: { input: "$$value" } } }, 0],
              },
            },
            {
              case: {
                $in: ["$$valueType", ["int", "long", "double", "decimal"]],
              },
              then: { $ne: ["$$value", 0] },
            },
            {
              case: { $eq: ["$$valueType", "date"] },
              then: true,
            },
          ],
          default: true,
        },
      },
    },
  };
}

function buildAnyFieldHasDataExpression(paths: string[]): Record<string, unknown> {
  if (!paths.length) {
    return {
      $literal: false,
    };
  }
  const checks = paths.map((path) => buildFieldHasDataExpression(path));
  if (checks.length === 1) {
    return checks[0];
  }
  return {
    $or: checks,
  };
}

async function collectSourceCollectionStats(
  db: Db,
  spec: SourceCollectionStatsSpec,
  generatedAt: Date,
  filter: Filter<Record<string, unknown>> = {}
): Promise<SourceCollectionStatsRow> {
  const collection = db.collection<Record<string, unknown>>(spec.collectionName);
  const dateExpression = buildDateExpression(spec.dateFields);
  const hasPriceExpression = buildAnyFieldHasDataExpression(spec.priceFields);
  const hasImageExpression = buildAnyFieldHasDataExpression(spec.imageFields);
  const hasPhoneExpression = buildAnyFieldHasDataExpression(spec.phoneFields);
  const since24Hours = new Date(generatedAt.getTime() - ONE_DAY_MS);
  const since7Days = new Date(generatedAt.getTime() - ONE_DAY_MS * 7);
  const pipeline: Record<string, unknown>[] = [];
  if (Object.keys(filter).length > 0) {
    pipeline.push({
      $match: filter,
    });
  }
  pipeline.push(
    {
      $project: {
        statsDate: dateExpression,
        hasPrice: hasPriceExpression,
        hasImages: hasImageExpression,
        hasPhone: hasPhoneExpression,
      },
    },
    {
      $group: {
        _id: null,
        totalRecords: { $sum: 1 },
        oldestRecordAt: { $min: "$statsDate" },
        newestRecordAt: { $max: "$statsDate" },
        recordsInLast24Hours: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $ne: ["$statsDate", null] },
                  { $gte: ["$statsDate", since24Hours] },
                ],
              },
              1,
              0,
            ],
          },
        },
        recordsInLast7Days: {
          $sum: {
            $cond: [
              {
                $and: [
                  { $ne: ["$statsDate", null] },
                  { $gte: ["$statsDate", since7Days] },
                ],
              },
              1,
              0,
            ],
          },
        },
        recordsWithPrice: {
          $sum: {
            $cond: ["$hasPrice", 1, 0],
          },
        },
        recordsWithImages: {
          $sum: {
            $cond: ["$hasImages", 1, 0],
          },
        },
        recordsWithPhone: {
          $sum: {
            $cond: ["$hasPhone", 1, 0],
          },
        },
      },
    }
  );

  const [aggregate] = await collection
    .aggregate<SourceCollectionAggregateRow>(pipeline)
    .toArray();

  const fallback: SourceCollectionAggregateRow = {
    totalRecords: 0,
    oldestRecordAt: null,
    newestRecordAt: null,
    recordsInLast24Hours: 0,
    recordsInLast7Days: 0,
    recordsWithPrice: 0,
    recordsWithImages: 0,
    recordsWithPhone: 0,
  };
  const row = aggregate ?? fallback;

  return {
    sourceId: spec.sourceId,
    sourceLabel: spec.sourceLabel,
    collectionName: spec.collectionName,
    collectionLabel: spec.collectionLabel,
    totalRecords: row.totalRecords ?? 0,
    oldestRecordAt: row.oldestRecordAt ?? null,
    newestRecordAt: row.newestRecordAt ?? null,
    recordsInLast24Hours: row.recordsInLast24Hours ?? 0,
    recordsInLast7Days: row.recordsInLast7Days ?? 0,
    recordsWithPrice: row.recordsWithPrice ?? 0,
    recordsWithImages: row.recordsWithImages ?? 0,
    recordsWithPhone: row.recordsWithPhone ?? 0,
  };
}

function summarizeRecordStats(
  rows: Array<
    Pick<
      SourceCollectionStatsRow,
      "totalRecords" | "oldestRecordAt" | "newestRecordAt" | "recordsInLast24Hours" | "recordsInLast7Days"
    >
  >
): RecordStatsSummary {
  return {
    totalRecords: rows.reduce((sum, row) => sum + row.totalRecords, 0),
    oldestRecordAt: pickOldestDate(rows.map((row) => row.oldestRecordAt)),
    newestRecordAt: pickNewestDate(rows.map((row) => row.newestRecordAt)),
    recordsInLast24Hours: rows.reduce((sum, row) => sum + row.recordsInLast24Hours, 0),
    recordsInLast7Days: rows.reduce((sum, row) => sum + row.recordsInLast7Days, 0),
  };
}

function buildCarsPageHarajFilter(): Filter<Record<string, unknown>> {
  return {
    $and: [
      {
        $or: [
          { "tags.0": CARS_PAGE_HARAJ_TAG0 },
          { "item.tags.0": CARS_PAGE_HARAJ_TAG0 },
        ],
      },
      {
        $nor: [
          { "tags.1": { $in: CARS_PAGE_HARAJ_EXCLUDED_TAG1 } },
          { "item.tags.1": { $in: CARS_PAGE_HARAJ_EXCLUDED_TAG1 } },
          { "gql.posts.json.data.posts.items.tags.1": { $in: CARS_PAGE_HARAJ_EXCLUDED_TAG1 } },
        ],
      },
    ],
  };
}

type PayloadCacheEntry<T> = {
  payload: T | null;
  expiresAt: number;
  inFlight: Promise<T> | null;
};

function createPayloadCache<T>(): PayloadCacheEntry<T> {
  return {
    payload: null,
    expiresAt: 0,
    inFlight: null,
  };
}

async function resolveCachedPayload<T>(
  cache: PayloadCacheEntry<T>,
  ttlMs: number,
  loader: () => Promise<T>
): Promise<T> {
  const now = Date.now();
  if (cache.payload) {
    if (cache.expiresAt > now) {
      return cache.payload;
    }

    if (!cache.inFlight) {
      cache.inFlight = loader()
        .then((payload) => {
          cache.payload = payload;
          cache.expiresAt = Date.now() + ttlMs;
          return payload;
        })
        .catch(() => cache.payload as T)
        .finally(() => {
          cache.inFlight = null;
        });
    }

    return cache.payload;
  }

  if (cache.inFlight) {
    return cache.inFlight;
  }

  cache.inFlight = loader()
    .then((payload) => {
      cache.payload = payload;
      cache.expiresAt = Date.now() + ttlMs;
      return payload;
    })
    .finally(() => {
      cache.inFlight = null;
    });

  return cache.inFlight;
}

const adminAnalyticsPayloadCache = createPayloadCache<Record<string, unknown>>();
const adminSourceRecordStatsPayloadCache = createPayloadCache<Record<string, unknown>>();

export function assertCsrf(request: Request) {
  const csrfCookie = readCookie(request, authTrackingConfig.csrfCookieName);
  const csrfHeader = readHeader(request, "x-csrf-token");
  if (!csrfCookie || !csrfHeader || csrfCookie !== csrfHeader) {
    throw new HttpError(403, "csrf_invalid", "Invalid CSRF token.");
  }
}

async function writeSessionPatch(sessionId: string, patch: Partial<SessionDoc>) {
  const db = await getMongoDb();
  const { sessions } = getAuthCollections(db);
  await sessions.updateOne(
    { _id: sessionId },
    {
      $set: patch,
    }
  );
}

async function resolveGuestAccessStatus(
  identityId: string,
  config: AdminConfigDoc
): Promise<GuestAccessStatus> {
  const db = await getMongoDb();
  const { guestAttempts, blockedEntities } = getAuthCollections(db);
  const [attemptDoc, blockedIdentity] = await Promise.all([
    guestAttempts.findOne({ identityId }),
    blockedEntities.findOne({ entityType: "identity", entityId: identityId }),
  ]);
  return guestAccessStatusOf(attemptDoc, Boolean(blockedIdentity), config);
}

/** نفس ‎resolveGuestAccessStatus‎ من قراءات تمت بالفعل (سياق الطلب يقرأ نفس الوثيقتين). */
function guestAccessStatusOf(
  attemptDoc: { attemptCount?: number } | null,
  isBlocked: boolean,
  config: AdminConfigDoc
): GuestAccessStatus {
  const attemptsUsed = attemptDoc?.attemptCount ?? 0;
  const limit = config.guestAttemptLimit;
  const attemptsRemaining = Math.max(limit - attemptsUsed, 0);
  return {
    limit,
    attemptsUsed,
    attemptsRemaining,
    registrationRequired: config.registrationRequired,
    isBlocked,
  };
}

export async function enforceGuestAccess(
  request: Request,
  options?: { incrementAttempt?: boolean; attemptReason?: string }
) {
  const context = await resolveRequestContext(request);
  if (context.isIdentityBlocked) {
    throw new HttpError(403, "identity_blocked", "Access blocked by administrator.");
  }
  if (context.isUserBlocked) {
    throw new HttpError(403, "user_blocked", "User account is blocked.");
  }
  if (context.user) {
    return {
      context,
      guest: await resolveGuestAccessStatus(context.identityId, context.config),
    };
  }

  const db = await getMongoDb();
  const { guestAttempts } = getAuthCollections(db);

  const usedAttempts = context.guestAttempts?.attemptCount ?? 0;
  const limit = context.config.guestAttemptLimit;
  if (context.config.registrationRequired && usedAttempts >= limit) {
    throw new HttpError(
      403,
      "registration_required",
      "Guest attempts exhausted. Registration is required.",
      {
        attemptsUsed: usedAttempts,
        attemptLimit: limit,
      }
    );
  }

  let nextAttempts = usedAttempts;
  if (options?.incrementAttempt) {
    nextAttempts += 1;
    const now = new Date();
    await guestAttempts.updateOne(
      { identityId: context.identityId },
      {
        $setOnInsert: {
          identityId: context.identityId,
          firstVisit: now,
        },
        $set: {
          fingerprintId: context.fingerprintId,
          lastVisit: now,
        },
        $inc: {
          attemptCount: 1,
        },
      },
      { upsert: true }
    );

    await recordActivities(context.session._id, context.identityId, null, [
      {
        actionType: "guest_attempt",
        actionDetails: {
          reason: options.attemptReason ?? "generic",
          attemptCount: nextAttempts,
        },
      },
    ]);
  }

  return {
    context,
    guest: {
      limit,
      attemptsUsed: nextAttempts,
      attemptsRemaining: Math.max(limit - nextAttempts, 0),
      registrationRequired: context.config.registrationRequired,
      isBlocked: false,
    } satisfies GuestAccessStatus,
  };
}

export async function recordActivities(
  sessionId: string,
  identityId: string,
  userId: string | import("mongodb").ObjectId | null,
  actions: TrackingActionInput[],
  requestMeta?: {
    userAgent?: string;
    ipAddress?: string;
    referrer?: string | null;
  }
) {
  await ensureAuthTrackingInitialized();
  if (!actions.length) return { inserted: 0 };
  const db = await getMongoDb();
  const { activities } = getAuthCollections(db);

  const userIdStr =
    userId === null || userId === undefined
      ? null
      : typeof userId === "string"
        ? userId
        : userId.toString();

  const docs = actions
    .slice(0, 100)
    .map<ActivityDoc | null>((action) => {
      const parsed = actionSchema.safeParse(action);
      if (!parsed.success) return null;
      const value = parsed.data;
      return {
        activityId: randomId(),
        userIdentifier: identityId,
        userId: userIdStr,
        sessionId,
        actionType: value.actionType,
        actionDetails: stripUnknown(value.actionDetails),
        timestamp: coerceDate(value.timestamp) ?? new Date(),
        pageUrl: value.pageUrl,
        route: value.route,
        referrer: requestMeta?.referrer ?? null,
        userAgent: requestMeta?.userAgent,
        ipAddress: requestMeta?.ipAddress,
      };
    });

  const normalizedDocs = docs.filter((doc): doc is ActivityDoc => doc !== null);
  if (!normalizedDocs.length) return { inserted: 0 };
  await activities.insertMany(normalizedDocs, { ordered: false });
  return { inserted: normalizedDocs.length };
}

export async function handleSessionPayload(
  request: Request,
  payload: SessionPayloadInput
) {
  const context = await resolveRequestContext(request, payload);
  if (context.isIdentityBlocked) {
    throw new HttpError(403, "identity_blocked", "Access blocked by administrator.");
  }
  if (context.isUserBlocked) {
    throw new HttpError(403, "user_blocked", "User account is blocked.");
  }

  const now = new Date();
  const activeMs = Math.max(0, Number(payload.activeMs ?? 0));
  const idleMs = Math.max(0, Number(payload.idleMs ?? 0));
  const durationMs =
    Number(payload.durationMs ?? 0) ||
    now.getTime() - new Date(context.session.startTime).getTime();

  const sessionPatch: Partial<SessionDoc> = {
    lastSeenAt: now,
    durationMs: Math.max(context.session.durationMs ?? 0, durationMs),
    activeMs: Math.max(context.session.activeMs ?? 0, activeMs),
    idleMs: Math.max(context.session.idleMs ?? 0, idleMs),
    referrer: payload.referrer ?? context.session.referrer ?? null,
    fingerprintId: context.fingerprintId,
    geo: context.geo,
    device: context.device,
    localBackupId: payload.localBackupId ?? context.session.localBackupId ?? null,
    userAgent: context.userAgent,
  };

  if (payload.eventType === "end") {
    sessionPatch.isActive = false;
    sessionPatch.endTime = now;
  } else {
    sessionPatch.isActive = true;
    sessionPatch.endTime = null;
  }

  await writeSessionPatch(context.session._id, sessionPatch);
  const nextSession = {
    ...context.session,
    ...sessionPatch,
  } as SessionDoc;
  await writeCachedSession(nextSession);

  await recordActivities(
    context.session._id,
    context.identityId,
    context.user?._id ?? null,
    [
      {
        actionType: `session_${payload.eventType}`,
        actionDetails: {
          activeMs,
          idleMs,
          durationMs: sessionPatch.durationMs,
        },
        pageUrl: payload.pageUrl,
        route: payload.pageUrl,
      },
    ],
    {
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      referrer: payload.referrer ?? null,
    }
  );

  const guestAccess = await resolveGuestAccessStatus(context.identityId, context.config);

  return {
    context,
    payload: {
      session: {
        id: context.session._id,
        startedAt: context.session.startTime.toISOString(),
        lastSeenAt: now.toISOString(),
        isActive: payload.eventType !== "end",
      },
      user: publicUserFromContext(context),
      profile: toPublicUserProfile(
        context.profile,
        context.user
          ? {
              userId: context.user._id,
              email: context.user.email ?? null,
              phone: context.user.phone ?? null,
              updatedAt: context.user.updatedAt,
            }
          : undefined,
      ),
      guestAccess,
      config: {
        guestAttemptLimit: context.config.guestAttemptLimit,
        registrationRequired: context.config.registrationRequired,
        sessionTimeoutMinutes: getEffectiveSessionTimeoutMinutes(
          context.config.sessionTimeoutMinutes
        ),
        dataRetentionDays: context.config.dataRetentionDays,
        enableTracking: context.config.enableTracking,
      },
      csrfToken: context.cookieState.csrfToken,
    },
  };
}

export async function getSessionSnapshot(request: Request) {
  const context = await timed("me.context", () => resolveRequestContext(request));
  // سياق الطلب قرأ للتو محاولات الزائر والحظر لنفس الهوية: لا حاجة لقراءتهما مرة ثانية.
  const guestAccess = guestAccessStatusOf(context.guestAttempts, context.isIdentityBlocked, context.config);
  return {
    context,
    payload: {
      user: publicUserFromContext(context),
      profile: toPublicUserProfile(
        context.profile,
        context.user
          ? {
              userId: context.user._id,
              email: context.user.email ?? null,
              phone: context.user.phone ?? null,
              updatedAt: context.user.updatedAt,
            }
          : undefined,
      ),
      guestAccess,
      session: {
        id: context.session._id,
        startedAt: context.session.startTime.toISOString(),
        lastSeenAt: context.session.lastSeenAt.toISOString(),
        isActive: context.session.isActive,
      },
      config: {
        guestAttemptLimit: context.config.guestAttemptLimit,
        registrationRequired: context.config.registrationRequired,
        sessionTimeoutMinutes: getEffectiveSessionTimeoutMinutes(
          context.config.sessionTimeoutMinutes
        ),
        dataRetentionDays: context.config.dataRetentionDays,
        enableTracking: context.config.enableTracking,
      },
      csrfToken: context.cookieState.csrfToken,
    },
  };
}

export async function registerUser(request: Request, _body: unknown): Promise<void> {
  await resolveRequestContext(request);
  throw new HttpError(
    403,
    "registration_disabled",
    "تم تعطيل التسجيل الذاتي. يُنشئ المسؤول الحسابات من لوحة السوبر أدمن."
  );
}

export async function loginUser(
  request: Request,
  body: unknown
) {
  const context = await resolveRequestContext(request);
  if (context.isIdentityBlocked) {
    throw new HttpError(403, "identity_blocked", "Access blocked by administrator.");
  }
  const parsed = loginSchema.safeParse(body);
  if (!parsed.success) {
    throw invalidPayload(parsed.error);
  }
  const payload = parsed.data;
  const limiter = consumeRateLimit(`${context.ipAddress}:login`, {
    limit: 30,
    windowMs: 10 * 60 * 1000,
  });
  if (!limiter.allowed) {
    throw new HttpError(429, "rate_limited", "Too many login attempts.");
  }

  const db = await getMongoDb();
  const { users, userProfiles, sessions, companies, userCompanyMemberships } =
    getAuthCollections(db);

  const loginIdentifier = (payload.phone ?? payload.username ?? "").trim();
  const user = await findUserByLoginIdentifier(users, loginIdentifier);
  if (!user) {
    throw new HttpError(401, "invalid_credentials", "Invalid phone number or password.");
  }
  if (user.isBlocked) {
    throw new HttpError(403, "user_blocked", "User account is blocked.");
  }

  const validPassword = await verifyPassword(payload.password, user.passwordHash);
  if (!validPassword) {
    throw new HttpError(401, "invalid_credentials", "Invalid phone number or password.");
  }

  const now = new Date();
  await users.updateOne(
    { _id: user._id },
    {
      $set: {
        lastLoginAt: now,
        updatedAt: now,
      },
    }
  );

  const memberships = await userCompanyMemberships.find({ userId: user._id }).toArray();
  const activeCompanyId =
    user.role === "super_admin" ? null : memberships[0]?.companyId ?? null;

  await sessions.updateOne(
    { _id: context.session._id },
    {
      $set: {
        userId: user._id,
        activeCompanyId,
        isRemembered: Boolean(payload.rememberMe),
        lastSeenAt: now,
      },
    }
  );

  const nextSession = {
    ...context.session,
    userId: user._id,
    activeCompanyId,
    isRemembered: Boolean(payload.rememberMe),
    lastSeenAt: now,
  } as SessionDoc;
  await writeCachedSession(
    nextSession,
    getEffectiveSessionTimeoutMinutes(context.config.sessionTimeoutMinutes) * 60
  );

  const profile = await userProfiles.findOne({ userId: user._id });
  await recordActivities(
    context.session._id,
    context.identityId,
    user._id,
    [
      {
        actionType: "auth_login",
        actionDetails: {
          rememberMe: Boolean(payload.rememberMe),
        },
      },
    ],
    {
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      referrer: readHeader(request, "referer"),
    }
  );

  const guestAccess = await resolveGuestAccessStatus(context.identityId, context.config);

  let company: CompanyMongoDoc | null = null;
  let membership: UserCompanyMembershipMongoDoc | null = null;
  if (user.role === "super_admin") {
    company = null;
  } else if (memberships.length > 0) {
    const cid = activeCompanyId ?? memberships[0]!.companyId;
    membership =
      memberships.find((m) => m.companyId.equals(cid)) ?? memberships[0] ?? null;
    company = cid ? await companies.findOne({ _id: cid }) : null;
  }

  return {
    context,
    user: toPublicUser(
      {
        ...user,
        lastLoginAt: now,
      },
      company,
      {
        membership,
        allCompanyIds: memberships.map((m) => m.companyId.toString()),
      }
    ),
    profile: toPublicUserProfile(profile, {
      userId: user._id,
      email: user.email ?? null,
      phone: user.phone ?? null,
      updatedAt: user.updatedAt,
    }),
    rememberMe: Boolean(payload.rememberMe),
    guestAccess,
  };
}

export async function logoutUser(request: Request) {
  const context = await resolveRequestContext(request);
  const now = new Date();
  await writeSessionPatch(context.session._id, {
    userId: null,
    activeCompanyId: null,
    isActive: false,
    endTime: now,
    lastSeenAt: now,
    durationMs: Math.max(
      context.session.durationMs,
      now.getTime() - new Date(context.session.startTime).getTime()
    ),
  });

  await deleteCachedSession(context.session._id);
  await recordActivities(
    context.session._id,
    context.identityId,
    context.user?._id ?? null,
    [{ actionType: "auth_logout" }],
    {
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      referrer: readHeader(request, "referer"),
    }
  );

  return {
    context,
  };
}

export async function getUserProfile(request: Request) {
  const context = await resolveRequestContext(request);
  if (!context.user) {
    throw new HttpError(401, "not_authenticated", "Authentication required.");
  }
  if (context.isUserBlocked) {
    throw new HttpError(403, "user_blocked", "User account is blocked.");
  }

  const profile = toPublicUserProfile(context.profile, {
    userId: context.user._id,
    email: context.user.email ?? null,
    phone: context.user.phone ?? null,
    updatedAt: context.user.updatedAt,
  });

  return {
    context,
    payload: {
      user: publicUserFromContext(context),
      profile,
    },
  };
}

/** حقول العضو التي تظهر في ملف التقرير (المفوّض بالتوقيع). */
const MEMBER_REPORT_IDENTITY_KEYS = [
  "valuationReportDisplayName",
  "valuationReportJobTitle",
  "valuationReportMembershipNo",
  "valuationReportSignatureDataUrl",
] as const;
type MemberReportIdentity = Partial<Pick<UserDoc, (typeof MEMBER_REPORT_IDENTITY_KEYS)[number] | "username">>;

/** هل يغيّر ‎next‎ قيمة فعلية من حقول العضو في التقرير؟ حقل غير مُرسل لا يُعد تغييرًا. */
function changesMemberReportIdentity(current: MemberReportIdentity | null | undefined, next: MemberReportIdentity): boolean {
  const changed = MEMBER_REPORT_IDENTITY_KEYS.some(
    (key) => Object.prototype.hasOwnProperty.call(next, key) && (next[key] ?? null) !== (current?.[key] ?? null),
  );
  if (changed || !Object.prototype.hasOwnProperty.call(next, "username")) return changed;
  // اسم الدخول القديم يُطبع بدل الاسم إن لم يُحدَّد اسم للتقرير وكان اسمًا لا رقم هاتف
  const displayName = Object.prototype.hasOwnProperty.call(next, "valuationReportDisplayName")
    ? next.valuationReportDisplayName
    : current?.valuationReportDisplayName;
  const printedBefore = resolveValuationReportDisplayName({
    username: current?.username ?? "",
    valuationReportDisplayName: current?.valuationReportDisplayName,
  });
  const printedAfter = resolveValuationReportDisplayName({ username: next.username ?? "", valuationReportDisplayName: displayName });
  return printedBefore !== printedAfter;
}

/**
 * بيانات تُطبع في تقارير الشركة تغيّرت خارج حفظ إعدادات التقرير (الشعار، السجل التجاري، اسم الشركة،
 * من يظهر في جدول معدّي التقرير…): ملف ‎PDF‎ أُنشئ قبل ذلك لا يُعتمد في «قيمة».
 */
async function markCompanyReportSettingsChanged(db: Db, companyIds: ObjectId[], at: Date = new Date()) {
  if (companyIds.length === 0) return;
  await getAuthCollections(db).companies.updateMany(
    { _id: { $in: companyIds } },
    { $set: { reportSettingsUpdatedAt: at } },
  );
}

/**
 * هل يظهر العضو في جدول معدّي التقرير لنظام الآلات والمعدات؟ نفس شرط ‎resolveReportPreparers‎
 * (word-template-merge.service.ts): المدير، أو عضوية بلا أنظمة محددة، أو تشمل هذا النظام.
 */
function membershipShownInMvReports(role: string | null | undefined, productIds: unknown): boolean {
  return (
    role === "company_admin" ||
    !Array.isArray(productIds) ||
    productIds.length === 0 ||
    productIds.includes("machine-valuation")
  );
}

/**
 * العضو يظهر في تقارير كل شركاته: تغيّر اسمه أو مسماه أو عضويته أو توقيعه يُسجَّل في
 * ‎reportSettingsUpdatedAt‎ لكل شركة هو عضو فيها، فلا يُعتمد في «قيمة» ملف ‎PDF‎ أُنشئ قبله.
 */
async function markMemberReportIdentityChanged(db: Db, userId: ObjectId, at: Date) {
  const { userCompanyMemberships } = getAuthCollections(db);
  const links = await userCompanyMemberships
    .find({ userId }, { projection: { companyId: 1 } })
    .toArray();
  const companyIds = links.map((link) => link.companyId).filter((id): id is ObjectId => id instanceof ObjectId);
  await markCompanyReportSettingsChanged(db, companyIds, at);
}

export async function updateUserProfile(request: Request, body: unknown) {
  const context = await resolveRequestContext(request);
  if (!context.user) {
    throw new HttpError(401, "not_authenticated", "Authentication required.");
  }
  if (context.isUserBlocked) {
    throw new HttpError(403, "user_blocked", "User account is blocked.");
  }
  assertCsrf(request);

  const parsed = profileSchema.safeParse(body);
  if (!parsed.success) {
    throw invalidPayload(parsed.error);
  }

  const payload = parsed.data;
  const now = new Date();
  const db = await getMongoDb();
  const { users, userProfiles, companies } = getAuthCollections(db);
  const email = normalizeOptionalText(payload.email ?? undefined);
  const phone = normalizeOptionalText(payload.phone ?? undefined);
  const jobTitle = normalizeOptionalText(payload.valuationReportJobTitle ?? undefined);
  const membershipNo = normalizeOptionalText(payload.valuationReportMembershipNo ?? undefined);
  const userSet: {
    updatedAt: Date;
    email?: string;
    phone?: string;
    valuationReportJobTitle?: string | null;
    valuationReportMembershipNo?: string | null;
  } = {
    updatedAt: now,
  };
  const userUnset: Record<string, ""> = {};
  if (email) {
    userSet.email = email;
  } else {
    userUnset.email = "";
  }
  if (phone) {
    userSet.phone = phone;
  } else {
    userUnset.phone = "";
  }
  if (payload.valuationReportJobTitle !== undefined) {
    userSet.valuationReportJobTitle = jobTitle ?? null;
  }
  if (payload.valuationReportMembershipNo !== undefined) {
    userSet.valuationReportMembershipNo = membershipNo ?? null;
  }

  try {
    await users.updateOne(
      { _id: context.user._id },
      {
        $set: userSet,
        ...(Object.keys(userUnset).length > 0 ? { $unset: userUnset } : {}),
      }
    );
  } catch (updateError) {
    if (isDuplicateKeyError(updateError)) {
      throw new HttpError(
        409,
        "profile_conflict",
        "This email is already in use by another account."
      );
    }
    throw updateError;
  }
  if (changesMemberReportIdentity(context.user, userSet)) {
    await markMemberReportIdentityChanged(db, context.user._id, now);
  }

  await userProfiles.updateOne(
    { userId: context.user._id },
    {
      $set: {
        userId: context.user._id,
        email: email ?? null,
        phone: phone ?? null,
        additionalInfo: payload.additionalInfo ?? null,
        updatedAt: now,
      },
    },
    { upsert: true }
  );

  await recordActivities(
    context.session._id,
    context.identityId,
    context.user._id,
    [
      {
        actionType: "profile_update",
      },
    ],
    {
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      referrer: readHeader(request, "referer"),
    }
  );

  const updatedProfile = await userProfiles.findOne({ userId: context.user._id });
  const nextContext = await resolveRequestContext(request);

  return {
    context: nextContext,
    payload: {
      user: publicUserFromContext(nextContext),
      profile: toPublicUserProfile(updatedProfile, {
        userId: context.user._id,
        email: context.user.email ?? null,
        phone: context.user.phone ?? null,
        updatedAt: context.user.updatedAt,
      }),
    },
  };
}

function assertAdminUser(
  user: UserMongoDoc | null,
  isBlocked: boolean
): asserts user is UserMongoDoc & { role: "super_admin" } {
  if (!user) {
    throw new HttpError(401, "not_authenticated", "Authentication required.");
  }
  if (isBlocked || user.isBlocked) {
    throw new HttpError(403, "user_blocked", "User account is blocked.");
  }
  if (user.role !== "super_admin") {
    throw new HttpError(403, "forbidden", "Super admin access required.");
  }
}

function assertCompanyAdminUser(context: {
  user: UserMongoDoc | null;
  company: CompanyMongoDoc | null;
  companyMembership: UserCompanyMembershipMongoDoc | null;
  isUserBlocked: boolean;
}): asserts context is typeof context & {
  user: UserMongoDoc;
  company: CompanyMongoDoc;
  companyMembership: UserCompanyMembershipMongoDoc & { role: "company_admin" };
} {
  if (!context.user) {
    throw new HttpError(401, "not_authenticated", "Authentication required.");
  }
  if (context.isUserBlocked || context.user.isBlocked) {
    throw new HttpError(403, "user_blocked", "User account is blocked.");
  }
  if (
    !context.company ||
    !context.companyMembership ||
    context.companyMembership.role !== "company_admin"
  ) {
    throw new HttpError(403, "forbidden", "Company administrator access required.");
  }
}

function assertCompanyMemberUser(context: {
  user: UserMongoDoc | null;
  company: CompanyMongoDoc | null;
  companyMembership: UserCompanyMembershipMongoDoc | null;
  isUserBlocked: boolean;
}): asserts context is typeof context & {
  user: UserMongoDoc;
  company: CompanyMongoDoc;
  companyMembership: UserCompanyMembershipMongoDoc;
} {
  if (!context.user) {
    throw new HttpError(401, "not_authenticated", "Authentication required.");
  }
  if (context.isUserBlocked || context.user.isBlocked) {
    throw new HttpError(403, "user_blocked", "User account is blocked.");
  }
  if (!context.company || !context.companyMembership) {
    throw new HttpError(403, "forbidden", "Company membership required.");
  }
}

function sanitizeReportDefaultsText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value.replace(/\u0000/g, "").trim().slice(0, max);
}

const REPORT_DEFAULTS_IMAGE_DATA_URL_MAX_CHARS = 12_000_000;
const REPORT_DEFAULTS_IMAGE_FILE_MAX_BYTES = 8 * 1024 * 1024;
const REPORT_DEFAULTS_IMAGE_URL_MAX_CHARS = 2_000;
const REPORT_DEFAULTS_WORD_TEMPLATE_DATA_URL_MAX_CHARS = 40_000_000;
const REPORT_DEFAULTS_WORD_TEMPLATE_FILE_MAX_BYTES = 25 * 1024 * 1024;
const REPORT_DEFAULTS_PPTX_TEMPLATE_DATA_URL_MAX_CHARS = 56_000_000;
const REPORT_DEFAULTS_PPTX_TEMPLATE_FILE_MAX_BYTES = 35 * 1024 * 1024;
/** Shared relative URL prefix for company-owned report-template files. */
export const COMPANY_REPORT_TEMPLATE_UPLOAD_PREFIX = "/uploads/company-report-templates/";
const REPORT_DEFAULTS_TEMPLATE_IMAGE_UPLOAD_PREFIX = COMPANY_REPORT_TEMPLATE_UPLOAD_PREFIX;

const REPORT_DEFAULTS_AI_TEMPLATE_IMAGE_FIELDS = [
  "coverImageDataUrl",
  "pageImageDataUrl",
  "landscapePageImageDataUrl",
] as const;

function isReportDefaultsImageReference(value: string): boolean {
  return (
    value === "" ||
    value.startsWith("data:image/") ||
    value.startsWith(REPORT_DEFAULTS_TEMPLATE_IMAGE_UPLOAD_PREFIX)
  );
}

function sanitizeReportDefaultsImageReference(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.replace(/\u0000/g, "").trim();
  if (!normalized) return null;
  if (normalized.startsWith(REPORT_DEFAULTS_TEMPLATE_IMAGE_UPLOAD_PREFIX)) {
    return normalized.slice(0, REPORT_DEFAULTS_IMAGE_URL_MAX_CHARS);
  }
  if (normalized.startsWith("data:image/")) {
    return normalized.slice(0, REPORT_DEFAULTS_IMAGE_DATA_URL_MAX_CHARS);
  }
  return null;
}

function isReportDefaultsWordTemplateUrl(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().startsWith(COMPANY_REPORT_TEMPLATE_UPLOAD_PREFIX) &&
    value.trim().toLowerCase().endsWith(".docx")
  );
}

function parseReportDefaultsWordTemplateDataUrl(value: string): Buffer | null {
  const match = value.match(
    /^data:(application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document|application\/octet-stream|application\/zip);base64,([a-z0-9+/=\s]+)$/i,
  );
  if (!match) return null;
  const buffer = Buffer.from(match[2].replace(/\s/g, ""), "base64");
  if (
    buffer.byteLength <= 0 ||
    buffer.byteLength > REPORT_DEFAULTS_WORD_TEMPLATE_FILE_MAX_BYTES ||
    buffer.subarray(0, 2).toString("utf8") !== "PK"
  ) {
    return null;
  }
  return buffer;
}

function isReportDefaultsPptxTemplateUrl(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().startsWith(COMPANY_REPORT_TEMPLATE_UPLOAD_PREFIX) &&
    value.trim().toLowerCase().endsWith(".pptx")
  );
}

function parseReportDefaultsPptxTemplateDataUrl(value: string): Buffer | null {
  const match = value.match(
    /^data:(application\/vnd\.openxmlformats-officedocument\.presentationml\.presentation|application\/vnd\.ms-powerpoint|application\/octet-stream|application\/zip);base64,([a-z0-9+/=\s]+)$/i,
  );
  if (!match) return null;
  const buffer = Buffer.from(match[2].replace(/\s/g, ""), "base64");
  if (
    buffer.byteLength <= 0 ||
    buffer.byteLength > REPORT_DEFAULTS_PPTX_TEMPLATE_FILE_MAX_BYTES ||
    buffer.subarray(0, 2).toString("utf8") !== "PK"
  ) {
    return null;
  }
  return buffer;
}

function parseReportDefaultsImageDataUrl(value: string): { buffer: Buffer; ext: string } | null {
  const match = value.match(/^data:(image\/(?:png|jpeg|jpg|webp));base64,([a-z0-9+/=\s]+)$/i);
  if (!match) return null;
  const mime = match[1].toLowerCase();
  const base64 = match[2].replace(/\s/g, "");
  const buffer = Buffer.from(base64, "base64");
  if (buffer.byteLength <= 0 || buffer.byteLength > REPORT_DEFAULTS_IMAGE_FILE_MAX_BYTES) {
    return null;
  }
  const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : "jpg";
  return { buffer, ext };
}

async function persistCompanyReportTemplateImage(
  companyId: string,
  field: string,
  value: unknown,
): Promise<string | null> {
  if (typeof value !== "string") return null;
  const normalized = value.replace(/\u0000/g, "").trim();
  if (!normalized) return null;
  if (normalized.startsWith(REPORT_DEFAULTS_TEMPLATE_IMAGE_UPLOAD_PREFIX)) {
    return normalized.slice(0, REPORT_DEFAULTS_IMAGE_URL_MAX_CHARS);
  }
  if (!normalized.startsWith("data:image/")) return null;

  const parsed = parseReportDefaultsImageDataUrl(normalized);
  if (!parsed) {
    throw new HttpError(
      400,
      "invalid_payload",
      "Report template image must be PNG, JPG, or WEBP and no larger than 8MB after compression.",
    );
  }

  const safeCompanyId = companyId.replace(/[^a-zA-Z0-9_-]/g, "");
  const safeField = field.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 120) || "image";
  const dir = join(process.cwd(), "uploads", "company-report-templates", safeCompanyId);
  await mkdir(dir, { recursive: true });
  const filename = `${safeField}-${Date.now()}-${randomId()}.${parsed.ext}`;
  await writeFile(join(dir, filename), parsed.buffer);
  return `${REPORT_DEFAULTS_TEMPLATE_IMAGE_UPLOAD_PREFIX}${safeCompanyId}/${filename}`;
}

const COMPANY_WORD_TEMPLATE_GRIDFS_BUCKET = "company_report_templates";

const COMPANY_PPTX_TEMPLATE_GRIDFS_BUCKET = "company_report_pptx_templates";

type CompanyReportTemplateStorageKind = "word" | "pptx";

type CompanyReportTemplateStorageConfig = {
  bucketName: string;
  scope: string;
  extension: ".docx" | ".pptx";
  contentType: string;
  fallbackFileName: string;
};

const COMPANY_REPORT_TEMPLATE_STORAGE: Record<
  CompanyReportTemplateStorageKind,
  CompanyReportTemplateStorageConfig
> = {
  word: {
    bucketName: COMPANY_WORD_TEMPLATE_GRIDFS_BUCKET,
    scope: "company-word-template",
    extension: ".docx",
    contentType:
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    fallbackFileName: "word-template.docx",
  },
  pptx: {
    bucketName: COMPANY_PPTX_TEMPLATE_GRIDFS_BUCKET,
    scope: "company-pptx-template",
    extension: ".pptx",
    contentType:
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    fallbackFileName: "pptx-template.pptx",
  },
};

type CompanyReportTemplateStoredBlob = {
  id: ObjectId;
  fileName: string;
  byteLength?: number;
  sha256?: string;
};

type PendingCompanyReportTemplateLocalWrite = {
  kind: CompanyReportTemplateStorageKind;
  companyId: string;
  gridFsFileId: string;
  generatedFileName: string;
  buffer: Buffer;
};

type CompanyReportTemplateStorageContext = {
  /** New GridFS objects to discard only if the MongoDB update does not commit. */
  uploadedBlobs: Array<{
    kind: CompanyReportTemplateStorageKind;
    companyId: string;
    gridFsFileId: string;
  }>;
  /** Non-authoritative local mirrors are written after MongoDB commits. */
  pendingLocalWrites: PendingCompanyReportTemplateLocalWrite[];
  /**
   * القوالب المحفوظة قبل هذا الحفظ (‎`${kind}:${id}`‎). قالب منها لم يُستبدل ملفه الآن لا يوقف الحفظ إن نقص
   * ملفه من التخزين: يبقى كما هو مع ‎fileMissing‎.
   */
  storedTemplates?: Map<string, Record<string, unknown>>;
};

function safeCompanyReportTemplateCompanyId(companyId: unknown): string {
  const safe = String(companyId ?? "").replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safe) {
    throw new HttpError(400, "invalid_payload", "A valid company is required for report template storage.");
  }
  return safe;
}

function companyReportTemplateDirectory(companyId: unknown): string {
  return join(
    process.cwd(),
    "uploads",
    "company-report-templates",
    safeCompanyReportTemplateCompanyId(companyId),
  );
}

function companyReportTemplateUploadUrl(companyId: unknown, generatedFileName: string): string {
  return `${COMPANY_REPORT_TEMPLATE_UPLOAD_PREFIX}${safeCompanyReportTemplateCompanyId(companyId)}/${generatedFileName}`;
}

/**
 * Browser-provided URLs are accepted only when they are the current company's
 * own generated mirror. They never authorize reading another company's file.
 */
function ownCompanyReportTemplateLocalPath(
  companyId: unknown,
  fileUrl: unknown,
  extension: ".docx" | ".pptx",
): { fileUrl: string; filePath: string } | null {
  if (typeof fileUrl !== "string") return null;
  const raw = fileUrl.trim().replace(/\\/g, "/");
  const safeCompanyId = safeCompanyReportTemplateCompanyId(companyId);
  const prefix = `${COMPANY_REPORT_TEMPLATE_UPLOAD_PREFIX}${safeCompanyId}/`;
  if (!raw.startsWith(prefix)) return null;

  const encodedFileName = raw.slice(prefix.length);
  if (!encodedFileName || encodedFileName.includes("/") || encodedFileName.includes("?") || encodedFileName.includes("#")) {
    return null;
  }
  let fileName = "";
  try {
    fileName = decodeURIComponent(encodedFileName);
  } catch {
    return null;
  }
  if (
    !fileName ||
    !/^[a-zA-Z0-9._-]+$/.test(fileName) ||
    !fileName.toLowerCase().endsWith(extension)
  ) {
    return null;
  }
  return {
    fileUrl: raw,
    filePath: join(companyReportTemplateDirectory(safeCompanyId), fileName),
  };
}

function reportTemplateSha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function isValidCompanyReportTemplateBuffer(buffer: Buffer, maxBytes: number): boolean {
  return (
    buffer.byteLength > 0 &&
    buffer.byteLength <= maxBytes &&
    buffer.subarray(0, 2).toString("utf8") === "PK"
  );
}

async function findOwnedCompanyReportTemplateBlob(
  kind: CompanyReportTemplateStorageKind,
  companyId: unknown,
  gridFsFileId: string,
): Promise<CompanyReportTemplateStoredBlob | null> {
  const oid = tryParseObjectId(gridFsFileId.trim());
  if (!oid) return null;
  const config = COMPANY_REPORT_TEMPLATE_STORAGE[kind];
  const safeCompanyId = safeCompanyReportTemplateCompanyId(companyId);
  const db = await getMongoDb();
  const raw = (await db.collection(`${config.bucketName}.files`).findOne(
    {
      _id: oid,
      "metadata.companyId": safeCompanyId,
      "metadata.scope": config.scope,
    },
    { projection: { _id: 1, filename: 1, length: 1, metadata: 1 } },
  )) as unknown as {
    _id: ObjectId;
    filename?: unknown;
    length?: unknown;
    metadata?: Record<string, unknown>;
  } | null;
  if (!raw) return null;
  return {
    id: raw._id,
    fileName: typeof raw.filename === "string" ? raw.filename : config.fallbackFileName,
    byteLength: typeof raw.length === "number" && Number.isFinite(raw.length) ? raw.length : undefined,
    sha256: typeof raw.metadata?.sha256 === "string" ? raw.metadata.sha256 : undefined,
  };
}

async function saveCompanyReportTemplateToGridFs(
  kind: CompanyReportTemplateStorageKind,
  companyId: unknown,
  fileName: string,
  buffer: Buffer,
): Promise<string> {
  const config = COMPANY_REPORT_TEMPLATE_STORAGE[kind];
  const safeCompanyId = safeCompanyReportTemplateCompanyId(companyId);
  const db = await getMongoDb();
  const bucket = new GridFSBucket(db, { bucketName: config.bucketName });

  // Upload first. The prior revision remains intact until the company record
  // points to this id, so failures can never empty a company's durable store.
  return new Promise<string>((resolve, reject) => {
    const upload = bucket.openUploadStream(fileName || config.fallbackFileName, {
      metadata: {
        companyId: safeCompanyId,
        scope: config.scope,
        uploadedAt: new Date().toISOString(),
        sha256: reportTemplateSha256(buffer),
        sizeBytes: buffer.byteLength,
      },
      contentType: config.contentType,
    });
    upload.on("error", reject);
    upload.on("finish", () => resolve(String(upload.id)));
    upload.end(buffer);
  });
}

async function deleteOwnedCompanyReportTemplateBlob(
  kind: CompanyReportTemplateStorageKind,
  companyId: unknown,
  gridFsFileId: string | null | undefined,
): Promise<void> {
  if (!gridFsFileId) return;
  const owned = await findOwnedCompanyReportTemplateBlob(kind, companyId, gridFsFileId);
  if (!owned) return;
  const db = await getMongoDb();
  const bucket = new GridFSBucket(db, {
    bucketName: COMPANY_REPORT_TEMPLATE_STORAGE[kind].bucketName,
  });
  await bucket.delete(owned.id);
}

async function loadOwnedCompanyReportTemplateBufferFromGridFs(
  kind: CompanyReportTemplateStorageKind,
  gridFsFileId: string,
  expectedCompanyId: string,
): Promise<Buffer | null> {
  const oid = tryParseObjectId(gridFsFileId.trim());
  if (!oid) return null;
  const config = COMPANY_REPORT_TEMPLATE_STORAGE[kind];
  try {
    const db = await getMongoDb();
    const blob = await findOwnedCompanyReportTemplateBlob(kind, expectedCompanyId, gridFsFileId);
    if (!blob) return null;

    const bucket = new GridFSBucket(db, { bucketName: config.bucketName });
    const stream = bucket.openDownloadStream(blob.id);
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      stream.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      stream.on("error", reject);
      stream.on("end", () => resolve());
    });
    const buffer = Buffer.concat(chunks);
    if (!buffer.byteLength || (blob.byteLength != null && buffer.byteLength !== blob.byteLength)) {
      return null;
    }
    if (blob.sha256 && reportTemplateSha256(buffer) !== blob.sha256) return null;
    return buffer;
  } catch {
    return null;
  }
}

/** GridFS is durable and the company id is always checked before reading. */
export async function loadOwnedCompanyWordTemplateBufferFromGridFs(
  gridFsFileId: string,
  expectedCompanyId: string,
): Promise<Buffer | null> {
  return loadOwnedCompanyReportTemplateBufferFromGridFs("word", gridFsFileId, expectedCompanyId);
}

/** GridFS is durable and the company id is always checked before reading. */
export async function loadOwnedCompanyPptxTemplateBufferFromGridFs(
  gridFsFileId: string,
  expectedCompanyId: string,
): Promise<Buffer | null> {
  return loadOwnedCompanyReportTemplateBufferFromGridFs("pptx", gridFsFileId, expectedCompanyId);
}

/** Normalizes the inner name emitted by the DOCX/PPTX scanners. */
function sanitizeReportTemplateVariableName(value: unknown, max = 160): string {
  let normalized = sanitizeReportDefaultsText(value, max)
    .replace(/[\u200e\u200f\u202a-\u202e]/g, "")
    .trim();
  if (
    (normalized.startsWith("<<") && normalized.endsWith(">>")) ||
    (normalized.startsWith(">>") && normalized.endsWith("<<"))
  ) {
    normalized = normalized.slice(2, -2).trim();
  } else if (
    (normalized.startsWith("«") && normalized.endsWith("»")) ||
    (normalized.startsWith("»") && normalized.endsWith("«"))
  ) {
    normalized = normalized.slice(1, -1).trim();
  }
  return normalized.slice(0, max);
}

function reportTemplateVariableIdentity(value: string): string {
  return value.replace(/[\u200e\u200f\u202a-\u202e]/g, "").trim().toLocaleLowerCase();
}

function sanitizeReportTemplateVariableNames(value: unknown, maxItems = 300): string[] {
  if (!Array.isArray(value)) return [];
  const output: string[] = [];
  const seen = new Set<string>();
  for (const item of value.slice(0, maxItems)) {
    const variable = sanitizeReportTemplateVariableName(item);
    const identity = reportTemplateVariableIdentity(variable);
    if (!variable || seen.has(identity)) continue;
    seen.add(identity);
    output.push(variable);
  }
  return output;
}

function sanitizeCompanyReportTemplateVariableMappingList(
  value: unknown,
  kind: CompanyReportTemplateKind,
): CompanyReportTemplateVariableMapping[] {
  if (!Array.isArray(value)) return [];
  const output: CompanyReportTemplateVariableMapping[] = [];
  const seenVariables = new Set<string>();
  const usedIds = new Set<string>();

  for (const [index, raw] of value.slice(0, 300).entries()) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const data = raw as Record<string, unknown>;
    const variable = sanitizeReportTemplateVariableName(
      data.variable ?? data.variableName ?? data.placeholder,
    );
    const variableIdentity = reportTemplateVariableIdentity(variable);
    if (!variable || seenVariables.has(variableIdentity)) continue;

    let id = sanitizeReportDefaultsText(data.id, 120);
    if (!id || usedIds.has(id)) id = `${kind}-variable-${index + 1}`;
    while (usedIds.has(id)) id = `${kind}-variable-${randomId()}`;

    const sourceKey = sanitizeReportDefaultsText(
      data.sourceKey ?? data.source ?? data.field,
      240,
    );
    const hasStaticValue = ["staticValue", "fallbackValue", "value"].some((key) =>
      Object.prototype.hasOwnProperty.call(data, key),
    );
    const staticValue = sanitizeReportDefaultsText(
      data.staticValue ?? data.fallbackValue ?? data.value,
      50_000,
    );
    usedIds.add(id);
    seenVariables.add(variableIdentity);
    output.push({
      id,
      variable,
      sourceKey: sourceKey || "",
      ...(hasStaticValue ? { staticValue } : {}),
    });
  }
  return output;
}

function sanitizeCompanyReportTemplateVariableMappings(
  value: unknown,
): CompanyReportTemplateVariableMappings {
  const data = value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
  return {
    word: sanitizeCompanyReportTemplateVariableMappingList(data.word, "word"),
    pptx: sanitizeCompanyReportTemplateVariableMappingList(data.pptx, "pptx"),
  };
}

function sanitizeCompanyReportTemplateExcludedVariables(
  value: unknown,
): CompanyReportTemplateExcludedVariables {
  const data = value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
  return {
    word: sanitizeReportTemplateVariableNames(data.word),
    pptx: sanitizeReportTemplateVariableNames(data.pptx),
  };
}

async function persistCompanyReportDocumentTemplate(
  kind: CompanyReportTemplateStorageKind,
  companyId: string,
  value: unknown,
  storageContext: CompanyReportTemplateStorageContext,
  fallbackIndex = 0,
): Promise<Record<string, unknown> | null> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const data = value as Record<string, unknown>;
  const config = COMPANY_REPORT_TEMPLATE_STORAGE[kind];
  const maxDataUrlChars =
    kind === "word"
      ? REPORT_DEFAULTS_WORD_TEMPLATE_DATA_URL_MAX_CHARS
      : REPORT_DEFAULTS_PPTX_TEMPLATE_DATA_URL_MAX_CHARS;
  const maxBytes =
    kind === "word"
      ? REPORT_DEFAULTS_WORD_TEMPLATE_FILE_MAX_BYTES
      : REPORT_DEFAULTS_PPTX_TEMPLATE_FILE_MAX_BYTES;
  const defaultFileName = config.fallbackFileName;
  const unsafeFileName = sanitizeReportDefaultsText(data.fileName, 240).replace(/[\\/:*?"<>|]+/g, "-");
  const fileName = unsafeFileName.toLowerCase().endsWith(config.extension)
    ? unsafeFileName
    : defaultFileName;
  const id = sanitizeReportDefaultsText(data.id, 120) || `${kind}-template-${fallbackIndex + 1}`;
  const defaultName = fileName.replace(/\.(docx|pptx)$/i, "").trim() || (kind === "word" ? "Word template" : "PowerPoint template");
  const name = sanitizeReportDefaultsText(data.name, 160) || defaultName;
  const uploadedAt = sanitizeReportDefaultsText(data.uploadedAt, 40) || new Date().toISOString();
  const variableNames = sanitizeReportTemplateVariableNames(
    kind === "pptx" && Array.isArray(data.variableNames) ? data.variableNames : data.bookmarkNames,
  );
  const variableMappings = sanitizeCompanyReportTemplateVariableMappingList(data.variableMappings, kind);
  const excludedVariableNames = sanitizeReportTemplateVariableNames(data.excludedVariableNames);
  const requestedGridFsId =
    typeof data.gridFsFileId === "string" && tryParseObjectId(data.gridFsFileId.trim())
      ? data.gridFsFileId.trim()
      : "";
  const localMirror = ownCompanyReportTemplateLocalPath(companyId, data.fileUrl, config.extension);
  const fileDataUrl = typeof data.fileDataUrl === "string" ? data.fileDataUrl.trim() : "";

  const buildStoredTemplate = (
    gridFsFileId: string,
    byteLength: number | undefined,
    fileUrl: string | null,
  ): Record<string, unknown> => ({
    id,
    name,
    reportDataModelId: sanitizeReportDefaultsText(data.reportDataModelId, 120) || undefined,
    fileName,
    fileUrl: fileUrl || null,
    uploadedAt,
    ...(byteLength != null ? { sizeBytes: byteLength } : {}),
    ...(kind === "word"
      ? { bookmarkNames: variableNames }
      : { variableNames, bookmarkNames: variableNames }),
    variableMappings,
    excludedVariableNames,
    gridFsFileId,
  });

  const formatName = kind === "word" ? "Word" : "PowerPoint";
  const missingFileError = () =>
    new HttpError(
      409,
      "template_storage_unavailable",
      `ملف القالب «${name}» غير موجود في التخزين أو لا يخص هذه الشركة. ارفع الملف من جديد.`,
    );
  const storageError = (error: unknown) => {
    console.warn(
      `Could not durably store the ${formatName} template "${name}": ${error instanceof Error ? error.message : String(error)}`,
    );
    return new HttpError(
      503,
      "template_storage_unavailable",
      `تعذّر حفظ ملف القالب «${name}» في التخزين. حاول مرة أخرى.`,
    );
  };

  if (!fileDataUrl) {
    if (requestedGridFsId) {
      const owned = await findOwnedCompanyReportTemplateBlob(kind, companyId, requestedGridFsId);
      if (owned) {
        return buildStoredTemplate(
          requestedGridFsId,
          owned.byteLength ??
            (typeof data.sizeBytes === "number" && Number.isFinite(data.sizeBytes)
              ? data.sizeBytes
              : undefined),
          localMirror?.fileUrl ?? null,
        );
      }
    }

    // قالب محفوظ من قبل ولم يُستبدل ملفه في هذا الحفظ: إن نقص ملفه يبقى كما هو بعلامة ‎fileMissing‎
    // بدل أن يوقف حفظ كل إعدادات التقرير. الجديد أو المستبدل فقط يُرفض.
    const stored = storageContext.storedTemplates?.get(`${kind}:${id}`);
    const storedGridFsId = typeof stored?.gridFsFileId === "string" ? stored.gridFsFileId.trim() : "";
    const keepsStoredFile = Boolean(stored) && storedGridFsId === requestedGridFsId;
    const keepWithMissingFile = (): Record<string, unknown> => ({
      ...buildStoredTemplate(
        storedGridFsId,
        typeof stored?.sizeBytes === "number" && Number.isFinite(stored.sizeBytes) ? stored.sizeBytes : undefined,
        typeof stored?.fileUrl === "string" ? stored.fileUrl : null,
      ),
      fileMissing: true,
    });

    // Existing local-only records are migrated on their next save. New
    // records cannot rely on a local file because it is not durable across
    // replicas or restarts.
    if (!localMirror) {
      if (keepsStoredFile) return keepWithMissingFile();
      throw missingFileError();
    }
    let legacyBuffer: Buffer;
    try {
      legacyBuffer = await readFile(localMirror.filePath);
    } catch {
      if (keepsStoredFile) return keepWithMissingFile();
      throw missingFileError();
    }
    if (!isValidCompanyReportTemplateBuffer(legacyBuffer, maxBytes)) {
      if (keepsStoredFile) return keepWithMissingFile();
      throw new HttpError(
        400,
        "invalid_payload",
        `ملف القالب «${name}» المحفوظ ليس ملف ${formatName} صالحًا. ارفع الملف من جديد.`,
      );
    }
    let migratedGridFsId: string;
    try {
      migratedGridFsId = await saveCompanyReportTemplateToGridFs(
        kind,
        companyId,
        fileName,
        legacyBuffer,
      );
    } catch (error) {
      // قالب قديم بملف محلي سليم: يبقى كما هو ويُنقل في حفظ لاحق
      if (keepsStoredFile) {
        return buildStoredTemplate(storedGridFsId, legacyBuffer.byteLength, localMirror.fileUrl);
      }
      throw storageError(error);
    }
    storageContext.uploadedBlobs.push({ kind, companyId, gridFsFileId: migratedGridFsId });
    return buildStoredTemplate(migratedGridFsId, legacyBuffer.byteLength, localMirror.fileUrl);
  }

  if (fileDataUrl.length > maxDataUrlChars) {
    throw new HttpError(
      400,
      "invalid_payload",
      `ملف القالب «${name}» أكبر من الحد المسموح.`,
    );
  }
  const buffer =
    kind === "word"
      ? parseReportDefaultsWordTemplateDataUrl(fileDataUrl)
      : parseReportDefaultsPptxTemplateDataUrl(fileDataUrl);
  if (!buffer || !isValidCompanyReportTemplateBuffer(buffer, maxBytes)) {
    throw new HttpError(
      400,
      "invalid_payload",
      `ملف القالب «${name}» يجب أن يكون ملف ${formatName} صالحًا (${config.extension}).`,
    );
  }

  let gridFsFileId: string;
  try {
    gridFsFileId = await saveCompanyReportTemplateToGridFs(kind, companyId, fileName, buffer);
  } catch (error) {
    // Do not report a successful upload backed only by the ephemeral local
    // directory. GridFS is the source used by all application instances.
    throw storageError(error);
  }

  const safeCompanyId = safeCompanyReportTemplateCompanyId(companyId);
  const generatedFileName = `${kind}-template-${Date.now()}-${randomId()}${config.extension}`;
  storageContext.uploadedBlobs.push({ kind, companyId, gridFsFileId });
  storageContext.pendingLocalWrites.push({
    kind,
    companyId: safeCompanyId,
    gridFsFileId,
    generatedFileName,
    buffer,
  });
  return buildStoredTemplate(
    gridFsFileId,
    buffer.byteLength,
    companyReportTemplateUploadUrl(safeCompanyId, generatedFileName),
  );
}

async function persistCompanyReportDefaultsAssets(
  raw: unknown,
  companyId: string,
  storageContext: CompanyReportTemplateStorageContext,
): Promise<Record<string, unknown>> {
  const data = raw && typeof raw === "object" && !Array.isArray(raw)
    ? { ...(raw as Record<string, unknown>) }
    : {};
  // Accept the early top-level shape as a compatibility input, while storing
  // the canonical rows on the file template itself. This lets a template be
  // moved between companies without losing its dashboard configuration.
  const legacyMappings = sanitizeCompanyReportTemplateVariableMappings(data.variableMappings);
  const legacyExcludedVariables = sanitizeCompanyReportTemplateExcludedVariables(
    data.excludedVariables,
  );
  const withLegacyTemplateSettings = (value: unknown, kind: CompanyReportTemplateKind): unknown => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const template = { ...(value as Record<string, unknown>) };
    if (!Array.isArray(template.variableMappings)) {
      template.variableMappings = legacyMappings[kind] ?? [];
    }
    if (!Array.isArray(template.excludedVariableNames)) {
      template.excludedVariableNames = legacyExcludedVariables[kind] ?? [];
    }
    return template;
  };
  const persistTemplateCollection = async (
    kind: CompanyReportTemplateStorageKind,
    listValue: unknown,
    legacyValue: unknown,
    hasCanonicalList: boolean,
  ): Promise<Record<string, unknown>[]> => {
    const candidates = hasCanonicalList
      ? (Array.isArray(listValue) ? listValue.slice(0, 20) : [])
      : legacyValue
        ? [legacyValue]
        : [];
    const saved = await Promise.all(
      candidates.map((template, index) =>
        persistCompanyReportDocumentTemplate(
          kind,
          companyId,
          withLegacyTemplateSettings(template, kind),
          storageContext,
          index,
        ),
      ),
    );
    return saved.filter((template): template is Record<string, unknown> => template != null);
  };

  if ("wordTemplates" in data || "wordTemplate" in data) {
    const wordTemplates = await persistTemplateCollection(
      "word",
      data.wordTemplates,
      data.wordTemplate,
      Array.isArray(data.wordTemplates),
    );
    data.wordTemplates = wordTemplates;
    data.wordTemplate = wordTemplates[0] ?? null;
  }

  if ("pptxTemplates" in data || "pptxTemplate" in data) {
    const pptxTemplates = await persistTemplateCollection(
      "pptx",
      data.pptxTemplates,
      data.pptxTemplate,
      Array.isArray(data.pptxTemplates),
    );
    data.pptxTemplates = pptxTemplates;
    data.pptxTemplate = pptxTemplates[0] ?? null;
  }

  if (Array.isArray(data.aiTemplates)) {
    data.aiTemplates = await Promise.all(
      data.aiTemplates.slice(0, 20).map(async (template, index) => {
        const templateRaw =
          template && typeof template === "object" && !Array.isArray(template)
            ? { ...(template as Record<string, unknown>) }
            : {};
        for (const field of REPORT_DEFAULTS_AI_TEMPLATE_IMAGE_FIELDS) {
          templateRaw[field] = await persistCompanyReportTemplateImage(
            companyId,
            `ai-${index + 1}-${field}`,
            templateRaw[field],
          );
        }
        return templateRaw;
      }),
    );
  }
  return data;
}

type CompanyReportTemplateReference = {
  gridFsFileId: string | null;
  fileUrl: string | null;
};

function companyReportTemplateReferences(
  reportDefaults: unknown,
  kind: CompanyReportTemplateStorageKind,
): CompanyReportTemplateReference[] {
  const defaults =
    reportDefaults && typeof reportDefaults === "object" && !Array.isArray(reportDefaults)
      ? (reportDefaults as Record<string, unknown>)
      : {};
  const listKey = kind === "word" ? "wordTemplates" : "pptxTemplates";
  const legacyKey = kind === "word" ? "wordTemplate" : "pptxTemplate";
  const rawTemplates = Array.isArray(defaults[listKey])
    ? (defaults[listKey] as unknown[])
    : defaults[legacyKey]
      ? [defaults[legacyKey]]
      : [];
  const seen = new Set<string>();
  const references: CompanyReportTemplateReference[] = [];
  for (const raw of rawTemplates) {
    const template = raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
    const gridFsFileId =
      typeof template.gridFsFileId === "string" && tryParseObjectId(template.gridFsFileId.trim())
        ? template.gridFsFileId.trim()
        : null;
    const fileUrl = typeof template.fileUrl === "string" && template.fileUrl.trim()
      ? template.fileUrl.trim()
      : null;
    if (!gridFsFileId && !fileUrl) continue;
    const identity = `${gridFsFileId ?? ""}|${fileUrl ?? ""}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    references.push({ gridFsFileId, fileUrl });
  }
  return references;
}

async function discardUncommittedCompanyReportTemplateBlobs(
  storageContext: CompanyReportTemplateStorageContext,
): Promise<void> {
  await Promise.all(
    storageContext.uploadedBlobs.map(async (blob) => {
      try {
        await deleteOwnedCompanyReportTemplateBlob(blob.kind, blob.companyId, blob.gridFsFileId);
      } catch (error) {
        console.warn(
          `Could not discard uncommitted ${blob.kind} template ${blob.gridFsFileId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }),
  );
}

/**
 * Runs only after MongoDB has accepted the new report defaults. GridFS is
 * already sufficient for merging, so mirror/cleanup failures are logged but
 * must never turn a successful durable save into a false failure response.
 */
async function finalizeCompanyReportTemplateStorage(
  companyId: string,
  previousReportDefaults: unknown,
  storageContext: CompanyReportTemplateStorageContext,
  /** قوالب نُقلت إلى سلة المحذوفات بهذا الحفظ: ملفاتها تبقى حتى الحذف النهائي. */
  trashedReportDefaults?: unknown,
): Promise<void> {
  const db = await getMongoDb();
  const { companies } = getAuthCollections(db);
  const companyObjectId = tryParseObjectId(companyId);
  if (!companyObjectId) return;
  const company = await companies.findOne(
    { _id: companyObjectId },
    { projection: { reportDefaults: 1 } },
  );
  const currentReportDefaults = company?.reportDefaults;
  const currentByKind: Record<CompanyReportTemplateStorageKind, CompanyReportTemplateReference[]> = {
    word: companyReportTemplateReferences(currentReportDefaults, "word"),
    pptx: companyReportTemplateReferences(currentReportDefaults, "pptx"),
  };

  for (const pending of storageContext.pendingLocalWrites) {
    const current = currentByKind[pending.kind];
    const expectedUrl = companyReportTemplateUploadUrl(
      pending.companyId,
      pending.generatedFileName,
    );
    // A concurrent replacement won the race. Its document reference is the
    // only source of truth, so do not create a stale public local mirror.
    if (!current.some((reference) =>
      reference.gridFsFileId === pending.gridFsFileId && reference.fileUrl === expectedUrl
    )) {
      try {
        await deleteOwnedCompanyReportTemplateBlob(
          pending.kind,
          companyId,
          pending.gridFsFileId,
        );
      } catch {
        // A later maintenance pass may remove an unreferenced concurrent upload.
      }
      continue;
    }
    try {
      const directory = companyReportTemplateDirectory(pending.companyId);
      await mkdir(directory, { recursive: true });
      const target = join(directory, pending.generatedFileName);
      const temporary = `${target}.${randomId()}.tmp`;
      await writeFile(temporary, pending.buffer);
      await rename(temporary, target);
    } catch (error) {
      console.warn(
        `Could not write local ${pending.kind} template mirror after GridFS commit: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  for (const kind of ["word", "pptx"] as const) {
    const previous = companyReportTemplateReferences(previousReportDefaults, kind);
    const current = [...currentByKind[kind], ...companyReportTemplateReferences(trashedReportDefaults, kind)];
    const currentGridFsIds = new Set(current.map((reference) => reference.gridFsFileId).filter(Boolean));
    const currentFileUrls = new Set(current.map((reference) => reference.fileUrl).filter(Boolean));
    for (const reference of previous) {
      if (reference.gridFsFileId && !currentGridFsIds.has(reference.gridFsFileId)) {
        try {
          await deleteOwnedCompanyReportTemplateBlob(kind, companyId, reference.gridFsFileId);
        } catch (error) {
          console.warn(
            `Could not clean up replaced ${kind} template ${reference.gridFsFileId}: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
      if (!reference.fileUrl || currentFileUrls.has(reference.fileUrl)) continue;
      const local = ownCompanyReportTemplateLocalPath(
        companyId,
        reference.fileUrl,
        COMPANY_REPORT_TEMPLATE_STORAGE[kind].extension,
      );
      if (local) {
        try {
          await rm(local.filePath, { force: true });
        } catch (error) {
          console.warn(
            `Could not clean up local ${kind} template mirror: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    }
  }
}

function sanitizeCompanyReportCustomGroups(value: unknown): CompanyReportCustomGroup[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, 30)
    .map((item, index) => {
      const data =
        item && typeof item === "object" && !Array.isArray(item)
          ? (item as Record<string, unknown>)
          : {};
      const title = sanitizeReportDefaultsText(data.title, 220);
      if (!title) return null;
      return {
        id: sanitizeReportDefaultsText(data.id, 120) || `company-group-${index + 1}`,
        title,
      } satisfies CompanyReportCustomGroup;
    })
    .filter((item): item is CompanyReportCustomGroup => item != null);
}

function sanitizeCompanyReportCustomSections(value: unknown): CompanyReportCustomSection[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, 40)
    .map((item, index) => {
      const data =
        item && typeof item === "object" && !Array.isArray(item)
          ? (item as Record<string, unknown>)
          : {};
      const groupId = sanitizeReportDefaultsText(data.groupId, 120);
      const groupTitle = sanitizeReportDefaultsText(data.groupTitle, 220);
      const sectionNumber = sanitizeReportDefaultsText(data.sectionNumber, 40);
      const title = sanitizeReportDefaultsText(data.title, 220);
      const body = sanitizeReportDefaultsText(data.body, 50_000);
      if (!title && !body) return null;
      return {
        id: sanitizeReportDefaultsText(data.id, 120) || `company-section-${index + 1}`,
        ...(groupId ? { groupId } : {}),
        ...(groupTitle ? { groupTitle } : {}),
        ...(sectionNumber ? { sectionNumber } : {}),
        title: title || "قسم جديد",
        body,
      } satisfies CompanyReportCustomSection;
    })
    .filter((item): item is CompanyReportCustomSection => item != null);
}

const COMPANY_REPORT_OFFICIAL_TEMPLATE_ID = "default-report-template";
const COMPANY_REPORT_TEMPLATE_IMAGE_MAX_CHARS = 4_200_000;
const COMPANY_REPORT_TEMPLATE_IMAGES_TOTAL_MAX_CHARS = 12_000_000;

function sanitizeCompanyReportSystemTemplateDefinitions(
  value: unknown,
): CompanyReportSystemTemplateDefinition[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  let remainingImageChars = COMPANY_REPORT_TEMPLATE_IMAGES_TOTAL_MAX_CHARS;
  const color = (candidate: unknown, fallback: string) => {
    const normalized = typeof candidate === "string" ? candidate.trim().toUpperCase() : "";
    return /^#[0-9A-F]{6}$/.test(normalized) ? normalized : fallback;
  };
  const optionalColor = (candidate: unknown) => {
    const normalized = typeof candidate === "string" ? candidate.trim().toUpperCase() : "";
    return /^#[0-9A-F]{6}$/.test(normalized) ? normalized : undefined;
  };
  const number = (candidate: unknown, fallback: number, min: number, max: number) =>
    typeof candidate === "number" && Number.isFinite(candidate)
      ? Math.max(min, Math.min(max, candidate))
      : fallback;
  const image = (candidate: unknown) => {
    if (
      typeof candidate !== "string" ||
      candidate.length > COMPANY_REPORT_TEMPLATE_IMAGE_MAX_CHARS ||
      candidate.length > remainingImageChars ||
      !/^data:image\/(?:png|jpe?g|webp);base64,/i.test(candidate)
    ) return null;
    remainingImageChars -= candidate.length;
    return candidate;
  };

  return value.slice(0, 20).flatMap((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const data = item as Record<string, unknown>;
    const id = sanitizeReportDefaultsText(data.id, 120) || `system-template-${index + 1}`;
    if (id === COMPANY_REPORT_OFFICIAL_TEMPLATE_ID || seen.has(id)) return [];
    seen.add(id);
    const colors = data.colors && typeof data.colors === "object" && !Array.isArray(data.colors)
      ? data.colors as Record<string, unknown>
      : {};
    const typography = data.typography && typeof data.typography === "object" && !Array.isArray(data.typography)
      ? data.typography as Record<string, unknown>
      : {};
    const assets = data.assets && typeof data.assets === "object" && !Array.isArray(data.assets)
      ? data.assets as Record<string, unknown>
      : {};
    const layout = data.layout && typeof data.layout === "object" && !Array.isArray(data.layout)
      ? data.layout as Record<string, unknown>
      : {};
    const asset = (key: string) => image(assets[key]);
    const sanitizedAssets = {
      coverBackgroundImage: asset("coverBackgroundImage"),
      closingBackgroundImage: asset("closingBackgroundImage"),
      portraitPageBackgroundImage: asset("portraitPageBackgroundImage"),
      landscapePageBackgroundImage: asset("landscapePageBackgroundImage"),
      headerImage: asset("headerImage"),
      footerImage: asset("footerImage"),
    };
    const canvasElements: CompanyReportTemplateCanvasElement[] = Array.isArray(data.canvasElements)
      ? data.canvasElements.slice(0, 120).flatMap((rawElement, elementIndex) => {
          if (!rawElement || typeof rawElement !== "object" || Array.isArray(rawElement)) return [];
          const element = rawElement as Record<string, unknown>;
          const page = element.page === "interior" || element.page === "closing" ? element.page : "cover";
          const kind = element.kind === "logo" || element.kind === "shape" || element.kind === "image" || element.kind === "binding"
            ? element.kind
            : "text";
          const binding = element.binding === "companyName" || element.binding === "reportContent" || element.binding === "footerContent" || element.binding === "reportTitle" || element.binding === "clientName" || element.binding === "commercialRegistration" || element.binding === "companyManagerName" || element.binding === "companyManagerMembership" || element.binding === "reportReference" || element.binding === "reportDate"
            ? element.binding
            : undefined;
          const shapeType = element.shapeType === "rounded" || element.shapeType === "circle" || element.shapeType === "pill" || element.shapeType === "line" || element.shapeType === "triangle" || element.shapeType === "diamond" || element.shapeType === "hexagon" || element.shapeType === "star" || element.shapeType === "arrow" || element.shapeType === "chevron" || element.shapeType === "speech"
            ? element.shapeType
            : "rectangle";
          const width = number(element.width, 30, 2, 100);
          const height = number(element.height, 10, 0.3, 100);
          const imageDataUrl = kind === "image" ? image(element.imageDataUrl) : null;
          return [{
            id: sanitizeReportDefaultsText(element.id, 120) || `canvas-element-${elementIndex + 1}`,
            name: sanitizeReportDefaultsText(element.name, 120) || `عنصر ${elementIndex + 1}`,
            page,
            kind,
            ...(binding ? { binding } : {}),
            ...(kind === "shape" ? { shapeType } : {}),
            ...(sanitizeReportDefaultsText(element.text, 2000) ? { text: sanitizeReportDefaultsText(element.text, 2000) } : {}),
            ...(imageDataUrl ? { imageDataUrl } : {}),
            x: number(element.x, 10, 0, 100 - width),
            y: number(element.y, 10, 0, 100 - height),
            width,
            height,
            rotation: number(element.rotation, 0, -180, 180),
            zIndex: number(element.zIndex, elementIndex + 1, -100, 500),
            opacity: number(element.opacity, 1, 0, 1),
            ...(optionalColor(element.color) ? { color: optionalColor(element.color) } : {}),
            ...(optionalColor(element.backgroundColor) ? { backgroundColor: optionalColor(element.backgroundColor) } : {}),
            ...(optionalColor(element.borderColor) ? { borderColor: optionalColor(element.borderColor) } : {}),
            borderWidth: number(element.borderWidth, 0, 0, 20),
            borderRadius: number(element.borderRadius, 0, 0, 100),
            ...(sanitizeReportDefaultsText(element.fontFamily, 160) ? { fontFamily: sanitizeReportDefaultsText(element.fontFamily, 160) } : {}),
            fontSize: number(element.fontSize, 16, 6, 96),
            fontWeight: number(element.fontWeight, 500, 100, 900),
            textAlign: element.textAlign === "center" || element.textAlign === "left" ? element.textAlign : "right",
            locked: element.locked === true,
            hidden: element.hidden === true,
          } satisfies CompanyReportTemplateCanvasElement];
        })
      : [];
    const rawSummary = data.summaryTable && typeof data.summaryTable === "object" && !Array.isArray(data.summaryTable)
      ? data.summaryTable as Record<string, unknown>
      : null;
    const summaryTable: CompanyReportSummaryTable | undefined = rawSummary
      ? (() => {
          const seenFields = new Set<string>();
          const fields = (Array.isArray(rawSummary.fields) ? rawSummary.fields : []).slice(0, 60).flatMap((rawField, fieldIndex) => {
            if (!rawField || typeof rawField !== "object" || Array.isArray(rawField)) return [];
            const field = rawField as Record<string, unknown>;
            const sourceKey = sanitizeReportDefaultsText(field.sourceKey, 160);
            if (!sourceKey) return [];
            const fieldId = sanitizeReportDefaultsText(field.id, 120) || `summary-field-${fieldIndex + 1}`;
            if (seenFields.has(fieldId)) return [];
            seenFields.add(fieldId);
            const type = field.type === "textarea" || field.type === "number" || field.type === "date" ? field.type : "text";
            const valueTemplate = typeof field.valueTemplate === "string" ? field.valueTemplate.replace(/\u0000/g, "").slice(0, 1000) : "";
            return [{
              id: fieldId,
              sourceKey,
              label: sanitizeReportDefaultsText(field.label, 180),
              type,
              ...(valueTemplate.trim() ? { valueTemplate } : {}),
            } satisfies CompanyReportSummaryTableField];
          });
          const title = sanitizeReportDefaultsText(rawSummary.title, 180);
          return {
            enabled: rawSummary.enabled === true,
            ...(title ? { title } : {}),
            labelColumnPct: number(rawSummary.labelColumnPct, 38, 20, 70),
            fields,
          };
        })()
      : undefined;
    return [{
      id,
      name: sanitizeReportDefaultsText(data.name, 120) || `قالب نظام ${index + 1}`,
      ...(sanitizeReportDefaultsText(data.description, 600)
        ? { description: sanitizeReportDefaultsText(data.description, 600) }
        : {}),
      ...(sanitizeReportDefaultsText(data.createdAt, 40) ? { createdAt: sanitizeReportDefaultsText(data.createdAt, 40) } : {}),
      ...(sanitizeReportDefaultsText(data.updatedAt, 40) ? { updatedAt: sanitizeReportDefaultsText(data.updatedAt, 40) } : {}),
      canvasElements,
      ...(summaryTable ? { summaryTable } : {}),
      colors: {
        primary: color(colors.primary, "#0C447C"),
        secondary: color(colors.secondary, "#061B2D"),
        accent: color(colors.accent, "#C9A227"),
        coverText: color(colors.coverText, "#FFFFFF"),
        text: color(colors.text, "#0F172A"),
        mutedText: color(colors.mutedText, "#475569"),
        pageBackground: color(colors.pageBackground, "#FFFFFF"),
        headerBackground: color(colors.headerBackground, "#FFFFFF"),
        footerBackground: color(colors.footerBackground, "#F4F7FA"),
        closingPrimary: color(colors.closingPrimary, color(colors.primary, "#0C447C")),
        closingSecondary: color(colors.closingSecondary, color(colors.secondary, "#061B2D")),
        closingText: color(colors.closingText, color(colors.coverText, "#FFFFFF")),
      },
      typography: {
        fontFamily: sanitizeReportDefaultsText(typography.fontFamily, 160) || "Arial, sans-serif",
        headingFontFamily: sanitizeReportDefaultsText(typography.headingFontFamily, 160) || "Arial, sans-serif",
        baseFontSize: number(typography.baseFontSize, 12.5, 8, 24),
        headingScale: number(typography.headingScale, 1, 0.7, 2),
        lineHeight: number(typography.lineHeight, 1.75, 1, 3),
        fontWeight: number(typography.fontWeight, 500, 300, 900),
        ...(/^https:\/\/fonts\.googleapis\.com\//i.test(sanitizeReportDefaultsText(typography.googleFontUrl, 600))
          ? { googleFontUrl: sanitizeReportDefaultsText(typography.googleFontUrl, 600) }
          : {}),
      },
      assets: {
        ...(sanitizedAssets.coverBackgroundImage ? { coverBackgroundImage: sanitizedAssets.coverBackgroundImage } : {}),
        ...(sanitizedAssets.closingBackgroundImage ? { closingBackgroundImage: sanitizedAssets.closingBackgroundImage } : {}),
        ...(sanitizedAssets.portraitPageBackgroundImage ? { portraitPageBackgroundImage: sanitizedAssets.portraitPageBackgroundImage } : {}),
        ...(sanitizedAssets.landscapePageBackgroundImage ? { landscapePageBackgroundImage: sanitizedAssets.landscapePageBackgroundImage } : {}),
        ...(sanitizedAssets.headerImage ? { headerImage: sanitizedAssets.headerImage } : {}),
        ...(sanitizedAssets.footerImage ? { footerImage: sanitizedAssets.footerImage } : {}),
      },
      layout: {
        backgroundFit: layout.backgroundFit === "fill" ? "fill" : "cover",
        contentAlign: layout.contentAlign === "center" || layout.contentAlign === "left" ? layout.contentAlign : "right",
        logoPosition: layout.logoPosition === "center" || layout.logoPosition === "left" ? layout.logoPosition : "right",
        pageMarginMm: number(layout.pageMarginMm, 12, 4, 30),
        headerHeightMm: number(layout.headerHeightMm, 25, 0, 50),
        footerHeightMm: number(layout.footerHeightMm, 22, 0, 50),
        coverOverlayOpacity: number(layout.coverOverlayOpacity, 0.18, 0, 0.9),
        borderRadiusPx: number(layout.borderRadiusPx, 6, 0, 32),
        showHeader: layout.showHeader !== false,
        showFooter: layout.showFooter !== false,
        showLogo: layout.showLogo !== false,
        showWatermark: layout.showWatermark === true,
        coverColorMode: layout.coverColorMode === "solid" ? "solid" : "gradient",
        coverGradientAngle: number(layout.coverGradientAngle, 145, 0, 360),
        closingColorMode: layout.closingColorMode === "solid" ? "solid" : "gradient",
        closingGradientAngle: number(layout.closingGradientAngle, 145, 0, 360),
        closingOverlayOpacity: number(layout.closingOverlayOpacity, 0.18, 0, 0.9),
      },
    } satisfies CompanyReportSystemTemplateDefinition];
  });
}

function sanitizeCompanyReportSystemTemplate(value: unknown): CompanyReportSystemTemplate {
  const data = value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
  const requestedTemplateId = sanitizeReportDefaultsText(data.templateId, 80);
  const customTemplates = sanitizeCompanyReportSystemTemplateDefinitions(data.customTemplates);
  const templateId = requestedTemplateId === COMPANY_REPORT_OFFICIAL_TEMPLATE_ID ||
    customTemplates.some((template) => template.id === requestedTemplateId)
    ? requestedTemplateId
    : COMPANY_REPORT_OFFICIAL_TEMPLATE_ID;
  const companyName = sanitizeReportDefaultsText(data.companyName, 180);
  const headerLine = sanitizeReportDefaultsText(data.headerLine, 300);
  const footerText = sanitizeReportDefaultsText(data.footerText, 300);
  const dataModelId = sanitizeReportDefaultsText(data.dataModelId, 120);
  return {
    templateId,
    outputFormat: "pdf",
    customTemplates,
    ...(companyName ? { companyName } : {}),
    ...(headerLine ? { headerLine } : {}),
    ...(footerText ? { footerText } : {}),
    ...(data.logoPosition === "right" || data.logoPosition === "center" || data.logoPosition === "left"
      ? { logoPosition: data.logoPosition }
      : {}),
    ...(typeof data.showOnAllPages === "boolean" ? { showOnAllPages: data.showOnAllPages } : {}),
    ...(dataModelId ? { dataModelId } : {}),
  };
}

function sanitizeCompanyReportWordTemplate(value: unknown): CompanyReportWordTemplate | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const data = value as Record<string, unknown>;
  const fileUrl = isReportDefaultsWordTemplateUrl(data.fileUrl)
    ? data.fileUrl.trim().slice(0, REPORT_DEFAULTS_IMAGE_URL_MAX_CHARS)
    : "";
  const bookmarkNames = sanitizeReportTemplateVariableNames(data.bookmarkNames);
  const gridFsFileId =
    typeof data.gridFsFileId === "string" && tryParseObjectId(data.gridFsFileId.trim())
      ? data.gridFsFileId.trim()
      : undefined;
  // GridFS is durable storage; fileUrl is only the same-company recovery mirror.
  if (!fileUrl && !gridFsFileId) return null;
  const variableMappings = sanitizeCompanyReportTemplateVariableMappingList(
    data.variableMappings,
    "word",
  );
  const excludedVariableNames = sanitizeReportTemplateVariableNames(data.excludedVariableNames);
  return {
    reportDataModelId: sanitizeReportDefaultsText(data.reportDataModelId, 120) || undefined,
    ...(sanitizeReportDefaultsText(data.id, 120) ? { id: sanitizeReportDefaultsText(data.id, 120) } : {}),
    name: sanitizeReportDefaultsText(data.name, 160) ||
      (sanitizeReportDefaultsText(data.fileName, 240).replace(/\.docx$/i, "").trim() || "Word template"),
    fileName: sanitizeReportDefaultsText(data.fileName, 240) || "word-template.docx",
    fileUrl,
    uploadedAt: sanitizeReportDefaultsText(data.uploadedAt, 40),
    sizeBytes: typeof data.sizeBytes === "number" && Number.isFinite(data.sizeBytes) ? data.sizeBytes : undefined,
    bookmarkNames,
    variableMappings,
    excludedVariableNames,
    ...(gridFsFileId ? { gridFsFileId } : {}),
    ...(data.fileMissing === true ? { fileMissing: true } : {}),
  };
}

function sanitizeCompanyReportPptxTemplate(value: unknown): CompanyReportPptxTemplate | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const data = value as Record<string, unknown>;
  const fileUrl = isReportDefaultsPptxTemplateUrl(data.fileUrl)
    ? data.fileUrl.trim().slice(0, REPORT_DEFAULTS_IMAGE_URL_MAX_CHARS)
    : "";
  const gridFsFileId =
    typeof data.gridFsFileId === "string" && tryParseObjectId(data.gridFsFileId.trim())
      ? data.gridFsFileId.trim()
      : undefined;
  // GridFS is durable storage; fileUrl is only the same-company recovery mirror.
  if (!fileUrl && !gridFsFileId) return null;
  return {
    reportDataModelId: sanitizeReportDefaultsText(data.reportDataModelId, 120) || undefined,
    ...(sanitizeReportDefaultsText(data.id, 120) ? { id: sanitizeReportDefaultsText(data.id, 120) } : {}),
    name: sanitizeReportDefaultsText(data.name, 160) ||
      (sanitizeReportDefaultsText(data.fileName, 240).replace(/\.pptx$/i, "").trim() || "PowerPoint template"),
    fileName: sanitizeReportDefaultsText(data.fileName, 240) || "pptx-template.pptx",
    fileUrl: fileUrl || null,
    uploadedAt: sanitizeReportDefaultsText(data.uploadedAt, 40),
    sizeBytes: typeof data.sizeBytes === "number" && Number.isFinite(data.sizeBytes) ? data.sizeBytes : undefined,
    variableNames: sanitizeReportTemplateVariableNames(
      Array.isArray(data.variableNames) ? data.variableNames : data.bookmarkNames,
    ),
    bookmarkNames: sanitizeReportTemplateVariableNames(
      Array.isArray(data.variableNames) ? data.variableNames : data.bookmarkNames,
    ),
    variableMappings: sanitizeCompanyReportTemplateVariableMappingList(
      data.variableMappings,
      "pptx",
    ),
    excludedVariableNames: sanitizeReportTemplateVariableNames(data.excludedVariableNames),
    ...(gridFsFileId ? { gridFsFileId } : {}),
    ...(data.fileMissing === true ? { fileMissing: true } : {}),
  };
}

function sanitizeCompanyAiTemplateObject(value: unknown, maxChars: number): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  try {
    const serialized = JSON.stringify(value);
    if (!serialized || serialized.length > maxChars) return {};
    return JSON.parse(serialized) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function sanitizeCompanyAiTemplateStringList(value: unknown, maxItems: number, maxChars: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value.slice(0, maxItems)) {
    const normalized = sanitizeReportDefaultsText(item, maxChars);
    if (normalized) out.push(normalized);
  }
  return out;
}

function sanitizeCompanyAiReportTemplates(value: unknown): CompanyAiReportTemplate[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, 20)
    .map((item, index): CompanyAiReportTemplate | null => {
      const data =
        item && typeof item === "object" && !Array.isArray(item)
          ? (item as Record<string, unknown>)
          : {};
      const name = sanitizeReportDefaultsText(data.name, 160);
      const createdAt = sanitizeReportDefaultsText(data.createdAt, 40) || new Date().toISOString();
      const updatedAt = sanitizeReportDefaultsText(data.updatedAt, 40) || createdAt;
      const sections = Array.isArray(data.sections)
        ? data.sections.slice(0, 60).map((section, sectionIndex) => {
            const sectionData =
              section && typeof section === "object" && !Array.isArray(section)
                ? (section as Record<string, unknown>)
                : {};
            return {
              id: sanitizeReportDefaultsText(sectionData.id, 120) || `section-${sectionIndex + 1}`,
              title: sanitizeReportDefaultsText(sectionData.title, 220) || `Section ${sectionIndex + 1}`,
              order:
                typeof sectionData.order === "number" && Number.isFinite(sectionData.order)
                  ? Math.max(1, Math.min(500, Math.round(sectionData.order)))
                  : sectionIndex + 1,
              description: sanitizeReportDefaultsText(sectionData.description, 1000),
              dynamicVariables: sanitizeCompanyAiTemplateStringList(sectionData.dynamicVariables, 80, 120),
            };
          })
        : [];
      const dynamicVariables = Array.isArray(data.dynamicVariables)
        ? data.dynamicVariables.slice(0, 120).map((variable, variableIndex) => {
            const variableData =
              variable && typeof variable === "object" && !Array.isArray(variable)
                ? (variable as Record<string, unknown>)
                : {};
            return {
              key: sanitizeReportDefaultsText(variableData.key, 120) || `variable_${variableIndex + 1}`,
              label: sanitizeReportDefaultsText(variableData.label, 220) || `Variable ${variableIndex + 1}`,
              source: sanitizeReportDefaultsText(variableData.source, 220) || "project",
              required: variableData.required === true,
            };
          })
        : [];
      if (!name && sections.length === 0 && dynamicVariables.length === 0) return null;
      return {
        id: sanitizeReportDefaultsText(data.id, 120) || `ai-template-${index + 1}`,
        type: "AI Template",
        name: name || `AI Template ${index + 1}`,
        sourceFileName: sanitizeReportDefaultsText(data.sourceFileName, 240),
        createdAt,
        updatedAt,
        analysisSummary: sanitizeReportDefaultsText(data.analysisSummary, 2000),
        coverImageDataUrl: sanitizeReportDefaultsImageReference(data.coverImageDataUrl),
        pageImageDataUrl: sanitizeReportDefaultsImageReference(data.pageImageDataUrl),
        landscapePageImageDataUrl: sanitizeReportDefaultsImageReference(data.landscapePageImageDataUrl),
        theme: sanitizeCompanyAiTemplateObject(data.theme, 20_000),
        layout: sanitizeCompanyAiTemplateObject(data.layout, 20_000),
        sections,
        dynamicVariables,
        rules: sanitizeCompanyAiTemplateStringList(data.rules, 80, 1000),
        templateJson: sanitizeCompanyAiTemplateObject(data.templateJson, 200_000),
      } satisfies CompanyAiReportTemplate;
    })
    .filter((item): item is CompanyAiReportTemplate => item != null);
}

function reportTemplateHasOwnArray(value: unknown, key: string): boolean {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Array.isArray((value as Record<string, unknown>)[key])
  );
}

function applyLegacyReportTemplateVariableSettings<
  T extends {
    variableMappings?: CompanyReportTemplateVariableMapping[];
    excludedVariableNames?: string[];
  },
>(
  template: T | null,
  rawTemplate: unknown,
  kind: CompanyReportTemplateKind,
  legacyMappings: CompanyReportTemplateVariableMappings,
  legacyExcludedVariables: CompanyReportTemplateExcludedVariables,
): T | null {
  if (!template) return null;
  return {
    ...template,
    variableMappings: reportTemplateHasOwnArray(rawTemplate, "variableMappings")
      ? template.variableMappings ?? []
      : legacyMappings[kind] ?? [],
    excludedVariableNames: reportTemplateHasOwnArray(rawTemplate, "excludedVariableNames")
      ? template.excludedVariableNames ?? []
      : legacyExcludedVariables[kind] ?? [],
  };
}

function sanitizeCompanyReportDataModels(value: unknown): CompanyReportDataModel[] {
  if (!Array.isArray(value)) return [];
  const seenModels = new Set<string>();
  const models: CompanyReportDataModel[] = [];
  for (const rawModel of value.slice(0, 12)) {
    if (!rawModel || typeof rawModel !== "object" || Array.isArray(rawModel)) continue;
    const data = rawModel as Record<string, unknown>;
    const id = sanitizeReportDefaultsText(data.id, 120);
    const name = sanitizeReportDefaultsText(data.name, 160);
    if (!id || !name || seenModels.has(id)) continue;
    seenModels.add(id);
    const rawSections = Array.isArray(data.sections) ? data.sections.slice(0, 30) : [];
    const seenSections = new Set<string>();
    const sections: CompanyReportDataModelSection[] = [];
    let fieldCount = 0;
    for (const rawSection of rawSections) {
      if (!rawSection || typeof rawSection !== "object" || Array.isArray(rawSection)) continue;
      const sectionData = rawSection as Record<string, unknown>;
      const sectionId = sanitizeReportDefaultsText(sectionData.id, 120);
      const title = sanitizeReportDefaultsText(sectionData.title, 180);
      if (!sectionId || !title || seenSections.has(sectionId)) continue;
      seenSections.add(sectionId);
      const rawFields = Array.isArray(sectionData.fields) ? sectionData.fields : [];
      const seenFields = new Set<string>();
      const fields: CompanyReportDataModelField[] = [];
      for (const rawField of rawFields) {
        if (fieldCount >= 120) break;
        if (!rawField || typeof rawField !== "object" || Array.isArray(rawField)) continue;
        const fieldData = rawField as Record<string, unknown>;
        const fieldId = sanitizeReportDefaultsText(fieldData.id, 120);
        const label = sanitizeReportDefaultsText(fieldData.label, 180);
        const sourceKey = sanitizeReportDefaultsText(fieldData.sourceKey, 180);
        if (!fieldId || !label || !sourceKey || seenFields.has(fieldId)) continue;
        // Source keys are deliberately flat. This aligns with the merge
        // catalogue and never allows a client supplied object path.
        if (!/^(?:[A-Za-z0-9_-]+|field:[A-Za-z0-9_-]+)$/.test(sourceKey)) continue;
        seenFields.add(fieldId);
        const type =
          fieldData.type === "textarea" || fieldData.type === "number" || fieldData.type === "date"
            ? fieldData.type
            : "text";
        fields.push({
          id: fieldId,
          label,
          sourceKey,
          type,
          required: fieldData.required === true,
          system: fieldData.system === true || !sourceKey.startsWith("field:"),
        });
        fieldCount += 1;
      }
      sections.push({ id: sectionId, title, fields });
    }
    if (sections.length === 0) continue;
    models.push({ id, name, isDefault: data.isDefault === true, sections });
  }
  return models;
}

function sanitizeCompanyReportSectionModels(value: unknown): CompanyReportSectionModel[] {
  if (!Array.isArray(value)) return [];
  const seenModels = new Set<string>();
  const models: CompanyReportSectionModel[] = [];
  for (const rawModel of value.slice(0, 12)) {
    if (!rawModel || typeof rawModel !== "object" || Array.isArray(rawModel)) continue;
    const data = rawModel as Record<string, unknown>;
    const id = sanitizeReportDefaultsText(data.id, 120);
    const rawName = sanitizeReportDefaultsText(data.name, 160);
    const name = id === "mv-report-sections-standard" && rawName === "النموذج القياسي"
      ? "نموذج تقرير مفصل"
      : rawName;
    if (!id || !name || seenModels.has(id)) continue;
    seenModels.add(id);

    const seenSections = new Set<string>();
    const sections: CompanyReportSectionModelSection[] = [];
    let itemCount = 0;
    // The detailed system report includes 41 sections once annexes and the
    // closing page are included. Do not truncate its tail while saving.
    for (const rawSection of (Array.isArray(data.sections) ? data.sections.slice(0, 50) : [])) {
      if (!rawSection || typeof rawSection !== "object" || Array.isArray(rawSection)) continue;
      const sectionData = rawSection as Record<string, unknown>;
      const sectionId = sanitizeReportDefaultsText(sectionData.id, 120);
      const title = sanitizeReportDefaultsText(sectionData.title, 220);
      if (!sectionId || !title || seenSections.has(sectionId)) continue;
      seenSections.add(sectionId);

      const seenItems = new Set<string>();
      const items: CompanyReportSectionModelItem[] = [];
      for (const rawItem of (Array.isArray(sectionData.items) ? sectionData.items : [])) {
        if (itemCount >= 160) break;
        if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
        const itemData = rawItem as Record<string, unknown>;
        const itemId = sanitizeReportDefaultsText(itemData.id, 120);
        const itemTitle = sanitizeReportDefaultsText(itemData.title, 220);
        if (!itemId || !itemTitle || seenItems.has(itemId)) continue;
        seenItems.add(itemId);
        items.push({
          id: itemId,
          title: itemTitle,
          body: sanitizeReportDefaultsText(itemData.body, 50_000),
          visibleInReport: itemData.visibleInReport !== false,
          ...(itemData.overrideSystemContent === true ? { overrideSystemContent: true } : {}),
        });
        itemCount += 1;
      }
      sections.push({
        id: sectionId,
        title,
        sectionNumber: sanitizeReportDefaultsText(sectionData.sectionNumber, 40),
        visibleInReport: sectionData.visibleInReport !== false,
        ...(sanitizeReportDefaultsText(sectionData.systemAnchor, 160)
          ? { systemAnchor: sanitizeReportDefaultsText(sectionData.systemAnchor, 160) }
          : {}),
        items,
      });
    }
    models.push({
      id,
      name,
      isDefault: data.isDefault === true,
      visibleInReport: data.visibleInReport !== false,
      sections,
    });
  }
  // Do not assign a hidden model to newly-created projects.  A legacy hidden
  // default is moved to the first visible model during normalization.
  const declaredDefaultIndex = models.findIndex(
    (model) => model.isDefault && model.visibleInReport !== false,
  );
  const firstVisibleIndex = models.findIndex((model) => model.visibleInReport !== false);
  const defaultIndex =
    declaredDefaultIndex >= 0
      ? declaredDefaultIndex
      : firstVisibleIndex >= 0
        ? firstVisibleIndex
        : models.length > 0
          ? 0
          : -1;
  return models.map((model, index) => ({
    ...model,
    isDefault: index === defaultIndex,
  }));
}

function ensureCompanyReportTemplateIdentities<
  T extends { id?: string; name?: string; fileName?: string },
>(templates: T[], kind: CompanyReportTemplateKind): T[] {
  const usedIds = new Set<string>();
  const usedNames = new Set<string>();
  return templates.slice(0, 20).map((template, index) => {
    const fallbackId = `${kind}-template-${index + 1}`;
    let id = sanitizeReportDefaultsText(template.id, 120) || fallbackId;
    let idSuffix = 2;
    while (usedIds.has(id)) {
      id = `${fallbackId}-${idSuffix}`;
      idSuffix += 1;
    }
    usedIds.add(id);

    const extension = kind === "word" ? /\.docx$/i : /\.pptx$/i;
    const fileStem = sanitizeReportDefaultsText(template.fileName, 240).replace(extension, "").trim();
    const baseName = sanitizeReportDefaultsText(template.name, 160) || fileStem ||
      (kind === "word" ? "Word template" : "PowerPoint template");
    let name = baseName;
    let nameSuffix = 2;
    while (usedNames.has(name.toLocaleLowerCase())) {
      const suffixText = ` ${nameSuffix}`;
      name = `${baseName.slice(0, Math.max(1, 160 - suffixText.length))}${suffixText}`;
      nameSuffix += 1;
    }
    usedNames.add(name.toLocaleLowerCase());
    return { ...template, id, name };
  });
}

function sanitizeCompanyReportWordTemplates(
  rawList: unknown,
  legacyTemplate: unknown,
  legacyMappings: CompanyReportTemplateVariableMappings,
  legacyExcludedVariables: CompanyReportTemplateExcludedVariables,
): CompanyReportWordTemplate[] {
  const candidates = Array.isArray(rawList) ? rawList.slice(0, 20) : legacyTemplate ? [legacyTemplate] : [];
  const templates = candidates
    .map((raw) => applyLegacyReportTemplateVariableSettings(
      sanitizeCompanyReportWordTemplate(raw),
      raw,
      "word",
      legacyMappings,
      legacyExcludedVariables,
    ))
    .filter((template): template is CompanyReportWordTemplate => template != null);
  return ensureCompanyReportTemplateIdentities(templates, "word");
}

function sanitizeCompanyReportPptxTemplates(
  rawList: unknown,
  legacyTemplate: unknown,
  legacyMappings: CompanyReportTemplateVariableMappings,
  legacyExcludedVariables: CompanyReportTemplateExcludedVariables,
): CompanyReportPptxTemplate[] {
  const candidates = Array.isArray(rawList) ? rawList.slice(0, 20) : legacyTemplate ? [legacyTemplate] : [];
  const templates = candidates
    .map((raw) => applyLegacyReportTemplateVariableSettings(
      sanitizeCompanyReportPptxTemplate(raw),
      raw,
      "pptx",
      legacyMappings,
      legacyExcludedVariables,
    ))
    .filter((template): template is CompanyReportPptxTemplate => template != null);
  return ensureCompanyReportTemplateIdentities(templates, "pptx");
}

function sanitizeCompanyReportDefaults(raw: unknown): CompanyReportDefaults {
  const data = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const scopeRaw =
    data.scope && typeof data.scope === "object" ? (data.scope as Record<string, unknown>) : {};
  const methodologyRaw =
    data.methodology && typeof data.methodology === "object"
      ? (data.methodology as Record<string, unknown>)
      : {};
  const assumptionsRaw =
    data.assumptions && typeof data.assumptions === "object"
      ? (data.assumptions as Record<string, unknown>)
      : {};
  const legacyMappings = sanitizeCompanyReportTemplateVariableMappings(data.variableMappings);
  const legacyExcludedVariables = sanitizeCompanyReportTemplateExcludedVariables(
    data.excludedVariables,
  );
  const wordTemplates = sanitizeCompanyReportWordTemplates(
    data.wordTemplates,
    data.wordTemplate,
    legacyMappings,
    legacyExcludedVariables,
  );
  const pptxTemplates = sanitizeCompanyReportPptxTemplates(
    data.pptxTemplates,
    data.pptxTemplate,
    legacyMappings,
    legacyExcludedVariables,
  );
  const wordTemplate = wordTemplates[0] ?? null;
  const pptxTemplate = pptxTemplates[0] ?? null;
  return {
    scope: {
      complianceStatement: sanitizeReportDefaultsText(scopeRaw.complianceStatement, 4000),
      independenceStatement: sanitizeReportDefaultsText(scopeRaw.independenceStatement, 4000),
      intendedUseStatement: sanitizeReportDefaultsText(scopeRaw.intendedUseStatement, 4000),
      scopeOfWorkDetails: sanitizeReportDefaultsText(scopeRaw.scopeOfWorkDetails, 6000),
      valuationBasisDefinition: sanitizeReportDefaultsText(scopeRaw.valuationBasisDefinition, 4000),
      valuePremiseDefinition: sanitizeReportDefaultsText(scopeRaw.valuePremiseDefinition, 2000),
      useRestriction: sanitizeReportDefaultsText(scopeRaw.useRestriction, 4000),
      externalSpecialistUse: sanitizeReportDefaultsText(scopeRaw.externalSpecialistUse, 4000),
      esgConsiderations: sanitizeReportDefaultsText(scopeRaw.esgConsiderations, 4000),
      informationSources: sanitizeReportDefaultsText(scopeRaw.informationSources, 6000),
    },
    methodology: {
      assetSubjectDescription: sanitizeReportDefaultsText(methodologyRaw.assetSubjectDescription, 4000),
      assetDetailedDescription: sanitizeReportDefaultsText(methodologyRaw.assetDetailedDescription, 6000),
      methodologyRationale: sanitizeReportDefaultsText(methodologyRaw.methodologyRationale, 6000),
      costApproachDetails: sanitizeReportDefaultsText(methodologyRaw.costApproachDetails, 6000),
      salvageValueDescription: sanitizeReportDefaultsText(methodologyRaw.salvageValueDescription, 4000),
      physicalDepreciationDescription: sanitizeReportDefaultsText(methodologyRaw.physicalDepreciationDescription, 6000),
      functionalObsolescenceDescription: sanitizeReportDefaultsText(methodologyRaw.functionalObsolescenceDescription, 4000),
      economicObsolescenceDescription: sanitizeReportDefaultsText(methodologyRaw.economicObsolescenceDescription, 4000),
    },
    assumptions: {
      generalAssumptions: sanitizeReportDefaultsText(assumptionsRaw.generalAssumptions, 6000),
      specialAssumptions: sanitizeReportDefaultsText(assumptionsRaw.specialAssumptions, 4000),
    },
    customGroups: sanitizeCompanyReportCustomGroups(data.customGroups),
    customSections: sanitizeCompanyReportCustomSections(data.customSections),
    reportDataModels: sanitizeCompanyReportDataModels(data.reportDataModels),
    reportSectionModels: sanitizeCompanyReportSectionModels(data.reportSectionModels),
    letterhead: sanitizeCompanyReportSystemTemplate(data.letterhead),
    aiTemplates: sanitizeCompanyAiReportTemplates(data.aiTemplates),
    wordTemplates,
    pptxTemplates,
    wordTemplate,
    pptxTemplate,
    variableMappings: {
      word: wordTemplate?.variableMappings ?? legacyMappings.word ?? [],
      pptx: pptxTemplate?.variableMappings ?? legacyMappings.pptx ?? [],
    },
    excludedVariables: {
      word: wordTemplate?.excludedVariableNames ?? legacyExcludedVariables.word ?? [],
      pptx: pptxTemplate?.excludedVariableNames ?? legacyExcludedVariables.pptx ?? [],
    },
  };
}

/** Returns persisted company defaults. Document templates are opt-in per company. */
type CompanyReportDefaultsContext = {
  companyName?: string | null;
  adminPhone?: string | null;
  adminUsername?: string | null;
};

export function resolveCompanyReportDefaults(
  stored: CompanyReportDefaults | undefined | null,
  _context?: CompanyReportDefaultsContext,
): CompanyReportDefaults {
  const seeds = buildDefaultCompanyReportDefaults();
  const scopeStored = stored?.scope ?? {};
  const methodologyStored = stored?.methodology ?? {};
  const assumptionsStored = stored?.assumptions ?? {};
  const customGroupsStored = sanitizeCompanyReportCustomGroups(stored?.customGroups);
  const customSectionsStored = sanitizeCompanyReportCustomSections(stored?.customSections);
  const reportDataModelsStored = sanitizeCompanyReportDataModels(stored?.reportDataModels);
  const reportSectionModelsStored = sanitizeCompanyReportSectionModels(stored?.reportSectionModels);
  const letterheadStored = sanitizeCompanyReportSystemTemplate(stored?.letterhead);
  const aiTemplatesStored = sanitizeCompanyAiReportTemplates(stored?.aiTemplates);
  const legacyMappings = sanitizeCompanyReportTemplateVariableMappings(stored?.variableMappings);
  const legacyExcludedVariables = sanitizeCompanyReportTemplateExcludedVariables(
    stored?.excludedVariables,
  );
  const wordTemplatesStored = sanitizeCompanyReportWordTemplates(
    stored?.wordTemplates,
    stored?.wordTemplate,
    legacyMappings,
    legacyExcludedVariables,
  );
  const pptxTemplatesStored = sanitizeCompanyReportPptxTemplates(
    stored?.pptxTemplates,
    stored?.pptxTemplate,
    legacyMappings,
    legacyExcludedVariables,
  );
  const effectiveWordTemplate = wordTemplatesStored[0] ?? null;
  const effectivePptxTemplate = pptxTemplatesStored[0] ?? null;
  return {
    scope: {
      complianceStatement:
        scopeStored.complianceStatement?.trim() || seeds.scope?.complianceStatement || "",
      independenceStatement:
        scopeStored.independenceStatement?.trim() || seeds.scope?.independenceStatement || "",
      intendedUseStatement:
        scopeStored.intendedUseStatement?.trim() || seeds.scope?.intendedUseStatement || "",
      scopeOfWorkDetails:
        scopeStored.scopeOfWorkDetails?.trim() || seeds.scope?.scopeOfWorkDetails || "",
      valuationBasisDefinition:
        scopeStored.valuationBasisDefinition?.trim() || seeds.scope?.valuationBasisDefinition || "",
      valuePremiseDefinition:
        scopeStored.valuePremiseDefinition?.trim() || seeds.scope?.valuePremiseDefinition || "",
      useRestriction: scopeStored.useRestriction?.trim() || seeds.scope?.useRestriction || "",
      externalSpecialistUse:
        scopeStored.externalSpecialistUse?.trim() || seeds.scope?.externalSpecialistUse || "",
      esgConsiderations:
        scopeStored.esgConsiderations?.trim() || seeds.scope?.esgConsiderations || "",
      informationSources:
        scopeStored.informationSources?.trim() || seeds.scope?.informationSources || "",
    },
    methodology: {
      assetSubjectDescription:
        methodologyStored.assetSubjectDescription?.trim() ||
        seeds.methodology?.assetSubjectDescription ||
        "",
      assetDetailedDescription:
        methodologyStored.assetDetailedDescription?.trim() ||
        seeds.methodology?.assetDetailedDescription ||
        "",
      methodologyRationale:
        methodologyStored.methodologyRationale?.trim() ||
        seeds.methodology?.methodologyRationale ||
        "",
      costApproachDetails:
        methodologyStored.costApproachDetails?.trim() ||
        seeds.methodology?.costApproachDetails ||
        "",
      salvageValueDescription:
        methodologyStored.salvageValueDescription?.trim() ||
        seeds.methodology?.salvageValueDescription ||
        "",
      physicalDepreciationDescription:
        methodologyStored.physicalDepreciationDescription?.trim() ||
        seeds.methodology?.physicalDepreciationDescription ||
        "",
      functionalObsolescenceDescription:
        methodologyStored.functionalObsolescenceDescription?.trim() ||
        seeds.methodology?.functionalObsolescenceDescription ||
        "",
      economicObsolescenceDescription:
        methodologyStored.economicObsolescenceDescription?.trim() ||
        seeds.methodology?.economicObsolescenceDescription ||
        "",
    },
    assumptions: {
      generalAssumptions:
        assumptionsStored.generalAssumptions?.trim() ||
        seeds.assumptions?.generalAssumptions ||
        "",
      specialAssumptions:
        assumptionsStored.specialAssumptions?.trim() ||
        seeds.assumptions?.specialAssumptions ||
        "",
    },
    customGroups: customGroupsStored,
    customSections: customSectionsStored,
    reportDataModels: reportDataModelsStored,
    // Earlier versions persisted an empty list before this feature existed.
    // Keep one ready-to-use model available instead of rendering a blank tab.
    reportSectionModels:
      reportSectionModelsStored.length > 0
        ? reportSectionModelsStored
        : buildDefaultCompanyReportSectionModels(),
    letterhead: letterheadStored,
    aiTemplates: aiTemplatesStored,
    wordTemplates: wordTemplatesStored,
    pptxTemplates: pptxTemplatesStored,
    wordTemplate: effectiveWordTemplate,
    pptxTemplate: effectivePptxTemplate,
    // Keep the aggregate fields in responses for integrations created before
    // mappings moved beside their individual template files.
    variableMappings: {
      word: effectiveWordTemplate?.variableMappings ?? legacyMappings.word ?? [],
      pptx: effectivePptxTemplate?.variableMappings ?? legacyMappings.pptx ?? [],
    },
    excludedVariables: {
      word: effectiveWordTemplate?.excludedVariableNames ?? legacyExcludedVariables.word ?? [],
      pptx: effectivePptxTemplate?.excludedVariableNames ?? legacyExcludedVariables.pptx ?? [],
    },
  };
}

const reportDefaultsImageDataUrlSchema = z
  .union([
    z.string().max(REPORT_DEFAULTS_IMAGE_DATA_URL_MAX_CHARS).refine(isReportDefaultsImageReference, {
      message: "الصورة يجب أن تكون ملفاً صالحاً أو رابط تحميل محفوظاً في النظام",
    }),
    z.null(),
  ])
  .optional();

const aiTemplateStringListSchema = z.array(z.string().max(1000)).max(120);

const aiTemplateSchema = z.object({
  id: z.string().max(120).optional(),
  type: z.literal("AI Template").optional(),
  name: z.string().max(160).optional(),
  sourceFileName: z.string().max(240).optional(),
  createdAt: z.string().max(40).optional(),
  updatedAt: z.string().max(40).optional(),
  analysisSummary: z.string().max(2000).optional(),
  coverImageDataUrl: reportDefaultsImageDataUrlSchema,
  pageImageDataUrl: reportDefaultsImageDataUrlSchema,
  landscapePageImageDataUrl: reportDefaultsImageDataUrlSchema,
  theme: z.record(z.unknown()).optional(),
  layout: z.record(z.unknown()).optional(),
  sections: z
    .array(
      z.object({
        id: z.string().max(120).optional(),
        title: z.string().max(220).optional(),
        order: z.number().optional(),
        description: z.string().max(1000).optional(),
        dynamicVariables: z.array(z.string().max(120)).max(80).optional(),
      }),
    )
    .max(60)
    .optional(),
  dynamicVariables: z
    .array(
      z.object({
        key: z.string().max(120).optional(),
        label: z.string().max(220).optional(),
        source: z.string().max(220).optional(),
        required: z.boolean().optional(),
      }),
    )
    .max(120)
    .optional(),
  rules: aiTemplateStringListSchema.optional(),
  templateJson: z.record(z.unknown()).optional(),
});

const reportTemplateVariableMappingSchema = z
  .object({
    id: z.string().max(120).optional(),
    variable: z.string().max(160).optional(),
    sourceKey: z.string().max(240).optional(),
    staticValue: z.string().max(50_000).optional(),
    // Legacy aliases are read and normalized on the server, so older clients
    // can keep their saved mapping rows during the transition.
    variableName: z.string().max(160).optional(),
    placeholder: z.string().max(160).optional(),
    source: z.string().max(240).optional(),
    field: z.string().max(240).optional(),
    fallbackValue: z.string().max(50_000).optional(),
    value: z.string().max(50_000).optional(),
  })
  .partial();

const reportTemplateVariableMappingsSchema = z
  .object({
    word: z.array(reportTemplateVariableMappingSchema).max(300).optional(),
    pptx: z.array(reportTemplateVariableMappingSchema).max(300).optional(),
  })
  .partial()
  .optional()
  .nullable();

const reportTemplateExcludedVariablesSchema = z
  .object({
    word: z.array(z.string().max(160)).max(300).optional(),
    pptx: z.array(z.string().max(160)).max(300).optional(),
  })
  .partial()
  .optional()
  .nullable();

const wordTemplateItemSchema = z
  .object({
    reportDataModelId: z.string().max(120).optional(),
    id: z.string().max(120).optional(),
    name: z.string().max(160).optional(),
    fileName: z.string().max(240).optional(),
    fileUrl: z
      .union([
        z.string().max(REPORT_DEFAULTS_IMAGE_URL_MAX_CHARS).refine(isReportDefaultsWordTemplateUrl, {
          message: "رابط قالب Word يجب أن يكون رابط تحميل محفوظاً بامتداد .docx",
        }),
        z.literal(""),
        z.null(),
      ])
      .optional(),
    gridFsFileId: z
      .union([z.string().max(40), z.literal(""), z.null()])
      .optional(),
    fileDataUrl: z
      .union([
        z
          .string()
          .max(REPORT_DEFAULTS_WORD_TEMPLATE_DATA_URL_MAX_CHARS)
          .refine((value) => value.startsWith("data:"), { message: "ارفع ملف قالب Word صالحاً" }),
        z.literal(""),
        z.null(),
      ])
      .optional(),
    uploadedAt: z.string().max(40).optional(),
    sizeBytes: z.number().optional(),
    bookmarkNames: z.array(z.string().max(120)).max(300).optional(),
    variableMappings: z.array(reportTemplateVariableMappingSchema).max(300).optional(),
    excludedVariableNames: z.array(z.string().max(160)).max(300).optional(),
  })
  .partial();

const wordTemplateSchema = wordTemplateItemSchema.optional().nullable();

const pptxTemplateItemSchema = z
  .object({
    reportDataModelId: z.string().max(120).optional(),
    id: z.string().max(120).optional(),
    name: z.string().max(160).optional(),
    fileName: z.string().max(240).optional(),
    fileUrl: z
      .union([
        z.string().max(REPORT_DEFAULTS_IMAGE_URL_MAX_CHARS).refine(isReportDefaultsPptxTemplateUrl, {
          message: "رابط قالب PowerPoint يجب أن يكون رابط تحميل محفوظاً بامتداد .pptx",
        }),
        z.literal(""),
        z.null(),
      ])
      .optional(),
    gridFsFileId: z
      .union([z.string().max(40), z.literal(""), z.null()])
      .optional(),
    fileDataUrl: z
      .union([
        z
          .string()
          .max(REPORT_DEFAULTS_PPTX_TEMPLATE_DATA_URL_MAX_CHARS)
          .refine((value) => value.startsWith("data:"), { message: "ارفع ملف قالب PowerPoint صالحاً" }),
        z.literal(""),
        z.null(),
      ])
      .optional(),
    uploadedAt: z.string().max(40).optional(),
    sizeBytes: z.number().optional(),
    variableNames: z.array(z.string().max(160)).max(300).optional(),
    bookmarkNames: z.array(z.string().max(160)).max(300).optional(),
    variableMappings: z.array(reportTemplateVariableMappingSchema).max(300).optional(),
    excludedVariableNames: z.array(z.string().max(160)).max(300).optional(),
  })
  .partial();

const pptxTemplateSchema = pptxTemplateItemSchema.optional().nullable();

const systemTemplateImageSchema = z
  .string()
  .max(COMPANY_REPORT_TEMPLATE_IMAGE_MAX_CHARS)
  .refine((value) => /^data:image\/(?:png|jpe?g|webp);base64,/i.test(value), {
    message: "صورة قالب النظام غير صالحة",
  })
  .optional()
  .nullable();

const systemTemplateCanvasElementSchema = z.object({
  id: z.string().min(1).max(120),
  name: z.string().min(1).max(120),
  page: z.enum(["cover", "interior", "closing"]),
  kind: z.enum(["text", "logo", "shape", "image", "binding"]),
  binding: z.enum(["companyName", "reportContent", "footerContent", "reportTitle", "clientName", "commercialRegistration", "companyManagerName", "companyManagerMembership", "reportReference", "reportDate"]).optional(),
  shapeType: z.enum(["rectangle", "rounded", "circle", "pill", "line", "triangle", "diamond", "hexagon", "star", "arrow", "chevron", "speech"]).optional(),
  text: z.string().max(2000).optional(),
  imageDataUrl: systemTemplateImageSchema,
  x: z.number().min(0).max(100),
  y: z.number().min(0).max(100),
  width: z.number().min(2).max(100),
  height: z.number().min(0.3).max(100),
  rotation: z.number().min(-180).max(180),
  zIndex: z.number().min(-100).max(500),
  opacity: z.number().min(0).max(1),
  color: z.string().max(16).optional(),
  backgroundColor: z.string().max(16).optional(),
  borderColor: z.string().max(16).optional(),
  borderWidth: z.number().min(0).max(20).optional(),
  borderRadius: z.number().min(0).max(100).optional(),
  fontFamily: z.string().max(160).optional(),
  fontSize: z.number().min(6).max(96).optional(),
  fontWeight: z.number().min(100).max(900).optional(),
  textAlign: z.enum(["right", "center", "left"]).optional(),
  locked: z.boolean().optional(),
  hidden: z.boolean().optional(),
});

const systemTemplateDefinitionSchema = z.object({
  id: z.string().min(1).max(120),
  name: z.string().min(1).max(120),
  description: z.string().max(600).optional(),
  createdAt: z.string().max(40).optional(),
  updatedAt: z.string().max(40).optional(),
  canvasElements: z.array(systemTemplateCanvasElementSchema).max(120).optional(),
  summaryTable: z.object({
    enabled: z.boolean(),
    title: z.string().max(180).optional(),
    labelColumnPct: z.number().min(20).max(70).optional(),
    fields: z.array(z.object({
      id: z.string().min(1).max(120),
      sourceKey: z.string().min(1).max(160),
      label: z.string().max(180),
      type: z.enum(["text", "textarea", "number", "date"]).optional(),
      valueTemplate: z.string().max(1000).optional(),
    })).max(60),
  }).optional(),
  colors: z.object({
    primary: z.string().max(16),
    secondary: z.string().max(16),
    accent: z.string().max(16),
    coverText: z.string().max(16),
    text: z.string().max(16),
    mutedText: z.string().max(16),
    pageBackground: z.string().max(16),
    headerBackground: z.string().max(16),
    footerBackground: z.string().max(16),
    closingPrimary: z.string().max(16).optional(),
    closingSecondary: z.string().max(16).optional(),
    closingText: z.string().max(16).optional(),
  }),
  typography: z.object({
    fontFamily: z.string().max(160),
    headingFontFamily: z.string().max(160),
    baseFontSize: z.number().min(8).max(24),
    headingScale: z.number().min(0.7).max(2),
    lineHeight: z.number().min(1).max(3),
    fontWeight: z.number().min(300).max(900),
    googleFontUrl: z.string().url().max(600).optional(),
  }),
  assets: z.object({
    coverBackgroundImage: systemTemplateImageSchema,
    closingBackgroundImage: systemTemplateImageSchema,
    portraitPageBackgroundImage: systemTemplateImageSchema,
    landscapePageBackgroundImage: systemTemplateImageSchema,
    headerImage: systemTemplateImageSchema,
    footerImage: systemTemplateImageSchema,
  }).partial(),
  layout: z.object({
    backgroundFit: z.enum(["cover", "fill"]),
    contentAlign: z.enum(["right", "center", "left"]),
    logoPosition: z.enum(["right", "center", "left"]),
    pageMarginMm: z.number().min(4).max(30),
    headerHeightMm: z.number().min(0).max(50),
    footerHeightMm: z.number().min(0).max(50),
    coverOverlayOpacity: z.number().min(0).max(0.9),
    borderRadiusPx: z.number().min(0).max(32),
    showHeader: z.boolean(),
    showFooter: z.boolean(),
    showLogo: z.boolean(),
    showWatermark: z.boolean(),
    coverColorMode: z.enum(["solid", "gradient"]).optional(),
    coverGradientAngle: z.number().min(0).max(360).optional(),
    closingColorMode: z.enum(["solid", "gradient"]).optional(),
    closingGradientAngle: z.number().min(0).max(360).optional(),
    closingOverlayOpacity: z.number().min(0).max(0.9).optional(),
  }),
});

const updateCompanyReportDefaultsSchema = z.object({
  scope: z
    .object({
      complianceStatement: z.string().max(4000).optional(),
      independenceStatement: z.string().max(4000).optional(),
      intendedUseStatement: z.string().max(4000).optional(),
      scopeOfWorkDetails: z.string().max(6000).optional(),
      valuationBasisDefinition: z.string().max(4000).optional(),
      valuePremiseDefinition: z.string().max(2000).optional(),
      useRestriction: z.string().max(4000).optional(),
      externalSpecialistUse: z.string().max(4000).optional(),
      esgConsiderations: z.string().max(4000).optional(),
      informationSources: z.string().max(6000).optional(),
    })
    .partial()
    .optional(),
  methodology: z
    .object({
      assetSubjectDescription: z.string().max(4000).optional(),
      assetDetailedDescription: z.string().max(6000).optional(),
      methodologyRationale: z.string().max(6000).optional(),
      costApproachDetails: z.string().max(6000).optional(),
      salvageValueDescription: z.string().max(4000).optional(),
      physicalDepreciationDescription: z.string().max(6000).optional(),
      functionalObsolescenceDescription: z.string().max(4000).optional(),
      economicObsolescenceDescription: z.string().max(4000).optional(),
    })
    .partial()
    .optional(),
  assumptions: z
    .object({
      generalAssumptions: z.string().max(6000).optional(),
      specialAssumptions: z.string().max(4000).optional(),
    })
    .partial()
    .optional(),
  customGroups: z
    .array(
      z.object({
        id: z.string().max(120).optional(),
        title: z.string().max(220).optional(),
      }),
    )
    .max(30)
    .optional(),
  customSections: z
    .array(
      z.object({
        id: z.string().max(120).optional(),
        groupId: z.string().max(120).optional(),
        groupTitle: z.string().max(220).optional(),
        sectionNumber: z.string().max(40).optional(),
        title: z.string().max(220).optional(),
        body: z.string().max(50_000).optional(),
      }),
    )
    .max(40)
    .optional(),
  reportDataModels: z
    .array(
      z.object({
        id: z.string().max(120),
        name: z.string().max(160),
        isDefault: z.boolean().optional(),
        sections: z
          .array(
            z.object({
              id: z.string().max(120),
              title: z.string().max(180),
              fields: z
                .array(
                  z.object({
                    id: z.string().max(120),
                    label: z.string().max(180),
                    sourceKey: z.string().max(180),
                    type: z.enum(["text", "textarea", "number", "date"]).optional(),
                    required: z.boolean().optional(),
                    system: z.boolean().optional(),
                  }),
                )
                .max(120),
            }),
          )
          .max(30),
      }),
    )
    .max(12)
    .optional(),
  reportSectionModels: z
    .array(
      z.object({
        id: z.string().max(120),
        name: z.string().max(160),
        isDefault: z.boolean().optional(),
        visibleInReport: z.boolean().optional(),
        sections: z
          .array(
            z.object({
              id: z.string().max(120),
              title: z.string().max(220),
              sectionNumber: z.string().max(40).optional(),
              visibleInReport: z.boolean().optional(),
              systemAnchor: z.string().max(160).optional(),
              items: z
                .array(
                  z.object({
                    id: z.string().max(120),
                    title: z.string().max(220),
                    body: z.string().max(50_000).optional(),
                    visibleInReport: z.boolean().optional(),
                    overrideSystemContent: z.boolean().optional(),
                  }),
                )
                .max(160),
            }),
          )
          .max(50),
      }),
    )
    .max(12)
    .optional(),
  letterhead: z
    .object({
      templateId: z.string().max(80).optional().nullable(),
      outputFormat: z.enum(["pdf", "pptx"]).optional().nullable(),
      customTemplates: z.array(systemTemplateDefinitionSchema).max(20).refine(
        (templates) => templates.reduce((total, template) =>
          total +
          Object.values(template.assets).reduce(
            (assetTotal, asset) => assetTotal + (typeof asset === "string" ? asset.length : 0),
            0,
          ) +
          (template.canvasElements ?? []).reduce(
            (elementTotal, element) => elementTotal + (typeof element.imageDataUrl === "string" ? element.imageDataUrl.length : 0),
            0,
          ), 0) <= COMPANY_REPORT_TEMPLATE_IMAGES_TOTAL_MAX_CHARS,
        { message: "إجمالي صور قوالب النظام كبير جداً" },
      ).optional(),
      companyName: z.string().max(180).optional(),
      headerLine: z.string().max(300).optional(),
      footerText: z.string().max(300).optional(),
      logoPosition: z.enum(["right", "center", "left"]).optional(),
      showOnAllPages: z.boolean().optional(),
      dataModelId: z.string().max(120).optional(),
    })
    .partial()
    .optional(),
  aiTemplates: z.array(aiTemplateSchema).max(20).optional(),
  wordTemplates: z.array(wordTemplateItemSchema).max(20).optional(),
  pptxTemplates: z.array(pptxTemplateItemSchema).max(20).optional(),
  wordTemplate: wordTemplateSchema,
  pptxTemplate: pptxTemplateSchema,
  variableMappings: reportTemplateVariableMappingsSchema,
  excludedVariables: reportTemplateExcludedVariablesSchema,
});

const updateCompanyBrandingSchema = z
  .object({
    logoDataUrl: z
      .union([
        z.string().max(900_000).refine((s) => s.startsWith("data:image/"), { message: "شعار الشركة يجب أن يكون صورة صالحة" }),
        z.literal(""),
        z.null(),
      ])
      .optional(),
    commercialRegistration: z.string().trim().max(32).optional(),
  })
  .refine((v) => v.logoDataUrl !== undefined || v.commercialRegistration !== undefined, {
    message: "لا يوجد تغيير للحفظ؛ حدّث شعار الشركة أو رقم السجل التجاري",
  });

const updateMemberSignatureBodySchema = z.object({
  userId: z.string().trim().min(1).max(64).optional(),
  valuationReportSignatureDataUrl: z.union([
    z
      .string()
      .max(700_000)
      .refine((s) => s === "" || s.startsWith("data:image/"), {
        message: "التوقيع يجب أن يكون صورة صالحة أو فارغاً",
      }),
    z.null(),
  ]),
});

const REPORT_ONLY_SIGNATORY_ID_PREFIX = "ros_";

function newReportOnlySignatoryId(): string {
  return `${REPORT_ONLY_SIGNATORY_ID_PREFIX}${randomId()}`;
}

function isReportOnlySignatoryId(id: string): boolean {
  return id.startsWith(REPORT_ONLY_SIGNATORY_ID_PREFIX);
}

function normalizeReportOnlySignatories(raw: unknown): CompanyReportOnlySignatory[] {
  if (!Array.isArray(raw)) return [];
  const out: CompanyReportOnlySignatory[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    const id = typeof row.id === "string" ? row.id.trim() : "";
    const name = normalizeOptionalText(typeof row.name === "string" ? row.name : null) ?? "";
    if (!id || !name || seen.has(id)) continue;
    seen.add(id);
    const signature =
      typeof row.signatureImageDataUrl === "string" &&
      row.signatureImageDataUrl.startsWith("data:image/")
        ? row.signatureImageDataUrl
        : null;
    out.push({
      id,
      name,
      jobTitle: normalizeOptionalText(typeof row.jobTitle === "string" ? row.jobTitle : null) ?? undefined,
      membershipNo:
        normalizeOptionalText(typeof row.membershipNo === "string" ? row.membershipNo : null) ??
        undefined,
      signatureImageDataUrl: signature,
      productIds: normalizeProductIds(row.productIds), // NEW — reuses the helper already defined at the top of the file
      createdAt: typeof row.createdAt === "string" && row.createdAt.trim() ? row.createdAt : new Date(0).toISOString(),
      updatedAt: typeof row.updatedAt === "string" && row.updatedAt.trim() ? row.updatedAt : new Date(0).toISOString(),
    });
    if (out.length >= 100) break;
  }
  return out;
}

function reportOnlySignatoryToApiRow(row: CompanyReportOnlySignatory): CompanyReportSignatoryRow {
  const jobTitle = normalizeOptionalText(row.jobTitle) ?? "";
  return {
    id: row.id,
    name: row.name,
    jobTitle,
    roleLabel: jobTitle || "معدّ تقرير",
    membershipNo: normalizeOptionalText(row.membershipNo) ?? "",
    signatureImageDataUrl:
      typeof row.signatureImageDataUrl === "string" &&
      row.signatureImageDataUrl.startsWith("data:image/")
        ? row.signatureImageDataUrl
        : "",
    memberRole: "report_only",
    isCompanyAdmin: false,
    isReportOnly: true,
    productIds: row.productIds ?? [], // NEW
  };
}

const createReportOnlySignatorySchema = z.object({
  name: z
    .string()
    .trim()
    .min(2)
    .max(160)
    .refine((value) => isSafeValuationReportName(value), {
      message: "اكتب اسم معدّ التقرير بالحروف، لا رقم جوال",
    }),
  jobTitle: z.string().trim().max(160).optional().or(z.literal("")),
  membershipNo: z.string().trim().max(80).optional().or(z.literal("")),
});

const updateReportOnlySignatorySchema = z.object({
  name: z
    .string()
    .trim()
    .min(2)
    .max(160)
    .refine((value) => isSafeValuationReportName(value), {
      message: "اكتب اسم معدّ التقرير بالحروف، لا رقم جوال",
    })
    .optional(),
  jobTitle: z.string().trim().max(160).optional().or(z.literal("")),
  membershipNo: z.string().trim().max(80).optional().or(z.literal("")),
});

const updateReportOnlySignatorySignatureSchema = z.object({
  signatureImageDataUrl: z.union([
    z
      .string()
      .max(700_000)
      .refine((s) => s === "" || s.startsWith("data:image/"), {
        message: "التوقيع يجب أن يكون صورة صالحة أو فارغاً",
      }),
    z.null(),
  ]),
});

const valueTechProductIdSchema = z.enum([
  "real-estate-valuation",
  "machine-valuation",
  "evaluation-source",
  "value-tech-app",
  "asset-inventory",
  "asset-inspection",
]);

const createCompanySchema = z.object({
  companyName: z.string().trim().min(2).max(120),
  username: z.string().trim().min(3).max(64).optional().or(z.literal("")),
  password: z.string().min(8).max(128),
  email: z.string().email().optional().or(z.literal("")),
  phone: z.string().trim().min(6).max(32).refine(isValidPhoneIdentifier, {
    message: "أدخل رقم الجوال مع مفتاح الدولة، مثل +9665xxxxxxxx",
  }),
  valueTechProductIds: z.array(valueTechProductIdSchema).default([]),
});

const companyUserMemberRoleSchema = z
  .union([
    z.enum([
      "department_head",
      "valuer",
      "associate_valuer",
      "accredited_valuer",
      "data_entry",
      "inspector",
      "reviewer",
    ]),
    z.literal("viewer"),
  ])
  .transform((r) => (r === "viewer" ? "valuer" : r));

function coerceRequestJsonBody(body: unknown): unknown {
  if (body == null) return {};
  if (typeof body === "string") {
    const t = body.trim();
    if (!t) return {};
    try {
      return JSON.parse(t) as unknown;
    } catch {
      return {};
    }
  }
  if (typeof body !== "object" || Array.isArray(body)) return {};
  return body;
}

/** يزيل قيم JSON التي تكسر Zod (مثل email: null) بعد التحليل. */
function sanitizeCompanyUserJsonBody(body: unknown): unknown {
  const base = coerceRequestJsonBody(body);
  if (!base || typeof base !== "object" || Array.isArray(base)) return base;
  const o = { ...(base as Record<string, unknown>) };
  if (o.email === null || o.email === "") delete o.email;
  if (o.phone === null || o.phone === "") delete o.phone;
  if (o.valuationReportDisplayName === null) delete o.valuationReportDisplayName;
  if (o.valuationReportJobTitle === null) delete o.valuationReportJobTitle;
  if (o.valuationReportMembershipNo === null) delete o.valuationReportMembershipNo;
  return o;
}

function asTrimmedString(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === null || v === undefined) return "";
  return String(v);
}

const createCompanyUserSchema = z.object({
  username: z.preprocess(asTrimmedString, z.string().trim().min(3).max(64)).optional(),
  password: z.preprocess(asTrimmedString, z.string().min(8).max(128)),
  role: z.preprocess(asTrimmedString, companyUserMemberRoleSchema),
  productId: z.preprocess(asTrimmedString, valueTechProductIdSchema).optional(),
  email: z.union([z.string().email(), z.literal("")]).optional(),
  valuationReportDisplayName: z.string().trim().max(160).refine(
    (value) => value === "" || isSafeValuationReportName(value),
    { message: "اكتب اسم معدّ التقرير بالحروف، لا رقم جوال" },
  ).optional().or(z.literal("")),
  valuationReportJobTitle: z.string().trim().max(160).optional().or(z.literal("")),
  valuationReportMembershipNo: z.string().trim().max(80).optional().or(z.literal("")),
  phone: z.string().trim().min(6).max(32).refine(isValidPhoneIdentifier, {
    message: "أدخل رقم الجوال مع مفتاح الدولة، مثل +9665xxxxxxxx",
  }),
});

const updateCompanyUserByCompanyAdminBodySchema = z
  .object({
    role: z.preprocess(asTrimmedString, companyUserMemberRoleSchema).optional(),
    productId: z.preprocess(asTrimmedString, valueTechProductIdSchema).optional(),
    email: z.union([z.string().email(), z.literal("")]).optional(),
    valuationReportDisplayName: z.string().trim().max(160).refine(
      (value) => value === "" || isSafeValuationReportName(value),
      { message: "اكتب اسم معدّ التقرير بالحروف، لا رقم جوال" },
    ).optional().or(z.literal("")),
    valuationReportJobTitle: z.string().trim().max(160).optional().or(z.literal("")),
    valuationReportMembershipNo: z.string().trim().max(80).optional().or(z.literal("")),
    phone: z.string().trim().min(6).max(32).refine(isValidPhoneIdentifier, {
      message: "أدخل رقم الجوال مع مفتاح الدولة، مثل +9665xxxxxxxx",
    }).optional(),
    newPassword: z.string().min(8).max(128).optional(),
  })
  .superRefine((data, ctx) => {
    if (
      data.role === undefined &&
      data.productId === undefined &&
      data.email === undefined &&
      data.valuationReportDisplayName === undefined &&
      data.valuationReportJobTitle === undefined &&
      data.valuationReportMembershipNo === undefined &&
      data.phone === undefined &&
      data.newPassword === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "يجب إرسال حقل واحد على الأقل للتحديث.",
      });
    }
  });

function sanitizeCompanyUserUpdateJsonBody(body: unknown): unknown {
  const base = coerceRequestJsonBody(body);
  if (!base || typeof base !== "object" || Array.isArray(base)) return base;
  const o = { ...(base as Record<string, unknown>) };
  if (o.email === null) o.email = "";
  if (o.phone === null) o.phone = "";
  if (o.valuationReportDisplayName === null) o.valuationReportDisplayName = "";
  if (o.valuationReportJobTitle === null) o.valuationReportJobTitle = "";
  if (o.valuationReportMembershipNo === null) o.valuationReportMembershipNo = "";
  return o;
}

export async function createCompanyBySuperAdmin(request: Request, body: unknown) {
  const context = await resolveRequestContext(request);
  assertAdminUser(context.user, context.isUserBlocked);
  assertCsrf(request);

  const parsed = createCompanySchema.safeParse(body);
  if (!parsed.success) {
    throw invalidPayload(parsed.error);
  }

  const db = await getMongoDb();
  const { users, companies, userProfiles, userCompanyMemberships } = getAuthCollections(db);

  const payload = parsed.data;
  const phone = requirePhoneIdentifier(payload.phone);
  const username = phone;
  const usernameLower = username.toLowerCase();
  const email = normalizeOptionalText(payload.email);
  await assertPhoneIdentifierAvailable(users, phone);

  const now = new Date();
  const passwordHash = await hashPassword(payload.password);
  const productIds = payload.valueTechProductIds ?? [];

  const companyInsert = await companies.insertOne({
    name: payload.companyName.trim(),
    valueTechProductIds: productIds,
    createdAt: now,
    updatedAt: now,
    createdByUserId: context.user!._id,
  } as CompanyDoc);

  const companyId = companyInsert.insertedId;

  let userId: import("mongodb").ObjectId;
  let adminMembershipDoc: UserCompanyMembershipMongoDoc | null = null;
  try {
    const userInsert = await users.insertOne({
      username,
      usernameLower,
      passwordHash,
      ...(email ? { email } : {}),
      ...(phone ? { phone } : {}),
      role: "company_admin",
      company: companyId,
      createdAt: now,
      updatedAt: now,
      lastLoginAt: null,
      isBlocked: false,
      blockedAt: null,
    } as UserDoc);
    userId = userInsert.insertedId;
    const memIns = await userCompanyMemberships.insertOne({
      userId,
      companyId,
      role: "company_admin",
      productIds,
      createdAt: now,
      updatedAt: now,
    } as UserCompanyMembershipDoc);
    adminMembershipDoc =
      (await userCompanyMemberships.findOne({ _id: memIns.insertedId })) ?? null;
    await companies.updateOne(
      { _id: companyId },
      { $set: { adminUserId: userId, updatedAt: now } },
    );
  } catch (insertError) {
    await companies.deleteOne({ _id: companyId });
    if (isDuplicateKeyError(insertError)) {
      throw new HttpError(409, "registration_conflict", "Phone number or email conflict.");
    }
    throw insertError;
  }

  await userProfiles.updateOne(
    { userId },
    {
      $set: {
        userId,
        email: email ?? null,
        phone: phone ?? null,
        additionalInfo: null,
        updatedAt: now,
      } satisfies UserProfileDoc,
    },
    { upsert: true }
  );

  await recordActivities(
    context.session._id,
    context.identityId,
    context.user!._id,
    [
      {
        actionType: "company_created",
        actionDetails: {
          companyId: companyId.toString(),
          companyName: payload.companyName.trim(),
          adminUsername: username,
        },
      },
    ],
    {
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      referrer: readHeader(request, "referer"),
    }
  );

  const company = await companies.findOne({ _id: companyId });
  const adminUser = await users.findOne({ _id: userId });
  return {
    context,
    payload: {
      /** Same as `company.id`; explicit link for clients that split company vs users. */
      companyId: companyId.toString(),
      company: company
        ? {
            id: company._id.toString(),
            name: company.name,
            valueTechProductIds: company.valueTechProductIds,
            adminUserId: (company.adminUserId ?? userId).toString(),
            createdAt: company.createdAt.toISOString(),
          }
        : null,
      adminUser: toPublicUser(adminUser, company, {
        membership: adminMembershipDoc,
        allCompanyIds: [companyId.toString()],
      }),
    },
  };
}

export async function listCompaniesForSuperAdmin(request: Request) {
  const context = await resolveRequestContext(request);
  assertAdminUser(context.user, context.isUserBlocked);

  const db = await getMongoDb();
  const { companies, users, userCompanyMemberships } = getAuthCollections(db);
  const rows = await companies.find().sort({ createdAt: -1 }).limit(500).toArray();
  const companyIds = rows.map((c) => c._id);

  const adminByCompany = new Map<string, { id: string; username: string }>();
  if (companyIds.length > 0) {
    const adminMems = await userCompanyMemberships
      .find({ companyId: { $in: companyIds }, role: "company_admin" })
      .toArray();
    const adminUserIds = [...new Set(adminMems.map((m) => m.userId))];
    const adminDocs =
      adminUserIds.length > 0
        ? await users
            .find({ _id: { $in: adminUserIds } })
            .project({ _id: 1, username: 1, phone: 1 })
            .toArray()
        : [];
    const nameById = new Map(
      adminDocs.map((u) => [u._id.toString(), u.phone ?? u.username])
    );
    for (const m of adminMems) {
      const cid = m.companyId.toString();
      if (!adminByCompany.has(cid)) {
        adminByCompany.set(cid, {
          id: m.userId.toString(),
          username: nameById.get(m.userId.toString()) ?? "",
        });
      }
    }
  }

  const memberCountByCompany = new Map<string, number>();
  if (companyIds.length > 0) {
    const counts = await userCompanyMemberships
      .aggregate<{ _id: import("mongodb").ObjectId; n: number }>([
        {
          $match: {
            companyId: { $in: companyIds },
            role: { $in: [...COMPANY_MEMBER_ROLES] },
          },
        },
        { $group: { _id: "$companyId", n: { $sum: 1 } } },
      ])
      .toArray();
    for (const row of counts) {
      if (row._id) memberCountByCompany.set(row._id.toString(), row.n);
    }
  }

  return {
    context,
    payload: {
      companies: rows.map((c) => {
        const adm = adminByCompany.get(c._id.toString());
        return {
          id: c._id.toString(),
          name: c.name,
          valueTechProductIds: c.valueTechProductIds,
          adminUserId: c.adminUserId?.toString() ?? adm?.id ?? "",
          adminUsername: adm?.username ?? "",
          memberCount: memberCountByCompany.get(c._id.toString()) ?? 0,
          createdAt: c.createdAt.toISOString(),
        };
      }),
    },
  };
}

export async function listCompanyUsersForCompanyAdmin(request: Request) {
  const context = await resolveRequestContext(request);
  assertCompanyAdminUser(context);

  const db = await getMongoDb();
  const { users, companies, userCompanyMemberships } = getAuthCollections(db);
  const companyId = context.company!._id;
  const company = await companies.findOne({ _id: companyId });
  const productId = readProductIdFromRequest(request);

  const allMemberLinks = await userCompanyMemberships.find({ companyId }).toArray();
  const memberLinks = productId
    ? allMemberLinks.filter((m) => membershipHasProductAccess(m, productId, company))
    : allMemberLinks;
  const memberIds = memberLinks.map((m) => m.userId);
  const roleByUserId = new Map(
    memberLinks.map((m) => [m.userId.toString(), m.role]),
  );

  const rows = await users
    .find({ _id: { $in: memberIds } })
    .sort({ createdAt: -1 })
    .limit(200)
    .toArray();

  return {
    context,
    payload: {
      company: company
        ? {
            id: company._id.toString(),
            name: company.name,
            valueTechProductIds: company.valueTechProductIds,
            logoDataUrl: company.logoDataUrl ?? null,
            commercialRegistration: company.commercialRegistration?.trim() || "",
            employeeCount: memberLinks.length,
          }
        : null,
      users: rows.map((u) => ({
        id: u._id.toString(),
        username: u.username,
        role: roleByUserId.get(u._id.toString()) ?? "valuer",
        companyId: companyId.toString(),
        email: u.email ?? null,
        phone: u.phone ?? null,
        valuationReportDisplayName: u.valuationReportDisplayName ?? null,
        valuationReportJobTitle: u.valuationReportJobTitle ?? null,
        valuationReportMembershipNo: u.valuationReportMembershipNo ?? null,
        productIds: membershipProductIds(
          memberLinks.find((m) => m.userId.equals(u._id)) ?? null,
          company
        ),
        permissionProfileIds:
          memberLinks.find((m) => m.userId.equals(u._id))?.permissionProfileIds ?? {},
        permissionOverrides:
          memberLinks.find((m) => m.userId.equals(u._id))?.permissionOverrides ?? {},
        createdAt: u.createdAt.toISOString(),
        lastLoginAt: toIso(u.lastLoginAt),
        valuationReportSignatureDataUrl:
          typeof u.valuationReportSignatureDataUrl === "string" &&
          u.valuationReportSignatureDataUrl.startsWith("data:image/")
            ? u.valuationReportSignatureDataUrl
            : null,
      })),
      reportOnlySignatories: normalizeReportOnlySignatories(company?.reportOnlySignatories)
        .filter((row) => reportOnlySignatoryMatchesProduct(row, productId))
              .map(
                (row) => ({
                  id: row.id,
                  name: row.name,
                  jobTitle: row.jobTitle ?? "",
                  membershipNo: row.membershipNo ?? "",
                  signatureImageDataUrl: row.signatureImageDataUrl ?? null,
                  productIds: row.productIds ?? [],
                  createdAt: row.createdAt,
                  updatedAt: row.updatedAt,
                  isReportOnly: true as const,
        }),
      ),
    },
  };
}

async function resolveCompanyAdminReportIdentity(
  db: Awaited<ReturnType<typeof getMongoDb>>,
  companyId: import("mongodb").ObjectId,
  company: { adminUserId?: import("mongodb").ObjectId } | null,
): Promise<{ membershipNo: string | null; name: string | null; phone: string | null }> {
  const { users, userCompanyMemberships } = getAuthCollections(db);
  const adminMem = await userCompanyMemberships.findOne({ companyId, role: "company_admin" });
  const adminUserId = adminMem?.userId ?? company?.adminUserId ?? null;
  if (!adminUserId) return { membershipNo: null, name: null, phone: null };
  const adminUser = await users.findOne({ _id: adminUserId });
  if (!adminUser) return { membershipNo: null, name: null, phone: null };
  return {
    membershipNo: normalizeOptionalText(adminUser.valuationReportMembershipNo) ?? null,
    name: resolveValuationReportDisplayName(adminUser),
    phone: normalizeOptionalText(adminUser.phone) ?? null,
  };
}

export async function getCompanyReportDefaultsForMember(request: Request) {
  const context = await resolveRequestContext(request);
  assertCompanyMemberUser(context);

  const db = await getMongoDb();
  const { users, companies, userCompanyMemberships } = getAuthCollections(db);
  const companyId = context.company!._id;
  const company = await companies.findOne({ _id: companyId });

  const productId = readProductIdFromRequest(request) ?? "machine-valuation";

  const allMemberLinks = await userCompanyMemberships.find({ companyId }).toArray();
  const memberLinks = allMemberLinks.filter((m) =>
    membershipHasProductAccess(m, productId, company),
  );
  const memberIds = memberLinks.map((m) => m.userId);
  const roleByUserId = new Map(
    memberLinks.map((m) => [m.userId.toString(), m.role as CompanyMembershipRole]),
  );

  const memberUsers = await users
    .find({ _id: { $in: memberIds } })
    .sort({ username: 1 })
    .limit(200)
    .toArray();

  const memberSignatoryRows: CompanyReportSignatoryRow[] = memberUsers
    .map((u) => {
      const memRole = roleByUserId.get(u._id.toString()) ?? "valuer";
      const roleLabel =
        normalizeOptionalText(u.valuationReportJobTitle) ??
        COMPANY_MEMBERSHIP_ROLE_LABELS_AR[memRole] ??
        memRole;
      const sig =
        typeof u.valuationReportSignatureDataUrl === "string" &&
        u.valuationReportSignatureDataUrl.startsWith("data:image/")
          ? u.valuationReportSignatureDataUrl
          : "";
      return {
        id: u._id.toString(),
        name: resolveValuationReportDisplayName(u) ?? "",
        jobTitle: normalizeOptionalText(u.valuationReportJobTitle) ?? "",
        roleLabel,
        membershipNo: normalizeOptionalText(u.valuationReportMembershipNo) ?? "",
        signatureImageDataUrl: sig,
        memberRole: memRole,
        isCompanyAdmin: memRole === "company_admin",
        isReportOnly: false,
      };
    })
    .sort(
      (a, b) =>
        Number(b.isCompanyAdmin) - Number(a.isCompanyAdmin) ||
        a.name.localeCompare(b.name, "ar"),
    );

  const reportOnlyRows = normalizeReportOnlySignatories(company?.reportOnlySignatories)
    .filter((row) => reportOnlySignatoryMatchesProduct(row, productId))
    .map(reportOnlySignatoryToApiRow)
    .sort((a, b) => a.name.localeCompare(b.name, "ar"));

  const reportSignatoryRows = [...memberSignatoryRows, ...reportOnlyRows];

  const companyAdminIdentity = await resolveCompanyAdminReportIdentity(db, companyId, company);

  return {
    context,
    payload: {
      companyName: company?.name ?? "",
      logoDataUrl: company?.logoDataUrl ?? null,
      commercialRegistration: company?.commercialRegistration?.trim() || "",
      /** رقم عضوية مدير الشركة مباشرة من ‎users.valuationReportMembershipNo‎ — للغلاف والتوقيعات. */
      companyAdminMembershipNo: companyAdminIdentity.membershipNo,
      companyAdminName: companyAdminIdentity.name,
      reportSignatoryRows,
      reportDefaults: resolveCompanyReportDefaults(company?.reportDefaults, {
        companyName: company?.name,
        adminPhone: companyAdminIdentity.phone,
        adminUsername: companyAdminIdentity.name,
      }),
    },
  };
}

const updateCompanySerialNumberingSchema = z.object({
  referenceNumber: z.object({
    valueType: z.enum(["numbers", "letters", "mixed"]),
    length: z.number({ invalid_type_error: "أدخل طول الرقم المرجعي." }).int().min(1).max(12),
    hasPrefix: z.boolean(),
    prefixKind: z.enum(["letters", "year", "month", "day"]).optional(),
    prefixKinds: z.array(z.enum(["letters", "year", "month", "day"])).max(4).optional(),
    prefixLetters: z.string().max(8).optional(),
    separatePrefix: z.boolean().optional(),
  }).superRefine((value, ctx) => {
    if (!value.hasPrefix) return;
    const kinds = (value.prefixKinds?.length ? value.prefixKinds : value.prefixKind ? [value.prefixKind] : [])
      .filter((kind, index, list) => list.indexOf(kind) === index);
    if (kinds.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["prefixKinds"],
        message: "اختر نوعاً واحداً على الأقل للبادئة.",
      });
      return;
    }
    if (!kinds.includes("letters")) return;
    const letters = sanitizePrefixLetters(value.prefixLetters);
    if (!letters) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["prefixLetters"],
        message: "أدخل أحرف البادئة مثل SV.",
      });
    }
  }),
});

export async function getCompanySerialNumberingForCompanyAdmin(request: Request) {
  const context = await resolveRequestContext(request);
  assertCompanyAdminUser(context);

  const db = await getMongoDb();
  const companyId = context.company!._id;
  const company = await getAuthCollections(db).companies.findOne(
    { _id: companyId },
    { projection: { serialNumbering: 1, projectSequenceCounter: 1 } },
  );
  const settings = resolveSerialNumberingSettings(company?.serialNumbering);
  const currentCounter =
    typeof company?.projectSequenceCounter === "number" && Number.isFinite(company.projectSequenceCounter)
      ? Math.max(0, Math.trunc(company.projectSequenceCounter))
      : 0;
  const nextSequence = currentCounter + 1;
  const now = new Date();
  return {
    context,
    payload: {
      settings,
      currentCounter,
      nextSequence,
      preview: formatReferenceNumber(settings.referenceNumber, 1, now),
      nextPreview: formatReferenceNumber(settings.referenceNumber, nextSequence, now),
    },
  };
}

export async function updateCompanySerialNumberingByCompanyAdmin(request: Request, body: unknown) {
  const context = await resolveRequestContext(request);
  assertCompanyAdminUser(context);
  assertCsrf(request);

  const parsed = updateCompanySerialNumberingSchema.safeParse(coerceRequestJsonBody(body));
  if (!parsed.success) {
    throw invalidPayload(parsed.error);
  }

  const settings = resolveSerialNumberingSettings({
    referenceNumber: {
      ...parsed.data.referenceNumber,
      prefixLetters: sanitizePrefixLetters(parsed.data.referenceNumber.prefixLetters),
      separatePrefix: parsed.data.referenceNumber.separatePrefix === true,
    },
  });

  const db = await getMongoDb();
  const companyId = context.company!._id;
  await getAuthCollections(db).companies.updateOne(
    { _id: companyId },
    { $set: { serialNumbering: settings, updatedAt: new Date() } as Partial<CompanyDoc> },
  );

  const company = await getAuthCollections(db).companies.findOne(
    { _id: companyId },
    { projection: { projectSequenceCounter: 1 } },
  );
  const currentCounter =
    typeof company?.projectSequenceCounter === "number" && Number.isFinite(company.projectSequenceCounter)
      ? Math.max(0, Math.trunc(company.projectSequenceCounter))
      : 0;
  const nextSequence = currentCounter + 1;
  const now = new Date();
  return {
    context,
    payload: {
      ok: true as const,
      settings,
      currentCounter,
      nextSequence,
      preview: formatReferenceNumber(settings.referenceNumber, 1, now),
      nextPreview: formatReferenceNumber(settings.referenceNumber, nextSequence, now),
    },
  };
}

/**
 * Returns the persisted (and seed-filled) report defaults for the current
 * company admin so that the dashboard form is pre-populated and editable.
 */
export async function getCompanyReportDefaultsForCompanyAdmin(request: Request) {
  const context = await resolveRequestContext(request);
  assertCompanyAdminUser(context);

  const db = await getMongoDb();
  const { companies } = getAuthCollections(db);
  const companyId = context.company!._id;
  const company = await companies.findOne({ _id: companyId });
  return {
    context,
    payload: {
      reportDefaults: resolveCompanyReportDefaults(company?.reportDefaults, {
        companyName: company?.name,
        adminPhone: context.user.phone,
        adminUsername: context.user.username,
      }),
    },
  };
}

/**
 * Replaces the company-level final-report templates. Only fields included in
 * the payload are overwritten; missing fields fall back to the seeded values
 * on read.
 */
export async function updateCompanyReportDefaultsByCompanyAdmin(request: Request, body: unknown) {
  const context = await resolveRequestContext(request);
  assertCompanyAdminUser(context);
  assertCsrf(request);

  const parsed = updateCompanyReportDefaultsSchema.safeParse(coerceRequestJsonBody(body));
  if (!parsed.success) {
    throw invalidPayload(parsed.error);
  }

  const db = await getMongoDb();
  const { companies } = getAuthCollections(db);
  const companyId = context.company!._id;
  const existingCompany = await companies.findOne(
    { _id: companyId },
    { projection: { reportDefaults: 1 } },
  );
  const incomingDefaults = { ...parsed.data } as Record<string, unknown>;
  const existingDefaults = existingCompany?.reportDefaults as Record<string, unknown> | undefined;
  // A pre-catalogue client only knows the singleton field. Let it update the
  // first template without silently discarding the rest of the catalogue.
  for (const kind of ["word", "pptx"] as const) {
    const listKey = kind === "word" ? "wordTemplates" : "pptxTemplates";
    const legacyKey = kind === "word" ? "wordTemplate" : "pptxTemplate";
    if (Object.prototype.hasOwnProperty.call(incomingDefaults, listKey)) continue;
    const existingList = Array.isArray(existingDefaults?.[listKey])
      ? (existingDefaults?.[listKey] as unknown[]).slice(0, 20)
      : [];
    if (existingList.length === 0) continue;
    if (!Object.prototype.hasOwnProperty.call(incomingDefaults, legacyKey)) {
      incomingDefaults[listKey] = existingList;
      continue;
    }
    const incomingLegacy = incomingDefaults[legacyKey];
    incomingDefaults[listKey] = incomingLegacy
      ? [incomingLegacy, ...existingList.slice(1)]
      : existingList.slice(1);
  }
  // القوالب المحفوظة قبل هذا الحفظ: ملف ناقص لقالب لم يُستبدل لا يوقف الحفظ (‎fileMissing‎)
  const storedTemplates = new Map<string, Record<string, unknown>>();
  for (const [kind, listKey, legacyKey] of [
    ["word", "wordTemplates", "wordTemplate"],
    ["pptx", "pptxTemplates", "pptxTemplate"],
  ] as const) {
    const list = Array.isArray(existingDefaults?.[listKey])
      ? (existingDefaults?.[listKey] as unknown[])
      : existingDefaults?.[legacyKey]
        ? [existingDefaults[legacyKey]]
        : [];
    list.forEach((item, index) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return;
      const row = item as Record<string, unknown>;
      const id = sanitizeReportDefaultsText(row.id, 120) || `${kind}-template-${index + 1}`;
      if (!storedTemplates.has(`${kind}:${id}`)) storedTemplates.set(`${kind}:${id}`, row);
    });
  }
  const storageContext: CompanyReportTemplateStorageContext = {
    uploadedBlobs: [],
    pendingLocalWrites: [],
    storedTemplates,
  };
  let sanitized: CompanyReportDefaults;
  try {
    const defaultsWithStoredAssets = await persistCompanyReportDefaultsAssets(
      incomingDefaults,
      companyId.toString(),
      storageContext,
    );
    sanitized = sanitizeCompanyReportDefaults(defaultsWithStoredAssets);
    const savedAt = new Date();
    const update = await companies.updateOne(
      { _id: companyId },
      { $set: { reportDefaults: sanitized, updatedAt: savedAt, reportSettingsUpdatedAt: savedAt } as Partial<CompanyDoc> },
    );
    if (update.matchedCount !== 1) {
      throw new HttpError(404, "not_found", "Company was not found while saving report templates.");
    }
  } catch (error) {
    await discardUncommittedCompanyReportTemplateBlobs(storageContext);
    throw error;
  }

  // ما حُذف بهذا الحفظ (نموذج، قسم، حقل، قالب…) ينتقل إلى سلة المحذوفات. إعدادات
  // التقرير تخص نظام تقييم الآلات والمعدات ما لم يُصرَّح بغيره.
  const trashedTemplates: Record<string, unknown[]> = { wordTemplates: [], pptxTemplates: [] };
  if (readProductIdFromRequest(request) !== "real-estate-valuation" && existingCompany?.reportDefaults) {
    try {
      const previous = existingCompany.reportDefaults as unknown as Record<string, unknown>;
      // مفتاح لم يرسله العميل لا يُعد حذفاً لمحتواه.
      const sent = (key: string) => Object.prototype.hasOwnProperty.call(incomingDefaults, key);
      const next: Record<string, unknown> = { ...(sanitized as unknown as Record<string, unknown>) };
      for (const key of ["reportDataModels", "reportSectionModels", "wordTemplates", "pptxTemplates"]) {
        if (!sent(key)) next[key] = previous[key];
      }
      const sentLetterhead = incomingDefaults.letterhead as { customTemplates?: unknown } | undefined;
      if (!Array.isArray(sentLetterhead?.customTemplates)) next.letterhead = previous.letterhead;
      const removals = diffRemovedEmbeddedItems(
        { reportDefaults: previous },
        { reportDefaults: next },
        COMPANY_REPORT_DEFAULTS_TRASH_SPECS,
      );
      for (const removal of removals) {
        if (removal.kind === "wordTemplate") trashedTemplates.wordTemplates!.push(removal.item);
        if (removal.kind === "pptxTemplate") trashedTemplates.pptxTemplates!.push(removal.item);
      }
      await trashEmbeddedRemovals(
        db,
        mvTrashActorFromContext(context),
        { collection: companies.collectionName, docId: companyId },
        removals,
      );
    } catch (error) {
      console.warn(`Could not move removed report settings to trash: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  try {
    await finalizeCompanyReportTemplateStorage(
      companyId.toString(),
      existingCompany?.reportDefaults,
      storageContext,
      trashedTemplates,
    );
  } catch (error) {
    // The database now references an intact GridFS object. Cleanup and local
    // mirroring are deliberately non-fatal after that durable commit.
    console.warn(
      `Could not finalize company report template storage: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  return {
    context,
    payload: {
      ok: true as const,
      reportDefaults: resolveCompanyReportDefaults(sanitized, {
        companyName: context.company.name,
        adminPhone: context.user.phone,
        adminUsername: context.user.username,
      }),
    },
  };
}

export async function updateCompanyBrandingByCompanyAdmin(request: Request, body: unknown) {
  const context = await resolveRequestContext(request);
  assertCompanyAdminUser(context);
  assertCsrf(request);

  const parsed = updateCompanyBrandingSchema.safeParse(coerceRequestJsonBody(body));
  if (!parsed.success) {
    throw invalidPayload(parsed.error);
  }

  const db = await getMongoDb();
  const { companies } = getAuthCollections(db);
  const companyId = context.company!._id;
  const now = new Date();
  const $set: Partial<CompanyDoc> = { updatedAt: now };

  if (parsed.data.logoDataUrl !== undefined) {
    const v = parsed.data.logoDataUrl;
    $set.logoDataUrl = v === "" || v === null ? null : v;
  }
  if (parsed.data.commercialRegistration !== undefined) {
    const value = parsed.data.commercialRegistration.trim();
    $set.commercialRegistration = value || null;
  }

  // الشعار والسجل التجاري يُطبعان في تقرير النظام: تغيّرهما فعلًا يُسجَّل في ‎reportSettingsUpdatedAt‎
  const currentBranding = await companies.findOne(
    { _id: companyId },
    { projection: { logoDataUrl: 1, commercialRegistration: 1 } },
  );
  if (
    ($set.logoDataUrl !== undefined && ($set.logoDataUrl ?? null) !== (currentBranding?.logoDataUrl ?? null)) ||
    ($set.commercialRegistration !== undefined &&
      ($set.commercialRegistration ?? null) !== (currentBranding?.commercialRegistration?.trim() || null))
  ) {
    $set.reportSettingsUpdatedAt = now;
  }

  if ($set.logoDataUrl === null && isMvProductRequest(request)) {
    const previousLogo = (await companies.findOne({ _id: companyId }, { projection: { logoDataUrl: 1, name: 1 } }));
    if (previousLogo?.logoDataUrl) {
      await trashClearedValue(db, context, {
        kind: "companyLogo",
        label: previousLogo.name ?? "",
        collection: companies.collectionName,
        docId: companyId,
        field: "logoDataUrl",
        previous: previousLogo.logoDataUrl,
      });
    }
  }

  await companies.updateOne({ _id: companyId }, { $set });

  return {
    context,
    payload: { ok: true as const },
  };
}

export async function updateCompanyMemberReportSignatureByCompanyAdmin(request: Request, body: unknown) {
  const context = await resolveRequestContext(request);
  assertCompanyMemberUser(context);
  assertCsrf(request);

  const parsed = updateMemberSignatureBodySchema.safeParse(coerceRequestJsonBody(body));
  if (!parsed.success) {
    throw invalidPayload(parsed.error);
  }

  const requestedTargetOid = tryParseObjectId(parsed.data.userId);
  const targetOid =
    context.companyMembership.role === "company_admin"
      ? requestedTargetOid
      : context.user._id;
  if (!targetOid) {
    throw new HttpError(400, "invalid_user_id", "Invalid user id.");
  }

  const db = await getMongoDb();
  const { users, userCompanyMemberships } = getAuthCollections(db);
  const companyId = context.company!._id;

  const link = await userCompanyMemberships.findOne({ companyId, userId: targetOid });
  if (!link) {
    throw new HttpError(403, "forbidden", "User is not a member of this company.");
  }
  if (context.companyMembership.role !== "company_admin" && !targetOid.equals(context.user._id)) {
    throw new HttpError(403, "forbidden", "Only company administrators can modify another user signature.");
  }

  const raw = parsed.data.valuationReportSignatureDataUrl;
  const url = raw === "" || raw === null ? null : raw;
  const now = new Date();
  const target = await users.findOne(
    { _id: targetOid },
    { projection: { username: 1, valuationReportDisplayName: 1, valuationReportSignatureDataUrl: 1 } },
  );

  if (url === null && isMvProductRequest(request)) {
    if (target?.valuationReportSignatureDataUrl) {
      await trashClearedValue(db, context, {
        kind: "userSignature",
        label: target.valuationReportDisplayName?.trim() || target.username,
        collection: users.collectionName,
        docId: targetOid,
        field: "valuationReportSignatureDataUrl",
        previous: target.valuationReportSignatureDataUrl,
      });
    }
  }

  const result = await users.updateOne(
    { _id: targetOid },
    {
      $set: {
        valuationReportSignatureDataUrl: url,
        updatedAt: now,
      } satisfies Partial<UserDoc>,
    }
  );

  if (result.matchedCount === 0) {
    throw new HttpError(404, "not_found", "User not found.");
  }
  if (changesMemberReportIdentity(target, { valuationReportSignatureDataUrl: url })) {
    await markMemberReportIdentityChanged(db, targetOid, now);
  }

  return {
    context,
    payload: { ok: true as const },
  };
}

export async function getCurrentCompanyUserSignature(request: Request) {
  const context = await resolveRequestContext(request);
  assertCompanyMemberUser(context);

  const value = context.user.valuationReportSignatureDataUrl;
  return {
    context,
    payload: {
      userId: context.user._id.toString(),
      valuationReportSignatureDataUrl:
        typeof value === "string" && value.startsWith("data:image/") ? value : null,
    },
  };
}

export async function createCompanyReportOnlySignatory(request: Request, body: unknown) {
  const context = await resolveRequestContext(request);
  assertCompanyAdminUser(context);
  assertCsrf(request);

  const parsed = createReportOnlySignatorySchema.safeParse(coerceRequestJsonBody(body));
  if (!parsed.success) {
    throw invalidPayload(parsed.error);
  }

  const db = await getMongoDb();
  const { companies } = getAuthCollections(db);
  const companyId = context.company!._id;
  const company = await companies.findOne({ _id: companyId });
  if (!company) {
    throw new HttpError(404, "not_found", "Company not found.");
  }

  // NEW — pick up the product the admin was working in when they created this signatory
  const productId = readProductIdFromRequest(request);

  const nowIso = new Date().toISOString();
  const next: CompanyReportOnlySignatory = {
    id: newReportOnlySignatoryId(),
    name: parsed.data.name.trim(),
    jobTitle: normalizeOptionalText(parsed.data.jobTitle) ?? undefined,
    membershipNo: normalizeOptionalText(parsed.data.membershipNo) ?? undefined,
    signatureImageDataUrl: null,
    productIds: productId ? [productId] : [], // NEW
    createdAt: nowIso,
    updatedAt: nowIso,
  };
  const existing = normalizeReportOnlySignatories(company.reportOnlySignatories);
  if (existing.length >= 100) {
    throw new HttpError(400, "limit_reached", "تم بلوغ الحد الأقصى لمعدّي التقارير.");
  }

  await companies.updateOne(
    { _id: companyId },
    {
      $set: {
        reportOnlySignatories: [...existing, next],
        updatedAt: new Date(),
      } satisfies Partial<CompanyDoc>,
    },
  );

  return {
    context,
    payload: {
      signatory: {
        id: next.id,
        name: next.name,
        jobTitle: next.jobTitle ?? "",
        membershipNo: next.membershipNo ?? "",
        signatureImageDataUrl: null,
        productIds: next.productIds ?? [], // NEW
        createdAt: next.createdAt,
        updatedAt: next.updatedAt,
        isReportOnly: true as const,
      },
    },
  };
}

export async function updateCompanyReportOnlySignatory(
  request: Request,
  signatoryId: string,
  body: unknown,
) {
  const context = await resolveRequestContext(request);
  assertCompanyAdminUser(context);
  assertCsrf(request);

  const id = String(signatoryId || "").trim();
  if (!id || !isReportOnlySignatoryId(id)) {
    throw new HttpError(400, "invalid_id", "Invalid report preparer id.");
  }

  const parsed = updateReportOnlySignatorySchema.safeParse(coerceRequestJsonBody(body));
  if (!parsed.success) {
    throw invalidPayload(parsed.error);
  }

  const db = await getMongoDb();
  const { companies } = getAuthCollections(db);
  const companyId = context.company!._id;
  const company = await companies.findOne({ _id: companyId });
  if (!company) {
    throw new HttpError(404, "not_found", "Company not found.");
  }

  const existing = normalizeReportOnlySignatories(company.reportOnlySignatories);
  const index = existing.findIndex((row) => row.id === id);
  if (index < 0) {
    throw new HttpError(404, "not_found", "Report preparer not found.");
  }

  const current = existing[index]!;
  const nowIso = new Date().toISOString();
  const updated: CompanyReportOnlySignatory = {
    ...current,
    name: parsed.data.name !== undefined ? parsed.data.name.trim() : current.name,
    jobTitle:
      parsed.data.jobTitle !== undefined
        ? normalizeOptionalText(parsed.data.jobTitle) ?? undefined
        : current.jobTitle,
    membershipNo:
      parsed.data.membershipNo !== undefined
        ? normalizeOptionalText(parsed.data.membershipNo) ?? undefined
        : current.membershipNo,
    updatedAt: nowIso,
  };
  const nextRows = [...existing];
  nextRows[index] = updated;

  await companies.updateOne(
    { _id: companyId },
    {
      $set: {
        reportOnlySignatories: nextRows,
        updatedAt: new Date(),
        // معدّ تقرير تغيّر: ملف «قيمة» أُنشئ قبل هذا لا يُعتمد
        reportSettingsUpdatedAt: new Date(),
      } satisfies Partial<CompanyDoc>,
    },
  );

  return {
    context,
    payload: {
      signatory: {
        id: updated.id,
        name: updated.name,
        jobTitle: updated.jobTitle ?? "",
        membershipNo: updated.membershipNo ?? "",
        signatureImageDataUrl: updated.signatureImageDataUrl ?? null,
        createdAt: updated.createdAt,
        updatedAt: updated.updatedAt,
        isReportOnly: true as const,
      },
    },
  };
}

export async function updateCompanyReportOnlySignatorySignature(
  request: Request,
  signatoryId: string,
  body: unknown,
) {
  const context = await resolveRequestContext(request);
  assertCompanyAdminUser(context);
  assertCsrf(request);

  const id = String(signatoryId || "").trim();
  if (!id || !isReportOnlySignatoryId(id)) {
    throw new HttpError(400, "invalid_id", "Invalid report preparer id.");
  }

  const parsed = updateReportOnlySignatorySignatureSchema.safeParse(coerceRequestJsonBody(body));
  if (!parsed.success) {
    throw invalidPayload(parsed.error);
  }

  const db = await getMongoDb();
  const { companies } = getAuthCollections(db);
  const companyId = context.company!._id;
  const company = await companies.findOne({ _id: companyId });
  if (!company) {
    throw new HttpError(404, "not_found", "Company not found.");
  }

  const existing = normalizeReportOnlySignatories(company.reportOnlySignatories);
  const index = existing.findIndex((row) => row.id === id);
  if (index < 0) {
    throw new HttpError(404, "not_found", "Report preparer not found.");
  }

  const raw = parsed.data.signatureImageDataUrl;
  const url = raw === "" || raw === null ? null : raw;
  const nowIso = new Date().toISOString();
  if (url === null && existing[index]!.signatureImageDataUrl && isMvProductRequest(request)) {
    await trashClearedValue(db, context, {
      kind: "signatorySignature",
      label: existing[index]!.name ?? "",
      collection: companies.collectionName,
      docId: companyId,
      arrayField: "reportOnlySignatories",
      itemId: id,
      field: "signatureImageDataUrl",
      previous: existing[index]!.signatureImageDataUrl,
    });
  }
  const nextRows = [...existing];
  nextRows[index] = {
    ...existing[index]!,
    signatureImageDataUrl: url,
    updatedAt: nowIso,
  };

  await companies.updateOne(
    { _id: companyId },
    {
      $set: {
        reportOnlySignatories: nextRows,
        updatedAt: new Date(),
        // معدّ تقرير تغيّر: ملف «قيمة» أُنشئ قبل هذا لا يُعتمد
        reportSettingsUpdatedAt: new Date(),
      } satisfies Partial<CompanyDoc>,
    },
  );

  return { context, payload: { ok: true as const } };
}

export async function deleteCompanyReportOnlySignatory(request: Request, signatoryId: string) {
  const context = await resolveRequestContext(request);
  assertCompanyAdminUser(context);
  assertCsrf(request);

  const id = String(signatoryId || "").trim();
  if (!id || !isReportOnlySignatoryId(id)) {
    throw new HttpError(400, "invalid_id", "Invalid report preparer id.");
  }

  const db = await getMongoDb();
  const { companies } = getAuthCollections(db);
  const companyId = context.company!._id;
  const company = await companies.findOne({ _id: companyId });
  if (!company) {
    throw new HttpError(404, "not_found", "Company not found.");
  }

  const existing = normalizeReportOnlySignatories(company.reportOnlySignatories);
  const nextRows = existing.filter((row) => row.id !== id);
  if (nextRows.length === existing.length) {
    throw new HttpError(404, "not_found", "Report preparer not found.");
  }

  if (isMvProductRequest(request)) {
    // نقل معدّ التقرير (مع توقيعه) إلى سلة المحذوفات ليعود إلى ترتيبه نفسه.
    await trashEmbeddedRemovals(
      db,
      mvTrashActorFromContext(context),
      { collection: companies.collectionName, docId: companyId },
      diffRemovedEmbeddedItems(
        { reportOnlySignatories: existing },
        { reportOnlySignatories: nextRows },
        [{ field: "reportOnlySignatories", kind: "reportSignatory", labelKeys: ["name", "displayName", "jobTitle"] }],
      ),
    );
  }

  await companies.updateOne(
    { _id: companyId },
    {
      $set: {
        reportOnlySignatories: nextRows,
        updatedAt: new Date(),
        // معدّ تقرير تغيّر: ملف «قيمة» أُنشئ قبل هذا لا يُعتمد
        reportSettingsUpdatedAt: new Date(),
      } satisfies Partial<CompanyDoc>,
    },
  );

  return { context, payload: { ok: true as const } };
}

export async function createCompanyUserByCompanyAdmin(request: Request, body: unknown) {
  const context = await resolveRequestContext(request);
  assertCompanyAdminUser(context);
  assertCsrf(request);

  const parsed = createCompanyUserSchema.safeParse(sanitizeCompanyUserJsonBody(body));
  if (!parsed.success) {
    throw invalidPayload(parsed.error);
  }

  const db = await getMongoDb();
  const { users, userProfiles, companies, userCompanyMemberships } = getAuthCollections(db);

  const payload = parsed.data;
  const phone = requirePhoneIdentifier(payload.phone);
  const username = phone;
  const usernameLower = username.toLowerCase();
  const email = normalizeOptionalText(payload.email);
  const displayName = normalizeOptionalText(payload.valuationReportDisplayName);
  const jobTitle = normalizeOptionalText(payload.valuationReportJobTitle);
  const membershipNo = normalizeOptionalText(payload.valuationReportMembershipNo);

  const now = new Date();
  const passwordHash = await hashPassword(payload.password);
  const companyId = context.company!._id;
  const company = await companies.findOne({ _id: companyId });
  const productId = payload.productId ?? readProductIdFromRequest(request);
  if (productId && !membershipProductIds(context.companyMembership, company).includes(productId)) {
    throw new HttpError(403, "forbidden", "Company does not have access to this product.");
  }

  const existingUser = await findUserByLoginIdentifier(users, phone);
  if (existingUser) {
    if (existingUser.role === "super_admin") {
      throw new HttpError(409, "registration_conflict", "Phone number is already used by an administrator.");
    }
    const existingLink = await userCompanyMemberships.findOne({
      userId: existingUser._id,
      companyId,
    });
    if (!existingLink) {
      throw new HttpError(409, "registration_conflict", "Phone number is already used in another company.");
    }

    const nextProductIds = productId
      ? mergeProductIds(membershipProductIds(existingLink, company), productId, company)
      : normalizeProductIds(existingLink.productIds);
    const membershipSet: Partial<UserCompanyMembershipDoc> = {
      updatedAt: now,
      ...(nextProductIds.length > 0 ? { productIds: nextProductIds } : {}),
    };
    if (existingLink.role !== "company_admin") {
      membershipSet.role = payload.role;
    }

    await userCompanyMemberships.updateOne(
      { _id: existingLink._id },
      {
        $set: membershipSet,
      },
    );
    // عاد العضو إلى جدول معدّي تقارير الآلات والمعدات في المشاريع التي اختارته
    if (
      !membershipShownInMvReports(existingLink.role, existingLink.productIds) &&
      membershipShownInMvReports(existingLink.role, membershipSet.productIds ?? existingLink.productIds)
    ) {
      await markCompanyReportSettingsChanged(db, [companyId], now);
    }

    const userSet: Partial<UserDoc> = { updatedAt: now };
    if (email) userSet.email = email;
    if (payload.valuationReportDisplayName !== undefined) {
      userSet.valuationReportDisplayName = displayName ?? null;
    }
    if (payload.valuationReportJobTitle !== undefined) {
      userSet.valuationReportJobTitle = jobTitle ?? null;
    }
    if (payload.valuationReportMembershipNo !== undefined) {
      userSet.valuationReportMembershipNo = membershipNo ?? null;
    }
    if (!existingUser.company || existingUser.company.equals(companyId)) {
      userSet.company = companyId;
      if (existingLink.role !== "company_admin") {
        userSet.role = payload.role as UserRole;
      }
    }
    await users.updateOne({ _id: existingUser._id }, { $set: userSet });
    if (changesMemberReportIdentity(existingUser, userSet)) {
      await markMemberReportIdentityChanged(db, existingUser._id, now);
    }
    await userProfiles.updateOne(
      { userId: existingUser._id },
      {
        $set: {
          userId: existingUser._id,
          email: email ?? existingUser.email ?? null,
          phone: phone ?? existingUser.phone ?? null,
          updatedAt: now,
        },
        $setOnInsert: {
          additionalInfo: null,
        },
      },
      { upsert: true },
    );

    const linkedUser = await users.findOne({ _id: existingUser._id });
    const linkedMembership =
      (await userCompanyMemberships.findOne({ _id: existingLink._id })) ?? existingLink;

    await recordActivities(
      context.session._id,
      context.identityId,
      context.user._id,
      [
        {
          actionType: "company_user_product_linked",
          actionDetails: {
            targetUserId: existingUser._id.toString(),
            role: payload.role,
            username,
            productId,
          },
        },
      ],
      {
        ipAddress: context.ipAddress,
        userAgent: context.userAgent,
        referrer: readHeader(request, "referer"),
      },
    );

    return {
      context,
      payload: {
        user: toPublicUser(linkedUser, company, {
          membership: linkedMembership,
          allCompanyIds: [companyId.toString()],
        }),
      },
    };
  }

  let userId: import("mongodb").ObjectId;
  let newMembership: UserCompanyMembershipMongoDoc | null = null;
  try {
    const inserted = await users.insertOne({
      username,
      usernameLower,
      passwordHash,
      ...(email ? { email } : {}),
      ...(phone ? { phone } : {}),
      ...(displayName ? { valuationReportDisplayName: displayName } : {}),
      ...(jobTitle ? { valuationReportJobTitle: jobTitle } : {}),
      ...(membershipNo ? { valuationReportMembershipNo: membershipNo } : {}),
      role: payload.role as UserRole,
      company: companyId,
      createdAt: now,
      updatedAt: now,
      lastLoginAt: null,
      isBlocked: false,
      blockedAt: null,
    } as UserDoc);
    userId = inserted.insertedId;
    const memIns = await userCompanyMemberships.insertOne({
      userId,
      companyId,
      role: payload.role,
      productIds: mergeProductIds([], productId, company),
      createdAt: now,
      updatedAt: now,
    } as UserCompanyMembershipDoc);
    newMembership =
      (await userCompanyMemberships.findOne({ _id: memIns.insertedId })) ?? null;
  } catch (insertError) {
    if (isDuplicateKeyError(insertError)) {
      throw new HttpError(409, "registration_conflict", "Phone number or email conflict.");
    }
    throw insertError;
  }

  await userProfiles.updateOne(
    { userId },
    {
      $set: {
        userId,
        email: email ?? null,
        phone: phone ?? null,
        additionalInfo: null,
        updatedAt: now,
      } satisfies UserProfileDoc,
    },
    { upsert: true }
  );

  const newUser = await users.findOne({ _id: userId });

  await recordActivities(
    context.session._id,
    context.identityId,
    context.user._id,
    [
      {
        actionType: "company_user_created",
        actionDetails: {
          targetUserId: userId,
          role: payload.role,
          productId,
          username,
        },
      },
    ],
    {
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      referrer: readHeader(request, "referer"),
    }
  );

  return {
    context,
    payload: {
      user: toPublicUser(newUser, company, {
        membership: newMembership,
        allCompanyIds: [companyId.toString()],
      }),
    },
  };
}

export async function updateCompanyUserByCompanyAdmin(
  request: Request,
  userId: string,
  body: unknown
) {
  const context = await resolveRequestContext(request);
  assertCompanyAdminUser(context);
  assertCsrf(request);

  const parsed = updateCompanyUserByCompanyAdminBodySchema.safeParse(
    sanitizeCompanyUserUpdateJsonBody(body)
  );
  if (!parsed.success) {
    throw invalidPayload(parsed.error);
  }

  const targetOid = tryParseObjectId(userId);
  if (!targetOid) {
    throw new HttpError(400, "invalid_id", "Invalid user id.");
  }

  const db = await getMongoDb();
  const { users, userProfiles, userCompanyMemberships } = getAuthCollections(db);
  const companyId = context.company!._id;

  const link = await userCompanyMemberships.findOne({ companyId, userId: targetOid });
  if (!link) {
    throw new HttpError(403, "forbidden", "User is not a member of this company.");
  }

  const isSelf = targetOid.equals(context.user!._id);
  if (link.role === "company_admin") {
    if (!isSelf) {
      throw new HttpError(403, "forbidden", "Only super admin can modify another company administrator.");
    }
    if (parsed.data.role !== undefined) {
      throw new HttpError(400, "invalid_action", "Cannot change your own role from this panel.");
    }
  }

  const now = new Date();
  const userSet: Partial<UserDoc> = { updatedAt: now };
  const profileSet: Partial<UserProfileDoc> = { updatedAt: now };

  if (parsed.data.newPassword) {
    userSet.passwordHash = await hashPassword(parsed.data.newPassword);
  }

  if (parsed.data.email !== undefined) {
    const em = normalizeOptionalText(parsed.data.email === "" ? undefined : parsed.data.email);
    userSet.email = em ?? null;
    profileSet.email = em ?? null;
  }

  if (parsed.data.phone !== undefined) {
    const ph = requirePhoneIdentifier(parsed.data.phone);
    await assertPhoneIdentifierAvailable(users, ph, targetOid);
    userSet.username = ph;
    userSet.usernameLower = ph.toLowerCase();
    userSet.phone = ph;
    profileSet.phone = ph;
  }

  if (parsed.data.valuationReportDisplayName !== undefined) {
    userSet.valuationReportDisplayName =
      normalizeOptionalText(parsed.data.valuationReportDisplayName) ?? null;
  }

  if (parsed.data.valuationReportJobTitle !== undefined) {
    userSet.valuationReportJobTitle = normalizeOptionalText(parsed.data.valuationReportJobTitle) ?? null;
  }

  if (parsed.data.valuationReportMembershipNo !== undefined) {
    userSet.valuationReportMembershipNo = normalizeOptionalText(parsed.data.valuationReportMembershipNo) ?? null;
  }

  if (parsed.data.role !== undefined) {
    const nextRole = parsed.data.role as CompanyMembershipRole;
    await userCompanyMemberships.updateOne(
      { _id: link._id },
      { $set: { role: nextRole, updatedAt: now } }
    );
    const targetUser = await users.findOne({ _id: targetOid });
    if (targetUser?.company && targetUser.company.equals(companyId)) {
      userSet.role = nextRole as UserRole;
    }
  }

  if (parsed.data.productId !== undefined) {
    const nextProductIds = mergeProductIds(
      membershipProductIds(link, context.company),
      parsed.data.productId,
      context.company,
    );
    await userCompanyMemberships.updateOne(
      { _id: link._id },
      { $set: { productIds: nextProductIds, updatedAt: now } },
    );
    // عاد العضو إلى جدول معدّي تقارير الآلات والمعدات في المشاريع التي اختارته
    if (!membershipShownInMvReports(link.role, link.productIds) && membershipShownInMvReports(link.role, nextProductIds)) {
      await markCompanyReportSettingsChanged(db, [companyId], now);
    }
  }

  // القيم الحالية لاسم/مسمى/عضوية المقيّم: لمعرفة إن تغيّرت فعلًا (يُسجَّل في إعدادات تقرير شركاته)
  const identityBefore = [...MEMBER_REPORT_IDENTITY_KEYS, "username"].some((key) =>
    Object.prototype.hasOwnProperty.call(userSet, key),
  )
    ? await users.findOne(
        { _id: targetOid },
        {
          projection: {
            username: 1,
            valuationReportDisplayName: 1,
            valuationReportJobTitle: 1,
            valuationReportMembershipNo: 1,
          },
        },
      )
    : null;
  if (Object.keys(userSet).length > 1 || userSet.passwordHash) {
    try {
      const res = await users.updateOne({ _id: targetOid }, { $set: userSet });
      if (res.matchedCount === 0) {
        throw new HttpError(404, "not_found", "User not found.");
      }
    } catch (updateError) {
      if (isDuplicateKeyError(updateError)) {
        throw new HttpError(409, "registration_conflict", "Phone number or email conflict.");
      }
      throw updateError;
    }
  }
  if (identityBefore && changesMemberReportIdentity(identityBefore, userSet)) {
    await markMemberReportIdentityChanged(db, targetOid, now);
  }

  await userProfiles.updateOne(
    { userId: targetOid },
    {
      $set: {
        userId: targetOid,
        ...profileSet,
        updatedAt: now,
        additionalInfo: null,
      } satisfies UserProfileDoc,
    },
    { upsert: true }
  );

  if (parsed.data.newPassword && !isSelf) {
    await forceLogoutUserSessions([targetOid]);
  }

  await recordActivities(
    context.session._id,
    context.identityId,
    context.user._id,
    [
      {
        actionType: "company_user_updated",
        actionDetails: {
          targetUserId: targetOid.toString(),
          fields: Object.keys(parsed.data).filter((k) => parsed.data[k as keyof typeof parsed.data] !== undefined),
        },
      },
    ],
    {
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      referrer: readHeader(request, "referer"),
    }
  );

  return {
    context,
    payload: { ok: true as const },
  };
}

export async function deleteCompanyUserByCompanyAdmin(request: Request, userId: string) {
  const context = await resolveRequestContext(request);
  assertCompanyAdminUser(context);
  assertCsrf(request);

  const companyOid = context.company!._id;
  const memberOid = tryParseObjectId(userId);
  if (!memberOid) {
    throw new HttpError(400, "invalid_id", "Invalid user id.");
  }
  if (memberOid.equals(context.user!._id)) {
    throw new HttpError(400, "invalid_action", "Cannot delete your own account.");
  }

  const db = await getMongoDb();
  const { users, userProfiles, userCompanyMemberships, companies } = getAuthCollections(db);
  const link = await userCompanyMemberships.findOne({
    userId: memberOid,
    companyId: companyOid,
  });
  if (!link) {
    throw new HttpError(404, "not_found", "User not found in this company.");
  }
  if (link.role === "company_admin") {
    throw new HttpError(400, "invalid_action", "Cannot delete a company administrator.");
  }

  const productId = readProductIdFromRequest(request);
  // الحذف من داخل نظام تقييم الآلات والمعدات ينقل المستخدم إلى سلة المحذوفات.
  const trashTarget = productId === "machine-valuation" ? await users.findOne({ _id: memberOid }) : null;
  const trashLabel = trashTarget
    ? trashTarget.valuationReportDisplayName?.trim() || trashTarget.username
    : "";
  if (productId) {
    const company = await companies.findOne({ _id: companyOid });
    const currentProductIds = membershipProductIds(link, company);
    const remainingProductIds = currentProductIds.filter((id) => id !== productId);
    if (remainingProductIds.length > 0) {
      if (trashTarget) {
        await createMvTrashEntry(db, mvTrashActorFromContext(context), {
          kind: "companyUser",
          label: trashLabel,
          data: {
            mode: "unlinkProduct",
            collection: userCompanyMemberships.collectionName,
            membershipId: link._id,
            productId,
          },
        });
      }
      await userCompanyMemberships.updateOne(
        { _id: link._id },
        { $set: { productIds: remainingProductIds, updatedAt: new Date() } },
      );
      // خرج العضو من جدول معدّي تقارير الآلات والمعدات في المشاريع التي اختارته
      if (membershipShownInMvReports(link.role, link.productIds) && !membershipShownInMvReports(link.role, remainingProductIds)) {
        await markCompanyReportSettingsChanged(db, [companyOid]);
      }
      await recordActivities(
        context.session._id,
        context.identityId,
        context.user._id,
        [
          {
            actionType: "company_user_product_unlinked",
            actionDetails: {
              companyId: companyOid.toString(),
              targetUserId: memberOid.toString(),
              productId,
            },
          },
        ],
        {
          ipAddress: context.ipAddress,
          userAgent: context.userAgent,
          referrer: readHeader(request, "referer"),
        },
      );
      return {
        context,
        payload: { success: true as const, productUnlinked: true as const },
      };
    }
  }

  if (trashTarget) {
    // العضوية — ومعها الحساب وملفه إن كانت عضويته الوحيدة — تُحفظ لتعود كما كانت.
    const otherMemberships = await userCompanyMemberships.countDocuments({ userId: memberOid, _id: { $ne: link._id } });
    const removesAccount = otherMemberships === 0 && trashTarget.role !== "super_admin";
    const profile = removesAccount ? await userProfiles.findOne({ userId: memberOid }) : null;
    await createMvTrashEntry(db, mvTrashActorFromContext(context), {
      kind: "companyUser",
      label: trashLabel,
      data: { mode: "delete", userId: memberOid },
      docs: [
        { collection: userCompanyMemberships.collectionName, doc: link },
        ...(removesAccount ? [{ collection: users.collectionName, doc: trashTarget }] : []),
        ...(profile ? [{ collection: userProfiles.collectionName, doc: profile }] : []),
      ],
    });
  }
  await userCompanyMemberships.deleteOne({ _id: link._id });
  // خرج العضو من جدول معدّي تقارير الآلات والمعدات في المشاريع التي اختارته
  if (membershipShownInMvReports(link.role, link.productIds)) {
    await markCompanyReportSettingsChanged(db, [companyOid]);
  }
  const remaining = await userCompanyMemberships.countDocuments({ userId: memberOid });
  if (remaining === 0) {
    const user = await users.findOne({ _id: memberOid });
    if (user && user.role !== "super_admin") {
      await forceLogoutUserSessions([memberOid]);
      await userProfiles.deleteOne({ userId: memberOid });
      await users.deleteOne({ _id: memberOid });
    }
  } else {
    const all = await userCompanyMemberships.find({ userId: memberOid }).toArray();
    const adminMem = all.find((x) => x.role === "company_admin");
    const primary = adminMem ?? all[0];
    if (primary) {
      const newRole: UserRole =
        primary.role === "company_admin" ? "company_admin" : (primary.role as UserRole);
      await users.updateOne(
        { _id: memberOid },
        {
          $set: {
            role: newRole,
            company: primary.companyId,
            updatedAt: new Date(),
          },
          $unset: { companyId: "", company_id: "" },
        }
      );
    }
  }

  await recordActivities(
    context.session._id,
    context.identityId,
    context.user._id,
    [
      {
        actionType: "company_user_deleted",
        actionDetails: { companyId: companyOid.toString(), targetUserId: memberOid.toString() },
      },
    ],
    {
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      referrer: readHeader(request, "referer"),
    }
  );

  return {
    context,
    payload: { success: true as const },
  };
}

/**
 * يُخرج المستخدم من كل أجهزته فعلًا مثل ‎logoutUser‎: الجلسة تفقد المستخدم (‎userId: null‎) وتُمسح من
 * الذاكرة المؤقتة. ‎isActive: false‎ وحده لا يكفي: ‎context.ts‎ يعيد تفعيل الجلسة مع أول طلب بمستخدمها.
 * كل جلسات المستخدم لا النشطة فقط: جلسة أُوقفت سابقًا بلا مسح ‎userId‎ كانت ستعود بالطريقة نفسها.
 */
async function forceLogoutUserSessions(userIds: import("mongodb").ObjectId[]) {
  if (userIds.length === 0) return;
  await forceEndSessions({ userId: { $in: userIds } });
}

/** نفس الإنهاء الكامل لكل جلسات هوية (جهاز) من صفحة المشرف العام: حظر أو خروج عن طريق ‎identityId‎. */
async function forceLogoutIdentitySessions(identityIds: string[]) {
  if (identityIds.length === 0) return;
  await forceEndSessions({ identityId: { $in: identityIds } });
}

/** الدالة المشتركة: ‎isActive: false‎ للنشطة، ثم ‎userId/activeCompanyId: null‎ للكل، ثم المسح من الذاكرة المؤقتة. */
async function forceEndSessions(filter: Filter<SessionDoc>) {
  const db = await getMongoDb();
  const { sessions } = getAuthCollections(db);
  const now = new Date();
  const rows = await sessions.find(filter, { projection: { _id: 1 } }).toArray();
  if (rows.length === 0) return;
  const sessionIds = rows.map((row) => row._id);
  // وقت الانتهاء للجلسات النشطة فقط؛ المنتهية سابقًا تحتفظ بوقت انتهائها
  await sessions.updateMany(
    { _id: { $in: sessionIds }, isActive: true },
    { $set: { isActive: false, endTime: now, lastSeenAt: now } },
  );
  await sessions.updateMany(
    { _id: { $in: sessionIds } },
    { $set: { userId: null, activeCompanyId: null } },
  );
  await Promise.all(sessionIds.map((sessionId) => deleteCachedSession(sessionId)));
}

const updateCompanyBySuperAdminSchema = z.object({
  companyName: z.string().trim().min(2).max(120).optional(),
  valueTechProductIds: z.array(valueTechProductIdSchema).optional(),
  adminEmail: z.union([z.string().email(), z.literal("")]).optional(),
  adminPhone: z.string().trim().min(6).max(32).refine(isValidPhoneIdentifier, {
    message: "أدخل رقم الجوال مع مفتاح الدولة، مثل +9665xxxxxxxx",
  }).optional(),
  adminNewPassword: z.string().min(8).max(128).optional(),
});

export async function getCompanyDetailForSuperAdmin(request: Request, companyId: string) {
  const context = await resolveRequestContext(request);
  assertAdminUser(context.user, context.isUserBlocked);

  const companyOid = tryParseObjectId(companyId);
  if (!companyOid) {
    throw new HttpError(400, "invalid_id", "Invalid company id.");
  }

  const db = await getMongoDb();
  const { companies, users, userProfiles, userCompanyMemberships } = getAuthCollections(db);
  const company = await companies.findOne({ _id: companyOid });
  if (!company) {
    throw new HttpError(404, "not_found", "Company not found.");
  }

  let adminId = company.adminUserId;
  if (!adminId) {
    const fallbackAdmin = await userCompanyMemberships.findOne({
      companyId: companyOid,
      role: "company_admin",
    });
    adminId = fallbackAdmin?.userId;
  }
  const adminUser = adminId ? await users.findOne({ _id: adminId }) : null;
  const adminProfile = adminId ? await userProfiles.findOne({ userId: adminId }) : null;
  const adminMembership =
    adminId && adminUser
      ? await userCompanyMemberships.findOne({
          userId: adminId,
          companyId: companyOid,
        })
      : null;

  const memberLinks = await userCompanyMemberships
    .find({
      companyId: companyOid,
      role: { $in: [...COMPANY_MEMBER_ROLES] },
    })
    .toArray();
  const memberUsers =
    memberLinks.length > 0
      ? await users
          .find({ _id: { $in: memberLinks.map((m) => m.userId) } })
          .sort({ createdAt: -1 })
          .toArray()
      : [];
  const memByUserId = new Map(memberLinks.map((m) => [m.userId.toString(), m]));
  const memberProfiles = await userProfiles
    .find({ userId: { $in: memberUsers.map((u) => u._id) } })
    .toArray();
  const profileByUserId = new Map(memberProfiles.map((p) => [p.userId.toString(), p]));

  return {
    context,
    payload: {
      company: {
        id: company._id.toString(),
        name: company.name,
        valueTechProductIds: company.valueTechProductIds,
        adminUserId: adminId ? adminId.toString() : "",
        createdAt: company.createdAt.toISOString(),
        updatedAt: company.updatedAt.toISOString(),
      },
      admin: adminUser
        ? {
            user: toPublicUser(adminUser, company, {
              membership: adminMembership,
              allCompanyIds: [companyOid.toString()],
            }),
            profile: toPublicUserProfile(adminProfile, {
              userId: adminUser._id,
              email: adminUser.email ?? null,
              phone: adminUser.phone ?? null,
              updatedAt: adminUser.updatedAt,
            }),
          }
        : null,
      members: memberUsers.map((u) => ({
        user: toPublicUser(u, company, {
          membership: memByUserId.get(u._id.toString()) ?? null,
          allCompanyIds: [companyOid.toString()],
        }),
        profile: toPublicUserProfile(profileByUserId.get(u._id.toString()) ?? null, {
          userId: u._id,
          email: u.email ?? null,
          phone: u.phone ?? null,
          updatedAt: u.updatedAt,
        }),
      })),
    },
  };
}

export async function updateCompanyBySuperAdmin(
  request: Request,
  companyId: string,
  body: unknown
) {
  const context = await resolveRequestContext(request);
  assertAdminUser(context.user, context.isUserBlocked);
  assertCsrf(request);

  const parsed = updateCompanyBySuperAdminSchema.safeParse(body);
  if (!parsed.success) {
    throw invalidPayload(parsed.error);
  }

  const db = await getMongoDb();
  const { companies, users, userProfiles, userCompanyMemberships } = getAuthCollections(db);
  const companyOid = tryParseObjectId(companyId);
  if (!companyOid) {
    throw new HttpError(400, "invalid_id", "Invalid company id.");
  }
  const company = await companies.findOne({ _id: companyOid });
  if (!company) {
    throw new HttpError(404, "not_found", "Company not found.");
  }

  const now = new Date();
  const updates = parsed.data;

  if (updates.companyName !== undefined || updates.valueTechProductIds !== undefined) {
    await companies.updateOne(
      { _id: companyOid },
      {
        $set: {
          ...(updates.companyName !== undefined ? { name: updates.companyName } : {}),
          ...(updates.valueTechProductIds !== undefined
            ? { valueTechProductIds: updates.valueTechProductIds }
            : {}),
          // اسم الشركة يُطبع في التقرير (اسم منشأة التقييم)
          ...(updates.companyName !== undefined && updates.companyName !== company.name
            ? { reportSettingsUpdatedAt: now }
            : {}),
          updatedAt: now,
        },
      }
    );
  }

  let adminId = company.adminUserId;
  if (!adminId) {
    const adm = await userCompanyMemberships.findOne({
      companyId: companyOid,
      role: "company_admin",
    });
    adminId = adm?.userId;
  }

  if (adminId) {
    if (updates.adminNewPassword) {
      await users.updateOne(
        { _id: adminId },
        {
          $set: {
            passwordHash: await hashPassword(updates.adminNewPassword),
            updatedAt: now,
          },
        }
      );
    }
    if (updates.adminEmail !== undefined) {
      const e = normalizeOptionalText(updates.adminEmail);
      await users.updateOne(
        { _id: adminId },
        {
          $set: {
            email: e ?? null,
            updatedAt: now,
          },
        }
      );
    }
    if (updates.adminPhone !== undefined) {
      const p = requirePhoneIdentifier(updates.adminPhone);
      await assertPhoneIdentifierAvailable(users, p, adminId);
      const adminBefore = await users.findOne(
        { _id: adminId },
        { projection: { username: 1, valuationReportDisplayName: 1 } },
      );
      await users.updateOne(
        { _id: adminId },
        {
          $set: {
            username: p,
            usernameLower: p.toLowerCase(),
            phone: p,
            updatedAt: now,
          },
        }
      );
      // اسم الدخول القديم قد يكون هو الاسم المطبوع للمدير في التقرير
      if (changesMemberReportIdentity(adminBefore, { username: p })) {
        await markMemberReportIdentityChanged(db, adminId, now);
      }
    }
    if (adminId && (updates.adminEmail !== undefined || updates.adminPhone !== undefined)) {
      const u = await users.findOne({ _id: adminId });
      if (u) {
        await userProfiles.updateOne(
          { userId: adminId },
          {
            $set: {
              userId: adminId,
              email: u.email ?? null,
              phone: u.phone ?? null,
              updatedAt: now,
            } satisfies UserProfileDoc,
          },
          { upsert: true }
        );
      }
    }
  }

  await recordActivities(
    context.session._id,
    context.identityId,
    context.user._id,
    [
      {
        actionType: "company_updated_by_super_admin",
        actionDetails: { companyId: companyOid.toString(), keys: Object.keys(updates) },
      },
    ],
    {
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      referrer: readHeader(request, "referer"),
    }
  );

  return getCompanyDetailForSuperAdmin(request, companyOid.toString());
}

export async function deleteCompanyBySuperAdmin(request: Request, companyId: string) {
  const context = await resolveRequestContext(request);
  assertAdminUser(context.user, context.isUserBlocked);
  assertCsrf(request);

  const companyOid = tryParseObjectId(companyId);
  if (!companyOid) {
    throw new HttpError(400, "invalid_id", "Invalid company id.");
  }

  const db = await getMongoDb();
  const { companies, users, userProfiles, userCompanyMemberships } = getAuthCollections(db);
  const company = await companies.findOne({ _id: companyOid });
  if (!company) {
    throw new HttpError(404, "not_found", "Company not found.");
  }

  const memberRows = await userCompanyMemberships.find({ companyId: companyOid }).toArray();
  const affectedUserIds = memberRows.map((m) => m.userId);

  await forceLogoutUserSessions(affectedUserIds);
  await userCompanyMemberships.deleteMany({ companyId: companyOid });

  for (const uid of affectedUserIds) {
    const remaining = await userCompanyMemberships.countDocuments({ userId: uid });
    if (remaining > 0) continue;
    const u = await users.findOne({ _id: uid });
    if (u?.role === "super_admin") continue;
    await userProfiles.deleteOne({ userId: uid });
    await users.deleteOne({ _id: uid });
  }

  await companies.deleteOne({ _id: companyOid });

  await recordActivities(
    context.session._id,
    context.identityId,
    context.user._id,
    [{ actionType: "company_deleted", actionDetails: { companyId: companyOid.toString(), name: company.name } }],
    {
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      referrer: readHeader(request, "referer"),
    }
  );

  return {
    context,
    payload: { success: true },
  };
}

export async function deleteCompanyMemberBySuperAdmin(
  request: Request,
  companyId: string,
  userId: string
) {
  const context = await resolveRequestContext(request);
  assertAdminUser(context.user, context.isUserBlocked);
  assertCsrf(request);

  const companyOid = tryParseObjectId(companyId);
  const memberOid = tryParseObjectId(userId);
  if (!companyOid || !memberOid) {
    throw new HttpError(400, "invalid_id", "Invalid company or user id.");
  }

  const db = await getMongoDb();
  const { users, userProfiles, userCompanyMemberships } = getAuthCollections(db);
  const link = await userCompanyMemberships.findOne({
    userId: memberOid,
    companyId: companyOid,
  });
  if (!link) {
    throw new HttpError(404, "not_found", "User not found in this company.");
  }
  if (link.role === "company_admin") {
    throw new HttpError(
      400,
      "invalid_action",
      "Cannot delete company admin. Delete the whole company instead."
    );
  }

  await userCompanyMemberships.deleteOne({ _id: link._id });
  // خرج العضو من جدول معدّي تقارير الآلات والمعدات في المشاريع التي اختارته
  if (membershipShownInMvReports(link.role, link.productIds)) {
    await markCompanyReportSettingsChanged(db, [companyOid]);
  }
  const remaining = await userCompanyMemberships.countDocuments({ userId: memberOid });
  if (remaining === 0) {
    const user = await users.findOne({ _id: memberOid });
    if (user && user.role !== "super_admin") {
      await forceLogoutUserSessions([memberOid]);
      await userProfiles.deleteOne({ userId: memberOid });
      await users.deleteOne({ _id: memberOid });
    }
  } else {
    const all = await userCompanyMemberships.find({ userId: memberOid }).toArray();
    const adminMem = all.find((x) => x.role === "company_admin");
    const primary = adminMem ?? all[0];
    if (primary) {
      const newRole: UserRole =
        primary.role === "company_admin" ? "company_admin" : (primary.role as UserRole);
      await users.updateOne(
        { _id: memberOid },
        {
          $set: {
            role: newRole,
            company: primary.companyId,
            updatedAt: new Date(),
          },
          $unset: { companyId: "", company_id: "" },
        },
      );
    }
  }

  await recordActivities(
    context.session._id,
    context.identityId,
    context.user._id,
    [
      {
        actionType: "company_member_deleted",
        actionDetails: { companyId: companyOid.toString(), targetUserId: memberOid.toString() },
      },
    ],
    {
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      referrer: readHeader(request, "referer"),
    }
  );

  return {
    context,
    payload: { success: true },
  };
}

const setActiveCompanySchema = z.object({
  companyId: z.string().trim().min(1),
});

export async function setActiveCompanyForUser(request: Request, body: unknown) {
  const context = await resolveRequestContext(request);
  if (!context.user) {
    throw new HttpError(401, "not_authenticated", "Authentication required.");
  }
  if (context.isUserBlocked) {
    throw new HttpError(403, "user_blocked", "User account is blocked.");
  }
  assertCsrf(request);

  const parsed = setActiveCompanySchema.safeParse(body);
  if (!parsed.success) {
    throw new HttpError(400, "invalid_payload", "اختر شركة صالحة أولاً.");
  }
  const oid = tryParseObjectId(parsed.data.companyId);
  if (!oid) {
    throw new HttpError(400, "invalid_id", "Invalid company id.");
  }

  const db = await getMongoDb();
  const { companies, userCompanyMemberships, sessions } = getAuthCollections(db);

  if (context.user.role === "super_admin") {
    const co = await companies.findOne({ _id: oid });
    if (!co) {
      throw new HttpError(404, "not_found", "Company not found.");
    }
  } else {
    const ok = await userCompanyMemberships.findOne({
      userId: context.user._id,
      companyId: oid,
    });
    if (!ok) {
      throw new HttpError(403, "forbidden", "Not a member of this company.");
    }
  }

  const now = new Date();
  await sessions.updateOne(
    { _id: context.session._id },
    { $set: { activeCompanyId: oid, lastSeenAt: now } }
  );
  const nextSession = { ...context.session, activeCompanyId: oid, lastSeenAt: now };
  await writeCachedSession(
    nextSession,
    getEffectiveSessionTimeoutMinutes(context.config.sessionTimeoutMinutes) * 60
  );

  const nextContext = await resolveRequestContext(request);
  return {
    context: nextContext,
    payload: {
      ok: true as const,
      user: publicUserFromContext(nextContext),
    },
  };
}

export async function getAdminConfigPayload(request: Request) {
  const context = await resolveRequestContext(request);
  assertAdminUser(context.user, context.isUserBlocked);
  return {
    context,
    payload: context.config,
  };
}

export async function updateAdminConfigPayload(request: Request, body: unknown) {
  const context = await resolveRequestContext(request);
  assertAdminUser(context.user, context.isUserBlocked);
  assertCsrf(request);

  const parsed = adminConfigSchema.safeParse(body);
  if (!parsed.success) {
    throw invalidPayload(parsed.error);
  }

  const updates = parsed.data;
  const now = new Date();
  const db = await getMongoDb();
  const { adminConfig } = getAuthCollections(db);
  await adminConfig.updateOne(
    { _id: "system" },
    {
      $set: {
        ...updates,
        updatedAt: now,
        updatedBy: context.user._id.toString(),
      },
    }
  );
  invalidateSystemConfigCache();

  const nextConfig = await adminConfig.findOne({ _id: "system" });
  await recordActivities(
    context.session._id,
    context.identityId,
    context.user._id,
    [
      {
        actionType: "admin_config_update",
        actionDetails: updates as Record<string, unknown>,
      },
    ],
    {
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      referrer: readHeader(request, "referer"),
    }
  );

  return {
    context,
    payload: nextConfig,
  };
}

export async function listAdminUsers(request: Request) {
  const context = await resolveRequestContext(request);
  assertAdminUser(context.user, context.isUserBlocked);

  const db = await getMongoDb();
  const { sessions, users, guestAttempts, blockedEntities } = getAuthCollections(db);
  const [identitySessionStats, userDocs, guestDocs, blockedDocs] = await Promise.all([
    sessions
      .aggregate<{
        _id: string;
        userId?: string | null;
        localBackupId?: string | null;
        totalSessions: number;
        activeSessions: number;
        totalDurationMs: number;
        lastActiveAt?: Date | null;
        firstSeenAt?: Date | null;
        lastSessionId?: string | null;
        primaryIpAddress?: string | null;
        deviceTypes?: Array<string | null>;
      }>([
        {
          $sort: { lastSeenAt: -1 },
        },
        {
          $group: {
            _id: "$identityId",
            userId: { $max: "$userId" },
            localBackupId: { $max: "$localBackupId" },
            totalSessions: { $sum: 1 },
            activeSessions: {
              $sum: {
                $cond: [{ $eq: ["$isActive", true] }, 1, 0],
              },
            },
            totalDurationMs: { $sum: { $ifNull: ["$durationMs", 0] } },
            lastActiveAt: { $max: "$lastSeenAt" },
            firstSeenAt: { $min: "$firstVisitAt" },
            lastSessionId: { $first: "$_id" },
            primaryIpAddress: { $first: "$geo.ipAddress" },
            deviceTypes: { $addToSet: "$device.type" },
          },
        },
      ])
      .toArray(),
    users.find().toArray(),
    guestAttempts.find().toArray(),
    blockedEntities.find({ entityType: "identity" }).toArray(),
  ]);

  const usersById = new Map(userDocs.map((user) => [user._id.toString(), user]));
  const guestAttemptsByIdentity = new Map(
    guestDocs.map((item) => [item.identityId, item.attemptCount])
  );
  const blockedIdentitySet = new Set(blockedDocs.map((item) => item.entityId));

  const toTimestamp = (value?: Date | null) => {
    if (!value) return 0;
    const timestamp = value.getTime();
    return Number.isNaN(timestamp) ? 0 : timestamp;
  };

  type IdentityNode = {
    identityId: string;
    userId: string | null;
    localBackupId: string | null;
    totalSessions: number;
    activeSessions: number;
    totalDurationMs: number;
    lastActiveAt: Date | null;
    firstSeenAt: Date | null;
    lastSessionId: string | null;
    primaryIpAddress: string | null;
    deviceTypes: string[];
    attemptsUsed: number;
    isIdentityBlocked: boolean;
  };

  const identityNodes: IdentityNode[] = identitySessionStats.map((item) => ({
    identityId: item._id,
    userId: item.userId != null ? String(item.userId) : null,
    localBackupId: normalizeOptionalText(item.localBackupId) ?? null,
    totalSessions: item.totalSessions ?? 0,
    activeSessions: item.activeSessions ?? 0,
    totalDurationMs: item.totalDurationMs ?? 0,
    lastActiveAt: item.lastActiveAt ?? null,
    firstSeenAt: item.firstSeenAt ?? null,
    lastSessionId: item.lastSessionId ?? null,
    primaryIpAddress: normalizeOptionalText(item.primaryIpAddress) ?? null,
    deviceTypes: Array.from(
      new Set(
        (item.deviceTypes ?? [])
          .map((value) => (typeof value === "string" ? value.trim() : ""))
          .filter((value) => value.length > 0)
      )
    ),
    attemptsUsed: guestAttemptsByIdentity.get(item._id) ?? 0,
    isIdentityBlocked: blockedIdentitySet.has(item._id),
  }));

  const registeredBuckets = new Map<string, IdentityNode[]>();
  const guestBuckets = new Map<string, IdentityNode[]>();

  for (const node of identityNodes) {
    if (node.userId && usersById.has(node.userId)) {
      const existing = registeredBuckets.get(node.userId) ?? [];
      existing.push(node);
      registeredBuckets.set(node.userId, existing);
      continue;
    }
    const guestKey = node.localBackupId
      ? `local:${node.localBackupId}`
      : `identity:${node.identityId}`;
    const existing = guestBuckets.get(guestKey) ?? [];
    existing.push(node);
    guestBuckets.set(guestKey, existing);
  }

  const buildRowFromNodes = (
    nodes: IdentityNode[],
    options: {
      entityId: string;
      userId: string | null;
      username: string;
      role: string;
      registrationStatus: "registered" | "guest";
      registrationDate: string | null;
      isBlocked: boolean;
      localBackupId: string | null;
      guestGroupKey: string | null;
    }
  ) => {
    const uniqueIdentityIds = Array.from(
      new Set(nodes.map((node) => node.identityId).filter((value) => value.length > 0))
    );
    const uniqueDeviceTypes = Array.from(
      new Set(
        nodes
          .flatMap((node) => node.deviceTypes)
          .filter((value) => value.length > 0)
      )
    );
    const totalSessions = nodes.reduce((sum, node) => sum + node.totalSessions, 0);
    const activeSessions = nodes.reduce((sum, node) => sum + node.activeSessions, 0);
    const totalDurationMs = nodes.reduce((sum, node) => sum + node.totalDurationMs, 0);
    const attemptsUsed = nodes.reduce((sum, node) => sum + node.attemptsUsed, 0);
    const primaryNode =
      nodes
        .slice()
        .sort((left, right) => toTimestamp(right.lastActiveAt) - toTimestamp(left.lastActiveAt))[0] ??
      nodes[0];
    const lastActiveAt =
      nodes.length > 0
        ? new Date(Math.max(...nodes.map((node) => toTimestamp(node.lastActiveAt))))
        : null;
    const firstSeenAt =
      nodes.length > 0
        ? new Date(
            Math.min(
              ...nodes.map((node) => {
                const timestamp = toTimestamp(node.firstSeenAt);
                return timestamp > 0 ? timestamp : Number.MAX_SAFE_INTEGER;
              })
            )
          )
        : null;

    return {
      entityId: options.entityId,
      identityId: primaryNode?.identityId ?? "",
      identityIds: uniqueIdentityIds,
      identityCount: uniqueIdentityIds.length,
      guestGroupKey: options.guestGroupKey,
      localBackupId: options.localBackupId,
      lastSessionId: primaryNode?.lastSessionId ?? null,
      primaryIpAddress: primaryNode?.primaryIpAddress ?? null,
      deviceTypes: uniqueDeviceTypes,
      userId: options.userId,
      username: options.username,
      role: options.role,
      registrationStatus: options.registrationStatus,
      registrationDate: options.registrationDate,
      lastActiveAt: toIso(lastActiveAt),
      firstSeenAt:
        firstSeenAt && Number.isFinite(firstSeenAt.getTime()) && firstSeenAt.getTime() < Number.MAX_SAFE_INTEGER
          ? toIso(firstSeenAt)
          : null,
      totalSessions,
      activeSessions,
      totalDurationMs,
      attemptsUsed,
      attemptsRemaining:
        options.registrationStatus === "guest"
          ? Math.max(context.config.guestAttemptLimit - attemptsUsed, 0)
          : 0,
      isBlocked: options.isBlocked,
    };
  };

  const registeredRows = Array.from(registeredBuckets.entries())
    .map(([userId, nodes]) => {
      const user = usersById.get(userId);
      if (!user) return null;
      const latestNode =
        nodes
          .slice()
          .sort((left, right) => toTimestamp(right.lastActiveAt) - toTimestamp(left.lastActiveAt))[0] ??
        nodes[0];
      return buildRowFromNodes(nodes, {
        entityId: `user:${user._id.toString()}`,
        userId: user._id.toString(),
        username: user.username,
        role: user.role,
        registrationStatus: "registered",
        registrationDate: user.createdAt?.toISOString() ?? null,
        isBlocked: Boolean(user.isBlocked),
        localBackupId: latestNode?.localBackupId ?? null,
        guestGroupKey: null,
      });
    })
    .filter((row): row is NonNullable<typeof row> => Boolean(row));

  const guestRows = Array.from(guestBuckets.entries()).map(([guestKey, nodes]) => {
    const latestNode =
      nodes
        .slice()
        .sort((left, right) => toTimestamp(right.lastActiveAt) - toTimestamp(left.lastActiveAt))[0] ??
      nodes[0];
    const displayName = latestNode?.localBackupId
      ? `Guest ${latestNode.localBackupId.slice(0, 8)}`
      : "Guest Visitor";
    return {
      ...buildRowFromNodes(nodes, {
        entityId: guestKey,
        userId: null,
        username: displayName,
        role: "guest",
        registrationStatus: "guest",
        registrationDate: null,
        isBlocked: nodes.some((node) => node.isIdentityBlocked),
        localBackupId: latestNode?.localBackupId ?? null,
        guestGroupKey: guestKey,
      }),
    };
  });

  const rows = [...registeredRows, ...guestRows];
  const searchQuery =
    typeof request.query.search === "string"
      ? request.query.search.trim().toLowerCase()
      : "";
  const registrationFilter =
    request.query.registrationStatus === "registered" ||
    request.query.registrationStatus === "guest"
      ? request.query.registrationStatus
      : "all";
  const accessState =
    request.query.accessState === "blocked" || request.query.accessState === "active"
      ? request.query.accessState
      : "all";
  const page = Math.max(
    1,
    Number(typeof request.query.page === "string" ? request.query.page : "1")
  );
  const limit = Math.min(
    100,
    Math.max(
      5,
      Number(typeof request.query.limit === "string" ? request.query.limit : "20")
    )
  );

  const sortedRows = rows.sort((a, b) => {
    const left = new Date(a.lastActiveAt ?? 0).getTime();
    const right = new Date(b.lastActiveAt ?? 0).getTime();
    return right - left;
  });

  const filteredRows = sortedRows.filter((row) => {
    if (registrationFilter !== "all" && row.registrationStatus !== registrationFilter) {
      return false;
    }
    if (accessState === "blocked" && !row.isBlocked) return false;
    if (accessState === "active" && row.isBlocked) return false;
    if (!searchQuery) return true;
    const searchable = [
      row.entityId,
      row.username,
      row.userId ?? "",
      row.identityId,
      row.lastSessionId ?? "",
      row.localBackupId ?? "",
      row.primaryIpAddress ?? "",
      row.registrationStatus,
      row.role,
      ...row.identityIds,
      ...row.deviceTypes,
    ]
      .join(" ")
      .toLowerCase();
    return searchable.includes(searchQuery);
  });

  const total = filteredRows.length;
  const start = (page - 1) * limit;
  const usersPage = filteredRows.slice(start, start + limit);
  const summary = filteredRows.reduce(
    (acc, row) => {
      acc.total += 1;
      if (row.registrationStatus === "registered") {
        acc.registered += 1;
      } else {
        acc.guests += 1;
        if (row.identityCount > 1) {
          acc.guestWithMultipleIdentities += 1;
        }
        acc.maxGuestIdentityCount = Math.max(acc.maxGuestIdentityCount, row.identityCount);
      }
      if (row.isBlocked) {
        acc.blocked += 1;
      }
      if (isWithinHours(row.lastActiveAt, 24)) {
        acc.activeInLast24Hours += 1;
        if (row.registrationStatus === "guest") {
          acc.activeGuestInLast24Hours += 1;
        }
      }
      return acc;
    },
    {
      total: 0,
      registered: 0,
      guests: 0,
      blocked: 0,
      activeInLast24Hours: 0,
      activeGuestInLast24Hours: 0,
      guestWithMultipleIdentities: 0,
      maxGuestIdentityCount: 0,
    }
  );

  return {
    context,
    payload: {
      users: usersPage,
      total,
      page,
      limit,
      hasNext: start + limit < total,
      summary,
      config: context.config,
    },
  };
}

export async function updateAdminUserState(request: Request, body: unknown) {
  const context = await resolveRequestContext(request);
  assertAdminUser(context.user, context.isUserBlocked);
  const adminUserId = context.user._id;
  assertCsrf(request);

  const parsed = adminUserActionSchema.safeParse(body);
  if (!parsed.success) {
    throw invalidPayload(parsed.error);
  }

  const payload = parsed.data;
  const db = await getMongoDb();
  const { users, blockedEntities } = getAuthCollections(db);

  if (payload.targetType === "user") {
    const targetOid = tryParseObjectId(payload.targetId);
    if (!targetOid) {
      throw new HttpError(400, "invalid_id", "Invalid user id.");
    }
    const user = await users.findOne({ _id: targetOid });
    if (!user) {
      throw new HttpError(404, "user_not_found", "User not found.");
    }
    if (payload.action === "block") {
      await users.updateOne(
        { _id: user._id },
        {
          $set: {
            isBlocked: true,
            blockedAt: new Date(),
            updatedAt: new Date(),
          },
        }
      );
      await forceLogoutUserSessions([user._id]);
    } else if (payload.action === "unblock") {
      await users.updateOne(
        { _id: user._id },
        {
          $set: {
            isBlocked: false,
            blockedAt: null,
            updatedAt: new Date(),
          },
        }
      );
    } else {
      await forceLogoutUserSessions([user._id]);
    }
  } else {
    const normalizedIdentityIds = Array.from(
      new Set(
        (payload.identityIds ?? [])
          .map((value) => value.trim())
          .filter((value) => value.length > 0)
      )
    );
    const targetIdentityIds =
      normalizedIdentityIds.length > 0
        ? normalizedIdentityIds
        : [payload.targetId];

    if (payload.action === "block") {
      await blockedEntities.bulkWrite(
        targetIdentityIds.map((identityId) => ({
          updateOne: {
            filter: {
              entityType: "identity",
              entityId: identityId,
            },
            update: {
              $set: {
                entityType: "identity",
                entityId: identityId,
                reason: payload.reason ?? "Blocked by admin",
                blockedAt: new Date(),
                blockedBy: adminUserId.toString(),
              },
            },
            upsert: true,
          },
        })),
        { ordered: false }
      );
      await forceLogoutIdentitySessions(targetIdentityIds);
    } else if (payload.action === "unblock") {
      await blockedEntities.deleteMany({
        entityType: "identity",
        entityId: { $in: targetIdentityIds },
      });
    } else {
      await forceLogoutIdentitySessions(targetIdentityIds);
    }
  }

  await recordActivities(
    context.session._id,
    context.identityId,
    adminUserId,
    [
      {
        actionType: "admin_user_action",
        actionDetails: payload,
      },
    ],
    {
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      referrer: readHeader(request, "referer"),
    }
  );

  return {
    context,
    payload: {
      success: true,
    },
  };
}

export async function getAdminAnalytics(request: Request) {
  const context = await resolveRequestContext(request);
  assertAdminUser(context.user, context.isUserBlocked);

  const payload = await resolveCachedPayload(
    adminAnalyticsPayloadCache,
    ADMIN_ANALYTICS_CACHE_TTL_MS,
    async () => {

      const db = await getMongoDb();
      const { users, sessions, activities, guestAttempts } = getAuthCollections(db);

      const today = startOfDay();
      const weekStart = startOfWeek();
      const monthStart = startOfMonth();
      const activeThreshold = new Date(Date.now() - 5 * 60 * 1000);

  const [
    totalRegisteredUsers,
    totalGuests,
    activeUsers,
    newUsersToday,
    newUsersWeek,
    newUsersMonth,
    totalSessions,
    avgSessionDurationAgg,
    featureUsage,
    peakUsageRaw,
    downloadStats,
    searchStats,
    geoDistribution,
    deviceStats,
    browserStats,
    retentionRaw,
    conversionRaw,
  ] = await Promise.all([
    users.countDocuments({}),
    guestAttempts.countDocuments({}),
    sessions.distinct("identityId", {
      isActive: true,
      lastSeenAt: { $gte: activeThreshold },
    }).then((items) => items.length),
    users.countDocuments({ createdAt: { $gte: today } }),
    users.countDocuments({ createdAt: { $gte: weekStart } }),
    users.countDocuments({ createdAt: { $gte: monthStart } }),
    sessions.countDocuments({}),
    sessions
      .aggregate<{ avgDurationMs: number }>([
        {
          $group: {
            _id: null,
            avgDurationMs: { $avg: "$durationMs" },
          },
        },
      ])
      .toArray(),
    activities
      .aggregate<{ _id: string; count: number }>([
        {
          $group: {
            _id: "$actionType",
            count: { $sum: 1 },
          },
        },
        { $sort: { count: -1 } },
        { $limit: 20 },
      ])
      .toArray(),
    activities
      .aggregate<{ _id: number; count: number }>([
        {
          $group: {
            _id: { $hour: "$timestamp" },
            count: { $sum: 1 },
          },
        },
        { $sort: { _id: 1 } },
      ])
      .toArray(),
    activities.countDocuments({
      actionType: { $in: ["download", "export", "file_download"] },
    }),
    activities
      .aggregate<{ _id: string; count: number }>([
        { $match: { actionType: "search" } },
        {
          $group: {
            _id: {
              $ifNull: [
                "$actionDetails.query",
                "$actionDetails.search",
              ],
            },
            count: { $sum: 1 },
          },
        },
        { $sort: { count: -1 } },
        { $limit: 10 },
      ])
      .toArray(),
    sessions
      .aggregate<{ _id: string; count: number }>([
        {
          $group: {
            _id: { $ifNull: ["$geo.country", "Unknown"] },
            count: { $sum: 1 },
          },
        },
        { $sort: { count: -1 } },
      ])
      .toArray(),
    sessions
      .aggregate<{ _id: string; count: number }>([
        {
          $group: {
            _id: { $ifNull: ["$device.type", "unknown"] },
            count: { $sum: 1 },
          },
        },
        { $sort: { count: -1 } },
      ])
      .toArray(),
    sessions
      .aggregate<{ _id: string; count: number }>([
        {
          $group: {
            _id: { $ifNull: ["$device.browser", "Unknown"] },
            count: { $sum: 1 },
          },
        },
        { $sort: { count: -1 } },
      ])
      .toArray(),
    sessions
      .aggregate<{ _id: string; sessionCount: number }>([
        {
          $group: {
            _id: "$identityId",
            sessionCount: { $sum: 1 },
          },
        },
      ])
      .toArray(),
    sessions
      .aggregate<{ _id: string; hasGuest: number; hasRegistered: number }>([
        {
          $group: {
            _id: "$identityId",
            hasGuest: {
              $max: {
                $cond: [{ $eq: ["$userId", null] }, 1, 0],
              },
            },
            hasRegistered: {
              $max: {
                $cond: [{ $ne: ["$userId", null] }, 1, 0],
              },
            },
          },
        },
      ])
      .toArray(),
  ]);

  const avgSessionDurationMs = avgSessionDurationAgg[0]?.avgDurationMs ?? 0;
  const retentionReturning = retentionRaw.filter((row) => row.sessionCount > 1).length;
  const retentionTotal = retentionRaw.length;
  const retentionRate = retentionTotal
    ? (retentionReturning / retentionTotal) * 100
    : 0;

  const guestTotalForConversion = conversionRaw.filter((row) => row.hasGuest === 1).length;
  const convertedUsers = conversionRaw.filter(
    (row) => row.hasGuest === 1 && row.hasRegistered === 1
  ).length;
  const conversionRate = guestTotalForConversion
    ? (convertedUsers / guestTotalForConversion) * 100
    : 0;

  const peakUsageByHour = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    count: peakUsageRaw.find((item) => item._id === hour)?.count ?? 0,
  }));

      return {
        overview: {
          totalUsers: totalRegisteredUsers + totalGuests,
          registeredUsers: totalRegisteredUsers,
          guests: totalGuests,
          activeUsers,
          newUsers: {
            today: newUsersToday,
            week: newUsersWeek,
            month: newUsersMonth,
          },
          totalSessions,
          averageSessionDurationMs: Math.round(avgSessionDurationMs),
          mostUsedFeatures: featureUsage.slice(0, 8).map((item) => ({
            actionType: item._id,
            count: item.count,
          })),
          peakUsageByHour,
        },
        engagement: {
          retentionRate,
          returningUsers: retentionReturning,
          trackedUsers: retentionTotal,
        },
        conversion: {
          conversionRate,
          convertedUsers,
          guestPopulation: guestTotalForConversion,
        },
        downloads: {
          totalDownloads: downloadStats,
        },
        searchAnalytics: searchStats.map((item) => ({
          query: item._id || "(empty)",
          count: item.count,
        })),
        geoDistribution: geoDistribution.map((item) => ({
          country: item._id,
          count: item.count,
        })),
        deviceStats: deviceStats.map((item) => ({
          type: item._id,
          count: item.count,
        })),
        browserStats: browserStats.map((item) => ({
          browser: item._id,
          count: item.count,
        })),
        featureUsage: featureUsage.map((item) => ({
          actionType: item._id,
          count: item.count,
        })),
        generatedAt: new Date().toISOString(),
      };
    }
  );

  return {
    context,
    payload,
  };
}

export async function getAdminSourceRecordStats(request: Request) {
  const context = await resolveRequestContext(request);
  assertAdminUser(context.user, context.isUserBlocked);

  const payload = await resolveCachedPayload(
    adminSourceRecordStatsPayloadCache,
    ADMIN_SOURCE_RECORD_STATS_CACHE_TTL_MS,
    async () => {
      const db = await getMongoDb();
      const metricsCache = db.collection<AdminMetricsCacheDoc>(ADMIN_METRICS_CACHE_COLLECTION);
      const persistedSnapshot = await metricsCache.findOne({
        _id: ADMIN_SOURCE_RECORD_STATS_CACHE_KEY,
      });
      const persistedPayload = persistedSnapshot?.payload ?? null;
      const persistedUpdatedAt = persistedSnapshot?.updatedAt ?? null;
      if (persistedPayload && persistedUpdatedAt instanceof Date) {
        const ageMs = Date.now() - persistedUpdatedAt.getTime();
        if (ageMs <= ADMIN_SOURCE_RECORD_STATS_PERSISTED_MAX_AGE_MS) {
          return persistedPayload;
        }
      }

      const generatedAt = new Date();
      try {
        const collections = await Promise.all(
          SOURCE_COLLECTION_STATS_SPECS.map((spec) =>
            collectSourceCollectionStats(db, spec, generatedAt)
          )
        );

      const sourceMap = new Map<
        string,
        {
          sourceId: string;
          sourceLabel: string;
          collections: SourceCollectionStatsRow[];
        }
      >();

  for (const collection of collections) {
    const existing = sourceMap.get(collection.sourceId);
    if (existing) {
      existing.collections.push(collection);
      continue;
    }
    sourceMap.set(collection.sourceId, {
      sourceId: collection.sourceId,
      sourceLabel: collection.sourceLabel,
      collections: [collection],
    });
  }

  const sources = Array.from(sourceMap.values())
    .map((source) => {
      const totalRecords = source.collections.reduce(
        (sum, collection) => sum + collection.totalRecords,
        0
      );
      const recordsInLast24Hours = source.collections.reduce(
        (sum, collection) => sum + collection.recordsInLast24Hours,
        0
      );
      const recordsInLast7Days = source.collections.reduce(
        (sum, collection) => sum + collection.recordsInLast7Days,
        0
      );
      const recordsWithPrice = source.collections.reduce(
        (sum, collection) => sum + collection.recordsWithPrice,
        0
      );
      const recordsWithImages = source.collections.reduce(
        (sum, collection) => sum + collection.recordsWithImages,
        0
      );
      const recordsWithPhone = source.collections.reduce(
        (sum, collection) => sum + collection.recordsWithPhone,
        0
      );
      const oldestRecordAt = pickOldestDate(
        source.collections.map((collection) => collection.oldestRecordAt)
      );
      const newestRecordAt = pickNewestDate(
        source.collections.map((collection) => collection.newestRecordAt)
      );
      const largestCollection = source.collections.reduce<SourceCollectionStatsRow | null>(
        (best, collection) => {
          if (!best || collection.totalRecords > best.totalRecords) {
            return collection;
          }
          return best;
        },
        null
      );
      const freshestCollection = source.collections.reduce<SourceCollectionStatsRow | null>(
        (best, collection) => {
          if (!collection.newestRecordAt) return best;
          if (!best || !best.newestRecordAt) return collection;
          return collection.newestRecordAt.getTime() > best.newestRecordAt.getTime()
            ? collection
            : best;
        },
        null
      );

      return {
        sourceId: source.sourceId,
        sourceLabel: source.sourceLabel,
        collectionCount: source.collections.length,
        totalRecords,
        oldestRecordAt: toIso(oldestRecordAt),
        newestRecordAt: toIso(newestRecordAt),
        recordsInLast24Hours,
        recordsInLast7Days,
        recordsWithPrice,
        recordsWithImages,
        recordsWithPhone,
        priceCoverage: toCoveragePercentage(recordsWithPrice, totalRecords),
        imageCoverage: toCoveragePercentage(recordsWithImages, totalRecords),
        phoneCoverage: toCoveragePercentage(recordsWithPhone, totalRecords),
        largestCollection: largestCollection
          ? {
              collectionId: largestCollection.collectionName,
              collectionName: largestCollection.collectionLabel,
              totalRecords: largestCollection.totalRecords,
            }
          : null,
        freshestCollection:
          freshestCollection && freshestCollection.newestRecordAt
            ? {
                collectionId: freshestCollection.collectionName,
                collectionName: freshestCollection.collectionLabel,
                newestRecordAt: freshestCollection.newestRecordAt.toISOString(),
              }
            : null,
        collections: source.collections
          .slice()
          .sort((left, right) => right.totalRecords - left.totalRecords)
          .map((collection) => ({
            collectionId: collection.collectionName,
            collectionName: collection.collectionLabel,
            totalRecords: collection.totalRecords,
            oldestRecordAt: toIso(collection.oldestRecordAt),
            newestRecordAt: toIso(collection.newestRecordAt),
            recordsInLast24Hours: collection.recordsInLast24Hours,
            recordsInLast7Days: collection.recordsInLast7Days,
            recordsWithPrice: collection.recordsWithPrice,
            recordsWithImages: collection.recordsWithImages,
            recordsWithPhone: collection.recordsWithPhone,
            priceCoverage: toCoveragePercentage(
              collection.recordsWithPrice,
              collection.totalRecords
            ),
            imageCoverage: toCoveragePercentage(
              collection.recordsWithImages,
              collection.totalRecords
            ),
            phoneCoverage: toCoveragePercentage(
              collection.recordsWithPhone,
              collection.totalRecords
            ),
          })),
      };
    })
    .sort((left, right) => right.totalRecords - left.totalRecords);

  const harajCollections = collections.filter((collection) => collection.sourceId === "haraj");
  const yallaCollections = collections.filter((collection) => collection.sourceId === "yallamotor");
  const syarahCollections = collections.filter((collection) => collection.sourceId === "syarah");

  const otherPageHarajSummary = summarizeRecordStats(harajCollections);
  const carsPageYallaSummary = summarizeRecordStats(yallaCollections);
  const carsPageSyarahSummary = summarizeRecordStats(syarahCollections);

  const filteredCarsHarajCollections = await Promise.all(
    SOURCE_COLLECTION_STATS_SPECS.filter((spec) => spec.sourceId === "haraj").map((spec) =>
      collectSourceCollectionStats(db, spec, generatedAt, buildCarsPageHarajFilter())
    )
  );
  const carsPageHarajSummary = summarizeRecordStats(filteredCarsHarajCollections);

  const carsPageSummary = summarizeRecordStats([
    carsPageHarajSummary,
    carsPageYallaSummary,
    carsPageSyarahSummary,
  ]);

  const pages = [
    {
      pageId: "cars",
      pageLabel: "Cars",
      totalRecords: carsPageSummary.totalRecords,
      oldestRecordAt: toIso(carsPageSummary.oldestRecordAt),
      newestRecordAt: toIso(carsPageSummary.newestRecordAt),
      recordsInLast24Hours: carsPageSummary.recordsInLast24Hours,
      recordsInLast7Days: carsPageSummary.recordsInLast7Days,
      sources: [
        {
          sourceId: "haraj",
          sourceLabel: "Haraj (Cars Filters)",
          totalRecords: carsPageHarajSummary.totalRecords,
          recordsInLast24Hours: carsPageHarajSummary.recordsInLast24Hours,
          recordsInLast7Days: carsPageHarajSummary.recordsInLast7Days,
        },
        {
          sourceId: "yallamotor",
          sourceLabel: "YallaMotor",
          totalRecords: carsPageYallaSummary.totalRecords,
          recordsInLast24Hours: carsPageYallaSummary.recordsInLast24Hours,
          recordsInLast7Days: carsPageYallaSummary.recordsInLast7Days,
        },
        {
          sourceId: "syarah",
          sourceLabel: "Syarah",
          totalRecords: carsPageSyarahSummary.totalRecords,
          recordsInLast24Hours: carsPageSyarahSummary.recordsInLast24Hours,
          recordsInLast7Days: carsPageSyarahSummary.recordsInLast7Days,
        },
      ].sort((left, right) => right.totalRecords - left.totalRecords),
    },
    {
      pageId: "other",
      pageLabel: "Other",
      totalRecords: otherPageHarajSummary.totalRecords,
      oldestRecordAt: toIso(otherPageHarajSummary.oldestRecordAt),
      newestRecordAt: toIso(otherPageHarajSummary.newestRecordAt),
      recordsInLast24Hours: otherPageHarajSummary.recordsInLast24Hours,
      recordsInLast7Days: otherPageHarajSummary.recordsInLast7Days,
      sources: [
        {
          sourceId: "haraj",
          sourceLabel: "Haraj",
          totalRecords: otherPageHarajSummary.totalRecords,
          recordsInLast24Hours: otherPageHarajSummary.recordsInLast24Hours,
          recordsInLast7Days: otherPageHarajSummary.recordsInLast7Days,
        },
      ],
    },
  ];

  const totalRecords = collections.reduce((sum, collection) => sum + collection.totalRecords, 0);
  const recordsInLast24Hours = collections.reduce(
    (sum, collection) => sum + collection.recordsInLast24Hours,
    0
  );
  const recordsInLast7Days = collections.reduce(
    (sum, collection) => sum + collection.recordsInLast7Days,
    0
  );
  const recordsWithPrice = collections.reduce(
    (sum, collection) => sum + collection.recordsWithPrice,
    0
  );
  const recordsWithImages = collections.reduce(
    (sum, collection) => sum + collection.recordsWithImages,
    0
  );
  const recordsWithPhone = collections.reduce(
    (sum, collection) => sum + collection.recordsWithPhone,
    0
  );
  const oldestRecordAt = pickOldestDate(
    collections.map((collection) => collection.oldestRecordAt)
  );
  const newestRecordAt = pickNewestDate(
    collections.map((collection) => collection.newestRecordAt)
  );

        const computedPayload = {
        overview: {
          totalSources: sources.length,
          totalCollections: collections.length,
          totalRecords,
          oldestRecordAt: toIso(oldestRecordAt),
          newestRecordAt: toIso(newestRecordAt),
          recordsInLast24Hours,
          recordsInLast7Days,
          recordsWithPrice,
          recordsWithImages,
          recordsWithPhone,
          priceCoverage: toCoveragePercentage(recordsWithPrice, totalRecords),
          imageCoverage: toCoveragePercentage(recordsWithImages, totalRecords),
          phoneCoverage: toCoveragePercentage(recordsWithPhone, totalRecords),
        },
        sources,
        pages,
        generatedAt: generatedAt.toISOString(),
      };

        await metricsCache.updateOne(
          { _id: ADMIN_SOURCE_RECORD_STATS_CACHE_KEY },
          {
            $set: {
              payload: computedPayload,
              generatedAt,
              updatedAt: new Date(),
            },
          },
          { upsert: true }
        );

        return computedPayload;
      } catch (error: unknown) {
        if (persistedPayload) {
          return persistedPayload;
        }
        throw error;
      }
    }
  );

  return {
    context,
    payload,
  };
}

export async function listAdminActivities(request: Request) {
  const context = await resolveRequestContext(request);
  assertAdminUser(context.user, context.isUserBlocked);

  const actionType = typeof request.query.actionType === "string" ? request.query.actionType : null;
  const userIdentifier =
    typeof request.query.userIdentifier === "string" ? request.query.userIdentifier : null;
  const userQuery =
    typeof request.query.userQuery === "string" ? request.query.userQuery.trim() : undefined;
  const dateFrom = coerceDate(
    typeof request.query.dateFrom === "string" ? request.query.dateFrom : undefined
  );
  const dateTo = coerceDate(
    typeof request.query.dateTo === "string" ? request.query.dateTo : undefined
  );
  const format = typeof request.query.format === "string" ? request.query.format : "json";
  const page = Math.max(
    1,
    Number(typeof request.query.page === "string" ? request.query.page : "1")
  );
  const limit = Math.min(
    200,
    Math.max(
      1,
      Number(typeof request.query.limit === "string" ? request.query.limit : "50")
    )
  );

  const filter: Filter<ActivityDoc> = {};
  if (actionType) filter.actionType = actionType;
  if (userIdentifier) {
    filter.userIdentifier = userIdentifier;
  } else if (userQuery) {
    const normalizedQuery = escapeRegex(userQuery);
    filter.$or = [
      { userIdentifier: { $regex: normalizedQuery, $options: "i" } },
      { userId: { $regex: normalizedQuery, $options: "i" } },
      { sessionId: { $regex: normalizedQuery, $options: "i" } },
      { ipAddress: { $regex: normalizedQuery, $options: "i" } },
    ];
  }
  if (dateFrom || dateTo) {
    filter.timestamp = {};
    if (dateFrom) filter.timestamp.$gte = dateFrom;
    if (dateTo) {
      const end = new Date(dateTo);
      end.setHours(23, 59, 59, 999);
      filter.timestamp.$lte = end;
    }
  }

  const db = await getMongoDb();
  const { activities } = getAuthCollections(db);

  const [items, total] = await Promise.all([
    activities
      .find(filter)
      .sort({ timestamp: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .toArray(),
    activities.countDocuments(filter),
  ]);

  const normalized = items.map((item) => ({
    activityId: item.activityId,
    userIdentifier: item.userIdentifier,
    userId: item.userId ?? null,
    sessionId: item.sessionId,
    actionType: item.actionType,
    actionDetails: item.actionDetails ?? {},
    timestamp: item.timestamp.toISOString(),
    pageUrl: item.pageUrl ?? null,
    route: item.route ?? null,
    referrer: item.referrer ?? null,
    ipAddress: item.ipAddress ?? null,
  }));

  if (format === "csv" || format === "excel") {
    const rows = [
      [
        "activityId",
        "timestamp",
        "userIdentifier",
        "userId",
        "sessionId",
        "actionType",
        "pageUrl",
        "route",
        "ipAddress",
        "details",
      ],
      ...normalized.map((item) => [
        item.activityId,
        item.timestamp,
        item.userIdentifier,
        item.userId ?? "",
        item.sessionId,
        item.actionType,
        item.pageUrl ?? "",
        item.route ?? "",
        item.ipAddress ?? "",
        JSON.stringify(item.actionDetails ?? {}),
      ]),
    ];
    return {
      context,
      payload: toCsv(rows),
      export: format,
    };
  }

  if (format === "pdf") {
    const text = normalized
      .slice(0, 200)
      .map(
        (item) =>
          `${item.timestamp} | ${item.actionType} | ${item.userIdentifier} | ${item.pageUrl ?? "-"}`
      )
      .join("\n");
    return {
      context,
      payload: text,
      export: "pdf",
    };
  }

  return {
    context,
    payload: {
      items: normalized,
      total,
      page,
      limit,
    },
  };
}

export async function submitTrackingActions(request: Request, body: unknown) {
  const context = await resolveRequestContext(request);
  if (context.isIdentityBlocked) {
    throw new HttpError(403, "identity_blocked", "Access blocked by administrator.");
  }

  const actions = Array.isArray((body as { actions?: unknown[] })?.actions)
    ? ((body as { actions: unknown[] }).actions ?? [])
    : [body];
  const parsedActions = actions
    .map((entry) => actionSchema.safeParse(entry))
    .filter((entry): entry is z.SafeParseSuccess<z.infer<typeof actionSchema>> => entry.success)
    .map((entry) => entry.data);

  if (!parsedActions.length) {
    return {
      context,
      payload: {
        inserted: 0,
      },
    };
  }

  const inserted = await recordActivities(
    context.session._id,
    context.identityId,
    context.user?._id ?? null,
    parsedActions,
    {
      ipAddress: context.ipAddress,
      userAgent: context.userAgent,
      referrer: readHeader(request, "referer"),
    }
  );

  const containsSearch = parsedActions.some((action) => action.actionType === "search");
  if (containsSearch && !context.user) {
    const db = await getMongoDb();
    const { guestAttempts } = getAuthCollections(db);
    await guestAttempts.updateOne(
      { identityId: context.identityId },
      {
        $setOnInsert: {
          identityId: context.identityId,
          firstVisit: new Date(),
        },
        $set: {
          fingerprintId: context.fingerprintId,
          lastVisit: new Date(),
        },
        $inc: {
          attemptCount: 1,
        },
      },
      { upsert: true }
    );
  }

  const guestAccess = await resolveGuestAccessStatus(context.identityId, context.config);

  return {
    context,
    payload: {
      inserted: inserted.inserted,
      guestAccess,
    },
  };
}

/* ───────── سلة محذوفات نظام تقييم الآلات والمعدات: إعدادات الشركة ───────── */

/**
 * مصفوفات إعدادات التقرير التي يُعد اختفاء عنصر منها عند الحفظ «حذفاً» ينتقل
 * إلى سلة المحذوفات ويُستعاد إلى موضعه (النموذج ← القسم ← الحقل…).
 */
const COMPANY_REPORT_DEFAULTS_TRASH_SPECS: MvEmbeddedSpec[] = [
  {
    field: "reportDefaults.reportDataModels", kind: "reportDataModel", labelKeys: ["name"],
    children: [{
      field: "sections", kind: "reportDataModelSection", labelKeys: ["title"],
      children: [{ field: "fields", kind: "reportDataModelField", labelKeys: ["label"] }],
    }],
  },
  {
    field: "reportDefaults.reportSectionModels", kind: "reportSectionModel", labelKeys: ["name"],
    children: [{
      field: "sections", kind: "reportSectionModelSection", labelKeys: ["title"],
      children: [{ field: "items", kind: "reportSectionModelItem", labelKeys: ["title"] }],
    }],
  },
  { field: "reportDefaults.wordTemplates", kind: "wordTemplate", labelKeys: ["name", "fileName"] },
  { field: "reportDefaults.pptxTemplates", kind: "pptxTemplate", labelKeys: ["name", "fileName"] },
  {
    field: "reportDefaults.letterhead.customTemplates", kind: "systemTemplate", labelKeys: ["name"],
    children: [
      { field: "canvasElements", kind: "systemTemplateElement", labelKeys: ["name"] },
      { field: "summaryTable.fields", kind: "systemTemplateSummaryField", labelKeys: ["label"] },
    ],
  },
];

/** عند الحذف النهائي لقالب Word/PowerPoint يُتلف ملفه ما لم يعد قالب حي يشير إليه. */
function registerCompanyTemplateTrashKind(trashKind: string, kind: CompanyReportTemplateStorageKind) {
  registerMvTrashKind(trashKind, {
    purge: async (db, entry, payload) => {
      if (!entry.companyId) return;
      const listKey = kind === "word" ? "wordTemplates" : "pptxTemplates";
      const item = payload.find((row) => row.role === "item")?.doc;
      const company = await getAuthCollections(db).companies
        .findOne({ _id: entry.companyId }, { projection: { reportDefaults: 1 } });
      const live = companyReportTemplateReferences(company?.reportDefaults, kind);
      for (const reference of companyReportTemplateReferences({ [listKey]: [item] }, kind)) {
        if (reference.gridFsFileId && !live.some((row) => row.gridFsFileId === reference.gridFsFileId)) {
          await deleteOwnedCompanyReportTemplateBlob(kind, entry.companyId.toString(), reference.gridFsFileId)
            .catch(() => undefined);
        }
        if (!reference.fileUrl || live.some((row) => row.fileUrl === reference.fileUrl)) continue;
        const local = ownCompanyReportTemplateLocalPath(
          entry.companyId.toString(),
          reference.fileUrl,
          COMPANY_REPORT_TEMPLATE_STORAGE[kind].extension,
        );
        if (local) await rm(local.filePath, { force: true }).catch(() => undefined);
      }
    },
  });
}
registerCompanyTemplateTrashKind("wordTemplate", "word");
registerCompanyTemplateTrashKind("pptxTemplate", "pptx");

/* مستخدم فُصل عن نظام الآلات والمعدات فقط (بقي في أنظمة أخرى) يعود إليه بإضافة النظام لعضويته. */
registerMvTrashKind("companyUser", {
  beforeRestore: async (db, entry) => {
    if (entry.data.mode !== "unlinkProduct") return;
    const exists = await db.collection(String(entry.data.collection))
      .countDocuments({ _id: entry.data.membershipId as ObjectId }, { limit: 1 });
    if (!exists) throw new HttpError(400, "not_found", "عضوية هذا المستخدم في الشركة لم تعد موجودة.");
  },
  restore: async (db, entry) => {
    if (entry.data.mode !== "unlinkProduct") return;
    await db.collection(String(entry.data.collection)).updateOne(
      { _id: entry.data.membershipId as ObjectId },
      { $addToSet: { productIds: String(entry.data.productId) }, $set: { updatedAt: new Date() } },
    );
  },
});

/* قيمة مفردة أُفرغت بزر حذف (شعار، توقيع): تُحفظ في السلة وتعود إن كان موضعها ما زال فارغاً. */
async function trashClearedValue(
  db: Db,
  context: Parameters<typeof mvTrashActorFromContext>[0],
  input: {
    kind: string;
    label: string;
    collection: string;
    docId: ObjectId;
    field: string;
    /** القيمة داخل عنصر مصفوفة: اسم المصفوفة ومعرّف العنصر. */
    arrayField?: string;
    itemId?: string;
    previous: unknown;
  },
) {
  await createMvTrashEntry(db, mvTrashActorFromContext(context), {
    kind: input.kind,
    label: input.label,
    data: {
      collection: input.collection,
      docId: input.docId,
      field: input.field,
      arrayField: input.arrayField ?? null,
      itemId: input.itemId ?? null,
    },
    payload: [{ role: "value", doc: input.previous }],
  });
}

for (const kind of ["companyLogo", "userSignature", "signatorySignature"]) {
  registerMvTrashKind(kind, {
    restore: async (db, entry, payload) => {
      const previous = payload.find((row) => row.role === "value")?.doc;
      const collection = db.collection(String(entry.data.collection));
      const field = String(entry.data.field);
      const docId = entry.data.docId as ObjectId;
      const doc = await collection.findOne({ _id: docId });
      if (!doc) throw new HttpError(400, "parent_missing", "الموضع الأصلي لهذا العنصر لم يعد موجوداً.");
      const occupied = new HttpError(400, "occupied", "يوجد عنصر حالي في الموضع نفسه. احذفه أولاً ثم أعد المحاولة.");
      if (entry.data.arrayField) {
        const arrayField = String(entry.data.arrayField);
        const list = Array.isArray(doc[arrayField]) ? [...(doc[arrayField] as Array<Record<string, unknown>>)] : [];
        const index = list.findIndex((row) => row?.id === entry.data.itemId);
        if (index < 0) throw new HttpError(400, "parent_missing", "العنصر الأب لهذا العنصر محذوف. استعد الأب أولاً ثم أعد المحاولة.");
        if (list[index]![field]) throw occupied;
        list[index] = { ...list[index]!, [field]: previous };
        await collection.updateOne({ _id: docId }, { $set: { [arrayField]: list, updatedAt: new Date() } });
        return;
      }
      if (doc[field]) throw occupied;
      await collection.updateOne({ _id: docId }, { $set: { [field]: previous, updatedAt: new Date() } });
    },
  });
}

/**
 * الاسترجاع من سلة المحذوفات يغيّر ما يُطبع في التقرير دون المرور بحفظ الإعدادات، فيُسجَّل في
 * ‎reportSettingsUpdatedAt‎: قوالب Word/PowerPoint وباقي إعدادات التقرير، والمفوّض بالتوقيع (معدّ التقرير)
 * وتوقيعه، وشعار الشركة، وتوقيع العضو، والعضو العائد إلى جدول معدّي التقرير.
 */
async function markReportSettingsChangedByRestore(entry: MvTrashEntry) {
  const db = await getMongoDb();
  const { companies, users } = getAuthCollections(db);
  const now = new Date();
  const embedded = entry.embedded;
  if (embedded) {
    const field = embedded.path[0]?.field ?? "";
    const companyId = mvTrashObjectId(embedded.docId);
    if (
      embedded.collection === companies.collectionName &&
      companyId &&
      (field.startsWith("reportDefaults.") || field === "reportOnlySignatories")
    ) {
      await markCompanyReportSettingsChanged(db, [companyId], now);
    }
    return;
  }
  const docId = mvTrashObjectId(entry.data.docId);
  if ((entry.kind === "companyLogo" || entry.kind === "signatorySignature") && docId &&
    entry.data.collection === companies.collectionName) {
    await markCompanyReportSettingsChanged(db, [docId], now);
  } else if (entry.kind === "userSignature" && docId && entry.data.collection === users.collectionName) {
    await markMemberReportIdentityChanged(db, docId, now);
  } else if (entry.kind === "companyUser" && entry.companyId) {
    // سجلات حذف العضو تُنشأ من نظام الآلات والمعدات فقط: يعود إلى جدول معدّي التقرير
    await markCompanyReportSettingsChanged(db, [entry.companyId], now);
  }
}
onMvTrashRestored(markReportSettingsChangedByRestore);
