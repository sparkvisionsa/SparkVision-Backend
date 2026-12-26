/**
 * «يعمل حاليًا» على مشروع: تبويب مفتوح داخل المشروع الآن، وكتب فيه (إضافة أو تعديل
 * أو حذف أو حفظ) خلال آخر ‎10‎ دقائق. كل شيء في ذاكرة الخادم فقط، بلا ‎collection‎،
 * ويفترض نسخة خادم واحدة.
 *
 * - الدخول يُسجَّل لكل اتصال ‎socket‎ (تبويب واحد = اتصال واحد = مشروع واحد).
 * - الكتابة تُسجَّل من ‎RealtimeInterceptor‎ للتبويب الذي أرسل رأس ‎x-sv-client-id‎،
 *   ومفتاحها يضم ‎userId‎ صاحب الطلب: معرّف التبويب يظهر لأعضاء الشركة في
 *   ‎resource:changed‎، فلا يكفي وحده لنسب كتابة إلى شخص آخر.
 * - لا يحمل الحدث من بيانات المشروع إلا معرّفه.
 */

export const PRESENCE_WINDOW_MS = 10 * 60_000;
export const PRESENCE_SWEEP_MS = 60_000;

/** نفس شكل ‎CLIENT_ID‎ في ‎realtime.interceptor.ts‎. */
const PRESENCE_ID = /^[A-Za-z0-9_-]{8,64}$/;
const OBJECT_ID = /^[a-f\d]{24}$/i;

export type PresenceUser = { userId: string; name: string; browserId: string };
export type PresenceUpdate = { projectId: string; users: PresenceUser[] };

export type PresenceEnter = { projectId: string; tabId: string; browserId: string };

type PresenceTab = {
  userId: string;
  name: string;
  browserId: string;
  tabId: string;
  projectId: string;
  /** الشركة المالكة للمشروع: إليها وحدها يذهب الحدث. */
  companyId: string;
};

/** يقبل جسم ‎mv:presence:enter‎ أو يرفضه، بلا أي حقل زائد. */
export function parsePresenceEnter(payload: unknown): PresenceEnter | null {
  if (!payload || typeof payload !== "object") return null;
  const { projectId, tabId, browserId } = payload as Record<string, unknown>;
  if (typeof projectId !== "string" || !OBJECT_ID.test(projectId)) return null;
  if (typeof tabId !== "string" || !PRESENCE_ID.test(tabId)) return null;
  if (typeof browserId !== "string" || !PRESENCE_ID.test(browserId)) return null;
  return { projectId: projectId.toLowerCase(), tabId, browserId };
}

/** الدخول مسموح لمشروع تابع لشركة المستخدم النشطة، أو لأي مشروع إن كان ‎super admin‎. */
export function canEnterProjectPresence(
  actor: { companyId: string | null; superAdmin: boolean },
  ownerCompanyId: string | null,
): boolean {
  return Boolean(ownerCompanyId) && (actor.superAdmin || ownerCompanyId === actor.companyId);
}

function cleanText(value: unknown, max = 160): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

/** نفس ‎isSafeValuationReportName‎: لا أرقام، وفيه حروف (اسم دخول الحساب غالبًا رقم جوال). */
function personLike(value: unknown): string {
  const text = cleanText(value);
  if (!text || /[0-9٠-٩۰-۹]/.test(text)) return "";
  return /[A-Za-zÀ-ɏ؀-ۿ]/.test(text) ? text : "";
}

export type PresenceNameSource = {
  user?: {
    name?: unknown;
    username?: unknown;
    phone?: unknown;
    valuationReportDisplayName?: unknown;
  } | null;
  profile?: { phone?: unknown; additionalInfo?: Record<string, unknown> | null } | null;
};

/**
 * الاسم الظاهر في المؤشر:
 *  1. اسم المستخدم في بياناته (‎name‎ في حسابه، أو ‎displayName / fullName / name‎ في ملفه)؛
 *  2. وإلا الاسم الظاهر في التقرير (نفس ‎resolveValuationReportDisplayName‎:
 *     ‎valuationReportDisplayName‎ ثم اسم دخول يشبه اسم شخص)؛
 *  3. وإلا رقم الجوال.
 */
export function presenceDisplayName({ user, profile }: PresenceNameSource): string {
  const info = profile?.additionalInfo && typeof profile.additionalInfo === "object" ? profile.additionalInfo : {};
  const own = [user?.name, info.displayName, info.fullName, info.name].map(personLike).find(Boolean);
  if (own) return own;
  const report = personLike(user?.valuationReportDisplayName) || personLike(user?.username);
  if (report) return report;
  return cleanText(user?.phone, 40) || cleanText(profile?.phone, 40) || cleanText(user?.username, 40);
}

export class ProjectPresence {
  /** ‎socket.id‎ → التبويب الداخل في مشروع. */
  private readonly tabs = new Map<string, PresenceTab>();
  /** ‎userId:tabId:projectId‎ → وقت آخر كتابة. */
  private readonly writes = new Map<string, number>();
  /** آخر ما أُرسل لكل مشروع، حتى لا يتكرر حدث بلا تغيير. */
  private readonly sent = new Map<string, { companyId: string; signature: string }>();

  constructor(
    private readonly onChange: (companyId: string, update: PresenceUpdate) => void,
    private readonly now: () => number = () => Date.now(),
    private readonly windowMs = PRESENCE_WINDOW_MS,
  ) {}

  private static writeKey(userId: string, tabId: string, projectId: string) {
    return `${userId}:${tabId}:${projectId.toLowerCase()}`;
  }

  /** دخول تبويب إلى مشروع (التحقق من الشركة يسبق النداء). دخول مشروع آخر يُخرجه من الأول. */
  enter(socketId: string, tab: PresenceTab) {
    const previous = this.tabs.get(socketId);
    const entry = { ...tab, projectId: tab.projectId.toLowerCase() };
    this.tabs.set(socketId, entry);
    if (previous && previous.projectId !== entry.projectId) this.publish(previous.projectId, previous.companyId);
    this.publish(entry.projectId, entry.companyId);
  }

  /** خروج التبويب؛ ‎projectId‎ إن أُعطي يمنع خروجًا متأخرًا من مسح دخول أحدث لمشروع آخر. */
  leave(socketId: string, projectId?: string) {
    const entry = this.tabs.get(socketId);
    if (!entry || (projectId && entry.projectId !== projectId.toLowerCase())) return;
    this.tabs.delete(socketId);
    this.publish(entry.projectId, entry.companyId);
  }

  disconnect(socketId: string) { this.leave(socketId); }

  /** كتابة ناجحة من تبويب على مشروع؛ تُحفظ حتى لو سبقت حدث الدخول. */
  recordWrite(userId: string, tabId: string, projectId: string) {
    const project = projectId.toLowerCase();
    this.writes.set(ProjectPresence.writeKey(userId, tabId, project), this.now());
    for (const entry of this.tabs.values()) {
      if (entry.projectId === project && entry.userId === userId && entry.tabId === tabId) {
        this.publish(project, entry.companyId);
        return;
      }
    }
  }

  /** من يظهر في مشروع: بلا تكرار لنفس (المستخدم، المتصفح). */
  users(projectId: string): PresenceUser[] {
    const project = projectId.toLowerCase();
    const since = this.now() - this.windowMs;
    const seen = new Set<string>();
    const users: PresenceUser[] = [];
    for (const entry of this.tabs.values()) {
      if (entry.projectId !== project) continue;
      const at = this.writes.get(ProjectPresence.writeKey(entry.userId, entry.tabId, project));
      if (at === undefined || at < since) continue;
      const key = `${entry.userId}:${entry.browserId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      users.push({ userId: entry.userId, name: entry.name, browserId: entry.browserId });
    }
    return users.sort((a, b) => a.userId.localeCompare(b.userId) || a.browserId.localeCompare(b.browserId));
  }

  /** المشاريع التي يعمل عليها أحد الآن في شركة واحدة (عند فتح الصفحة). */
  snapshot(companyId: string): PresenceUpdate[] {
    const projects = new Set<string>();
    for (const entry of this.tabs.values()) if (entry.companyId === companyId) projects.add(entry.projectId);
    return [...projects]
      .map(projectId => ({ projectId, users: this.users(projectId) }))
      .filter(update => update.users.length > 0);
  }

  /** كل دقيقة: يحذف الكتابات الأقدم من ‎10‎ دقائق ويُخفي أصحابها. */
  sweep() {
    const since = this.now() - this.windowMs;
    for (const [key, at] of this.writes) if (at < since) this.writes.delete(key);
    const projects = new Map<string, string>();
    for (const entry of this.tabs.values()) projects.set(entry.projectId, entry.companyId);
    for (const [projectId, { companyId }] of this.sent) projects.set(projectId, companyId);
    for (const [projectId, companyId] of projects) this.publish(projectId, companyId);
  }

  private publish(projectId: string, companyId: string) {
    const users = this.users(projectId);
    const signature = users.map(u => `${u.userId}:${u.browserId}:${u.name}`).join("|");
    const last = this.sent.get(projectId);
    if ((last?.signature ?? "") === signature) return;
    if (signature) this.sent.set(projectId, { companyId, signature });
    else this.sent.delete(projectId);
    this.onChange(last?.companyId ?? companyId, { projectId, users });
  }
}
