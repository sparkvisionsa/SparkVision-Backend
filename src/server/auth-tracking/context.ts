import type { Request, Response } from "express";
import { timed } from "@/common/request-timing";
import { getMongoDb } from "@/server/mongodb";
import { authTrackingConfig } from "./config";
import {
  ensureAuthTrackingInitialized,
  getAuthCollections,
} from "./collections";
import {
  randomCsrfToken,
  randomId,
  sha256,
  signToken,
  verifyToken,
} from "./crypto";
import {
  clearRuntimeCacheByPrefix,
  getOrSetRuntimeCacheStaleWhileRevalidate,
} from "../lib/runtime-cache";
import { readCachedSession, writeCachedSession } from "./session-store";
import type { ObjectId } from "mongodb";
import type {
  AdminConfigDoc,
  CompanyMongoDoc,
  GuestAttemptDoc,
  SessionDeviceInfo,
  SessionDoc,
  SessionGeoInfo,
  SessionPayloadInput,
  UserCompanyMembershipMongoDoc,
  UserMongoDoc,
  UserProfileMongoDoc,
} from "./types";

type CookieState = {
  identityToken?: string;
  sessionToken?: string;
  csrfToken?: string;
  sessionMaxAgeSeconds?: number;
};

/**
 * حقول الشركة الثقيلة لا تُقرأ مع كل طلب: ‎reportDefaults‎ وحده قد يبلغ ميجابايتين (قوالب وصور)، وكانت
 * قراءته مرتين في كل طلب أغلب زمن الطلبات. من يحتاجها يقرأ وثيقة الشركة بنفسه (كما تفعل كل المواضع الحالية).
 */
const REQUEST_COMPANY_PROJECTION = {
  reportDefaults: 0,
  logoDataUrl: 0,
  reportOnlySignatories: 0,
  reportSignatoryRows: 0,
} as const;

/** الشركة كما في سياق الطلب: كل الحقول عدا الثقيلة (‎REQUEST_COMPANY_PROJECTION‎). */
export type RequestCompanyDoc = Omit<
  CompanyMongoDoc,
  "reportDefaults" | "logoDataUrl" | "reportOnlySignatories" | "reportSignatoryRows"
>;

export interface RequestContext {
  now: Date;
  config: AdminConfigDoc;
  identityId: string;
  sessionId: string;
  session: SessionDoc;
  user: UserMongoDoc | null;
  /** الشركة النشطة في الجلسة (من `session.activeCompanyId` + عضوية صالحة)، بلا الحقول الثقيلة. */
  company: RequestCompanyDoc | null;
  /** عضوية الشركة النشطة؛ null للسوبر أدمن أو بدون شركة. */
  companyMembership: UserCompanyMembershipMongoDoc | null;
  /** كل عضويات المستخدم في الشركات. */
  companyMemberships: UserCompanyMembershipMongoDoc[];
  profile: UserProfileMongoDoc | null;
  guestAttempts: GuestAttemptDoc | null;
  isIdentityBlocked: boolean;
  isUserBlocked: boolean;
  ipAddress: string;
  userAgent: string;
  geo: SessionGeoInfo;
  device: SessionDeviceInfo;
  fingerprintId: string;
  localBackupId?: string;
  cookieState: CookieState;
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

/**
 * Client IP for tracking, guest limits and rate limits.
 *
 * The old version took the FIRST `X-Forwarded-For` entry, which is whatever the
 * client chose to send. `request.ip` is computed by Express from
 * `X-Forwarded-For` honouring the `trust proxy` setting (see `TRUST_PROXY_HOPS`
 * in main.ts), so only addresses appended by our own proxies are believed.
 * `cf-connecting-ip` is only read when the deployment says Cloudflare is in front.
 */
export function getRequestIp(request: Request) {
  if (process.env.TRUST_CLOUDFLARE_IP_HEADER === "true") {
    const cloudflareIp = readHeader(request, "cf-connecting-ip");
    if (cloudflareIp) return cloudflareIp.trim();
  }
  const ip = request.ip || request.socket?.remoteAddress || "";
  return ip.replace(/^::ffff:/, "") || "0.0.0.0";
}

function normalizeIpClass(ipAddress: string) {
  const parts = ipAddress.split(".");
  if (parts.length < 3) return ipAddress;
  return `${parts[0]}.${parts[1]}.${parts[2]}.x`;
}

function detectDeviceType(userAgent: string): SessionDeviceInfo["type"] {
  const ua = userAgent.toLowerCase();
  if (ua.includes("bot") || ua.includes("spider") || ua.includes("crawl")) {
    return "bot";
  }
  if (ua.includes("ipad") || ua.includes("tablet")) return "tablet";
  if (ua.includes("mobile") || ua.includes("android")) return "mobile";
  if (!ua) return "unknown";
  return "desktop";
}

function detectOs(userAgent: string) {
  const ua = userAgent.toLowerCase();
  if (ua.includes("windows")) return "Windows";
  if (ua.includes("mac os")) return "macOS";
  if (ua.includes("android")) return "Android";
  if (ua.includes("iphone") || ua.includes("ios")) return "iOS";
  if (ua.includes("linux")) return "Linux";
  return "Unknown";
}

function detectBrowser(userAgent: string) {
  const ua = userAgent.toLowerCase();
  if (ua.includes("edg/")) return "Edge";
  if (ua.includes("chrome/")) return "Chrome";
  if (ua.includes("firefox/")) return "Firefox";
  if (ua.includes("safari/") && !ua.includes("chrome/")) return "Safari";
  if (ua.includes("trident") || ua.includes("msie")) return "IE";
  return "Unknown";
}

const SESSION_PERSIST_INTERVAL_MS = 20_000;
const SESSION_TIMEOUT_MINUTES = 24 * 60;
const SYSTEM_CONFIG_CACHE_PREFIX = "auth:system-config";
const SYSTEM_CONFIG_CACHE_KEY = `${SYSTEM_CONFIG_CACHE_PREFIX}:system`;
const SYSTEM_CONFIG_CACHE_TTL_MS = 15_000;
const SYSTEM_CONFIG_CACHE_STALE_TTL_MS = 60_000;

export function getEffectiveSessionTimeoutMinutes(timeoutMinutes?: number) {
  void timeoutMinutes;
  return SESSION_TIMEOUT_MINUTES;
}

function sessionCookieMaxAgeSeconds(rememberMe = false, timeoutMinutes?: number) {
  void rememberMe;
  return getEffectiveSessionTimeoutMinutes(timeoutMinutes) * 60;
}

function toCookieMaxAgeMs(seconds?: number) {
  if (seconds === undefined) return undefined;
  return Math.max(0, seconds) * 1000;
}

function baseCookieOptions(maxAgeSeconds?: number) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: authTrackingConfig.secureCookies,
    path: "/",
    maxAge: toCookieMaxAgeMs(maxAgeSeconds),
  };
}

export function applyContextCookies(
  response: Response,
  context: RequestContext,
  options?: { rememberMe?: boolean; clearSession?: boolean }
) {
  const identityMaxAge = authTrackingConfig.authCookieDays * 24 * 60 * 60;
  const sessionMaxAge = sessionCookieMaxAgeSeconds(
    Boolean(options?.rememberMe),
    context.config.sessionTimeoutMinutes
  );

  if (context.cookieState.identityToken) {
    response.cookie(
      authTrackingConfig.identityCookieName,
      context.cookieState.identityToken,
      baseCookieOptions(identityMaxAge)
    );
  }

  if (options?.clearSession) {
    response.cookie(authTrackingConfig.sessionCookieName, "", {
      ...baseCookieOptions(0),
      maxAge: 0,
      expires: new Date(0),
    });
  } else if (context.cookieState.sessionToken) {
    response.cookie(
      authTrackingConfig.sessionCookieName,
      context.cookieState.sessionToken,
      baseCookieOptions(sessionMaxAge)
    );
  }

  if (context.cookieState.csrfToken) {
    response.cookie(authTrackingConfig.csrfCookieName, context.cookieState.csrfToken, {
      httpOnly: false,
      sameSite: "lax" as const,
      secure: authTrackingConfig.secureCookies,
      path: "/",
      maxAge: toCookieMaxAgeMs(identityMaxAge),
    });
  }
}

async function getSystemConfig(): Promise<AdminConfigDoc> {
  return getOrSetRuntimeCacheStaleWhileRevalidate(
    SYSTEM_CONFIG_CACHE_KEY,
    SYSTEM_CONFIG_CACHE_TTL_MS,
    SYSTEM_CONFIG_CACHE_STALE_TTL_MS,
    async () => {
      const db = await getMongoDb();
      const { adminConfig } = getAuthCollections(db);
      const existing = await adminConfig.findOne({ _id: "system" });
      if (existing) return existing;

      const created: AdminConfigDoc = {
        _id: "system",
        guestAttemptLimit: authTrackingConfig.guestAttemptLimitDefault,
        registrationRequired: authTrackingConfig.registrationRequiredDefault,
        sessionTimeoutMinutes: authTrackingConfig.sessionTimeoutMinutes,
        dataRetentionDays: authTrackingConfig.dataRetentionDaysDefault,
        enableTracking: authTrackingConfig.trackingEnabledDefault,
        updatedAt: new Date(),
        updatedBy: "system",
      };
      await adminConfig.updateOne(
        { _id: "system" },
        { $setOnInsert: created },
        { upsert: true }
      );
      return created;
    }
  );
}

export function invalidateSystemConfigCache() {
  clearRuntimeCacheByPrefix(SYSTEM_CONFIG_CACHE_PREFIX);
}

type IdentityTokenPayload = {
  id: string;
  iat: number;
};

type SessionTokenPayload = {
  sid: string;
  id: string;
  iat: number;
};

function createFingerprintId(
  identityId: string,
  ipAddress: string,
  userAgent: string,
  payload?: SessionPayloadInput
) {
  const fingerprint = payload?.fingerprint;
  const raw = [
    identityId,
    normalizeIpClass(ipAddress),
    userAgent,
    fingerprint?.canvas ?? "",
    fingerprint?.webgl ?? "",
    fingerprint?.audio ?? "",
    fingerprint?.timezone ?? "",
    fingerprint?.platform ?? "",
    fingerprint?.language ?? "",
    fingerprint?.screenResolution ?? "",
    fingerprint?.deviceMemory ?? "",
    fingerprint?.hardwareConcurrency ?? "",
    payload?.localBackupId ?? "",
  ].join("|");
  return sha256(raw);
}

function createSessionDoc(
  input: {
    sessionId: string;
    identityId: string;
    fingerprintId: string;
    userAgent: string;
    geo: SessionGeoInfo;
    device: SessionDeviceInfo;
    localBackupId?: string;
    referrer?: string;
    now: Date;
  }
): SessionDoc {
  return {
    _id: input.sessionId,
    identityId: input.identityId,
    fingerprintId: input.fingerprintId,
    localBackupId: input.localBackupId ?? null,
    userAgent: input.userAgent,
    device: input.device,
    geo: input.geo,
    referrer: input.referrer ?? null,
    firstVisitAt: input.now,
    startTime: input.now,
    lastSeenAt: input.now,
    endTime: null,
    durationMs: 0,
    idleMs: 0,
    activeMs: 0,
    isActive: true,
    isRemembered: false,
    metadata: {},
  };
}

export async function resolveRequestContext(
  request: Request,
  payload?: SessionPayloadInput
): Promise<RequestContext> {
  await ensureAuthTrackingInitialized();
  const now = new Date();
  const db = await getMongoDb();
  const collections = getAuthCollections(db);
  const config = await timed("ctx.config", () => getSystemConfig());
  const userAgent = readHeader(request, "user-agent") ?? "";
  const ipAddress = getRequestIp(request);
  const geo: SessionGeoInfo = {
    ipAddress,
    country: readHeader(request, "x-vercel-ip-country") ?? undefined,
    city: readHeader(request, "x-vercel-ip-city") ?? undefined,
    region: readHeader(request, "x-vercel-ip-country-region") ?? undefined,
  };
  const device: SessionDeviceInfo = {
    type: detectDeviceType(userAgent),
    os: detectOs(userAgent),
    browser: detectBrowser(userAgent),
    screenResolution: payload?.fingerprint?.screenResolution,
    language: payload?.fingerprint?.language,
  };

  let identityToken = readCookie(request, authTrackingConfig.identityCookieName);
  let identityPayload = verifyToken<IdentityTokenPayload>(identityToken);
  if (!identityPayload?.id) {
    identityPayload = {
      id: randomId(),
      iat: Date.now(),
    };
    identityToken = signToken(identityPayload);
  }
  const identityId = identityPayload.id;

  const csrfCookie = readCookie(request, authTrackingConfig.csrfCookieName);
  // الرمز الموجود في الكوكي يبقى كما هو (جلسات قائمة وتطبيق ValueTech)؛ الجديد فقط بالصيغة الآمنة
  const csrfToken = csrfCookie || randomCsrfToken();

  let sessionToken = readCookie(request, authTrackingConfig.sessionCookieName);
  let sessionPayload = verifyToken<SessionTokenPayload>(sessionToken);
  if (!sessionPayload?.sid || sessionPayload.id !== identityId) {
    sessionPayload = {
      sid: randomId(),
      id: identityId,
      iat: Date.now(),
    };
    sessionToken = signToken(sessionPayload);
  }

  const fingerprintId = createFingerprintId(identityId, ipAddress, userAgent, payload);
  let session = await timed("ctx.session", async () =>
    (await readCachedSession(sessionPayload.sid)) ??
    (await collections.sessions.findOne({ _id: sessionPayload.sid })));

  const timeoutMs = getEffectiveSessionTimeoutMinutes(config.sessionTimeoutMinutes) * 60 * 1000;
  const isSessionExpired =
    session &&
    now.getTime() - new Date(session.lastSeenAt).getTime() > timeoutMs;

  if (!session || session.identityId !== identityId || isSessionExpired) {
    const replacementSession = createSessionDoc({
      sessionId: sessionPayload.sid,
      identityId,
      fingerprintId,
      userAgent,
      geo,
      device,
      localBackupId: payload?.localBackupId,
      referrer: payload?.referrer,
      now,
    });
    session = replacementSession;
    await collections.sessions.updateOne(
      { _id: replacementSession._id },
      { $set: replacementSession },
      { upsert: true }
    );
  } else {
    const previousSeenAt = new Date(session.lastSeenAt);
    const wasSessionActive = session.isActive;
    const fingerprintChanged = session.fingerprintId !== fingerprintId;
    const nextDuration = Math.max(
      session.durationMs ?? 0,
      now.getTime() - new Date(session.startTime).getTime()
    );
    session = {
      ...session,
      isActive: true,
      endTime: null,
      lastSeenAt: now,
      durationMs: nextDuration,
      fingerprintId,
      localBackupId: payload?.localBackupId ?? session.localBackupId ?? null,
      device: {
        ...session.device,
        ...device,
      },
      geo: {
        ...session.geo,
        ...geo,
      },
      userAgent: userAgent || session.userAgent,
    };
    const shouldPersistSession =
      Boolean(payload) ||
      !wasSessionActive ||
      fingerprintChanged ||
      now.getTime() - previousSeenAt.getTime() >= SESSION_PERSIST_INTERVAL_MS;

    if (shouldPersistSession) {
      const current = session;
      await timed("ctx.persist", () => collections.sessions.updateOne(
        { _id: current._id },
        {
          $set: {
            lastSeenAt: current.lastSeenAt,
            durationMs: current.durationMs,
            isActive: true,
            endTime: null,
            fingerprintId: current.fingerprintId,
            localBackupId: current.localBackupId ?? null,
            device: current.device,
            geo: current.geo,
            userAgent: current.userAgent,
            referrer: payload?.referrer ?? current.referrer ?? null,
          },
        }
      ));
    }
  }

  await writeCachedSession(session);

  const sessionUserId = session.userId;
  const loadCompany = (id: ObjectId): Promise<RequestCompanyDoc | null> =>
    timed("ctx.company", () => collections.companies.findOne({ _id: id }, { projection: REQUEST_COMPANY_PROJECTION }));
  // رحلة واحدة بدل ثلاث متتالية: العضويات تُقرأ بمعرّف مستخدم الجلسة (هو ‎user._id‎ نفسه)، والشركة النشطة
  // في الجلسة تُقرأ مسبقًا ولا تُستخدم إلا بعد التحقق من العضوية أدناه كما كانت.
  const speculativeCompanyId = sessionUserId ? session.activeCompanyId ?? null : null;
  const [user, profile, guestAttempts, blockedIdentity, sessionUserMemberships, speculativeCompany] = await timed(
    "ctx.user",
    () => Promise.all([
      sessionUserId ? collections.users.findOne({ _id: sessionUserId }) : Promise.resolve(null),
      sessionUserId
        ? collections.userProfiles.findOne({ userId: sessionUserId })
        : Promise.resolve(null),
      collections.guestAttempts.findOne({ identityId }),
      collections.blockedEntities.findOne({
        entityType: "identity",
        entityId: identityId,
      }),
      sessionUserId
        ? collections.userCompanyMemberships.find({ userId: sessionUserId }).toArray()
        : Promise.resolve([] as UserCompanyMembershipMongoDoc[]),
      speculativeCompanyId ? loadCompany(speculativeCompanyId) : Promise.resolve(null),
    ]),
  );
  const companyById = (id: ObjectId) =>
    speculativeCompanyId?.equals(id) ? Promise.resolve(speculativeCompany) : loadCompany(id);

  const companyMemberships: UserCompanyMembershipMongoDoc[] = user ? sessionUserMemberships : [];

  let company: RequestCompanyDoc | null = null;
  let companyMembership: UserCompanyMembershipMongoDoc | null = null;

  if (user?.role === "super_admin") {
    const ac = session.activeCompanyId;
    company = ac ? await companyById(ac) : null;
    companyMembership = null;
  } else if (user && companyMemberships.length > 0) {
    let activeCid: ObjectId | null = session.activeCompanyId ?? null;
    const valid =
      activeCid &&
      companyMemberships.some((m) => m.companyId.equals(activeCid!));
    if (!valid) {
      activeCid = companyMemberships[0]!.companyId;
    }
    companyMembership =
      companyMemberships.find((m) => m.companyId.equals(activeCid!)) ?? null;
    company = activeCid ? await companyById(activeCid) : null;

    if (
      activeCid &&
      (!session.activeCompanyId || !session.activeCompanyId.equals(activeCid))
    ) {
      await collections.sessions.updateOne(
        { _id: session._id },
        { $set: { activeCompanyId: activeCid } }
      );
      session = { ...session, activeCompanyId: activeCid };
      await writeCachedSession(session);
    }
  }

  const isUserBlocked = Boolean(user?.isBlocked);

  return {
    now,
    config,
    identityId,
    sessionId: session._id,
    session,
    user,
    company,
    companyMembership,
    companyMemberships,
    profile,
    guestAttempts,
    isIdentityBlocked: Boolean(blockedIdentity),
    isUserBlocked,
    ipAddress,
    userAgent,
    geo,
    device,
    fingerprintId,
    localBackupId: payload?.localBackupId,
    cookieState: {
      identityToken,
      sessionToken,
      csrfToken,
    },
  };
}

/**
 * سياق الطلب الذي حسبه ‎PermissionsGuard‎ لنفس الطلب. يعيده من يأتي بعده (المتحكم، الـ interceptor) بدل
 * حسابه من جديد. مفتاحه كائن الطلب نفسه، فلا يصل لطلب آخر ولا لمستخدم آخر.
 */
const guardContexts = new WeakMap<Request, RequestContext>();

export function rememberGuardRequestContext(request: Request, context: RequestContext): void {
  guardContexts.set(request, context);
}

/** سياق الـ guard إن حسبه لهذا الطلب، وإلا يُحسب الآن كما كان. */
export function requestContextOnce(request: Request): Promise<RequestContext> {
  const context = guardContexts.get(request);
  return context ? Promise.resolve(context) : resolveRequestContext(request);
}
