/**
 * مطابقة قيم سبارك فيجن بقيم موقع «قيمة» — الملف الوحيد للمطابقة.
 * الواجهة والإكسيل والـ API كلها تعرض نتيجة هذا الملف ولا تعيد المطابقة.
 *
 * أي قيمة بلا مقابل مؤكد تعود ‎null‎: لا يُختار لها بديل هنا أبداً. تقريب نوع الأصل والحالة إلى أقرب قيمة
 * في «قيمة» منفصل في ‎taqeem-approximation.ts‎، ويظهر للمستخدم تنبيهًا.
 */

/** قطاعات «نوع الأصل» — بالنص الحرفي لعمود A في ورقة «القوائم المنسدلة» (يتحقق منه اختبار على القالب). */
export const TAQEEM_SECTORS = [
  "المواصلات",
  "البحرية",
  "الخدمات اللوجستية",
  "الطباعة",
  "التعبئة والتغليف",
  "الغزل والنسيج",
  "الطيران",
  "الضيافة",
  "الادوية والاجهزة الطبية",
  "المستشفيات والمراكز الطبية",
  "الأغذية والمشروبات",
  "الزراعة",
  "التعدين",
  "أعمال البناء",
  "النفط والغاز",
  "الصرف الصحي",
  "المياه",
  "الكهرباء",
  "الاتصالات",
] as const;
export type TaqeemSector = (typeof TAQEEM_SECTORS)[number];

export const TAQEEM_SITE_SCOPES = ["داخل الموقع", "خارج الموقع"] as const;
export type TaqeemSiteScope = (typeof TAQEEM_SITE_SCOPES)[number];

export const TAQEEM_CONDITIONS = ["جديد", "ممتاز", "جيد جداً", "جيد", "مقبول", "ضعيف", "خردة"] as const;
export type TaqeemCondition = (typeof TAQEEM_CONDITIONS)[number];

export const TAQEEM_ROLE_INSPECTION = "المعاينة";
export const TAQEEM_ROLE_ANALYSIS = "جمع وتحليل البيانات";
export const TAQEEM_ROLE_PREPARATION = "إعداد التقرير";
export const TAQEEM_ROLE_CONCLUSION = "التقييم واستنتاج القيمة";
export const TAQEEM_ROLE_APPROVAL = "اعتماد التقرير";
export const TAQEEM_ROLES = [
  TAQEEM_ROLE_INSPECTION,
  TAQEEM_ROLE_ANALYSIS,
  TAQEEM_ROLE_PREPARATION,
  TAQEEM_ROLE_CONCLUSION,
  TAQEEM_ROLE_APPROVAL,
] as const;
export type TaqeemRole = (typeof TAQEEM_ROLES)[number];

/** يُكتب للشركة المصنعة والطراز فقط، وفقط إذا فعّله المستخدم للأصل. */
export const TAQEEM_UNAVAILABLE = "غير محدد";

export const TAQEEM_VALUATION_METHODS = {
  market: { approach: "السوق", method: "طريقة المعاملات المقارنة" },
  cost: { approach: "التكلفة", method: "تكلفة الإحلال الحديثة" },
} as const;

/** يوحّد حالة الأحرف والمسافات والتشكيل وأشكال الهمزات والياء والتاء المربوطة قبل المقارنة. */
export function compactText(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value)
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[ؐ-ًؚ-ٰٟـ​-‏‪-‮⁦-⁩]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي")
    .replace(/ء/g, "")
    .replace(/[\s_\-.،,()]+/g, "");
}

type AliasRow = readonly [taqeem: string, ...aliases: string[]];

function aliasLookup(rows: readonly AliasRow[]): (value: unknown) => string | null {
  const byAlias = new Map<string, string>();
  for (const [taqeem, ...aliases] of rows) {
    for (const alias of aliases) byAlias.set(compactText(alias), taqeem);
  }
  return (value) => {
    const key = compactText(value);
    return key ? byAlias.get(key) ?? null : null;
  };
}

/** نوع التقرير: «ملخص تقرير» و«مراجعه …» بلا مقابل مؤكد في «قيمة». */
export const mapReportType = aliasLookup([["سردي (شامل)", "تقرير مفصل", "Detailed report"]]);

export const mapPurpose = aliasLookup([
  ["البيع", "البيع", "بيع", "Sale"],
  ["الشراء", "الشراء", "شراء", "Purchase"],
  ["رهن عقاري", "الرهن", "رهن", "Mortgage"],
  ["تمويل", "التمويل", "تمويل", "Financing"],
  ["أغراض محاسبية", "المحاسبة", "محاسبة", "Accounting"],
  ["تصفية أو إنهاء نشاط", "الإفلاس", "إفلاس", "Bankruptcy"],
  ["أغراض التأمين", "التأمين", "تأمين", "Insurance"],
  ["النزاعات والتقاضي", "النزاعات والتقاضي", "نزاعات و تقاضي", "Disputes and litigation"],
  ["أخرى", "الأخرى", "أخرى", "Other"],
]);

/** «القيمة السوقية العادلة» و«أخرى» بلا مقابل مؤكد. */
export const mapBasis = aliasLookup([
  ["القيمة السوقية", "القيمة السوقية", "Market value"],
  ["الإيجار السوقي", "الإيجار السوقي", "Market rent"],
  ["القيمة المنصفة", "القيمة المنصفة", "Equitable value"],
  ["القيمة الاستثمارية", "القيمة الاستثمارية", "Investment value"],
  ["القيمة التكاملية", "القيمة التكاملية", "Synergistic value"],
  ["قيمة التصفية", "قيمة التصفية", "Liquidation value"],
  ["القيمة العادلة (المعايير المحاسبية الدولية) (IFRS)", "القيمة العادلة", "Fair value"],
]);

export const mapPremise = aliasLookup([
  ["أعلى وأفضل استخدام", "الاستخدام الأعلى والأفضل", "أعلى وأفضل استخدام", "Highest and best use"],
  ["الاستخدام الحالي", "الاستخدام الحالي", "Current use"],
  ["التصفية المنظمة", "التصفية المنظمة", "Orderly liquidation"],
  ["البيع القسري", "البيع القسري", "Forced sale"],
]);

/* ───────── الحالة المادية (نفس مرادفات mv-asset-condition.ts في الواجهة) ───────── */

export type AssetConditionKey = "new" | "excellent" | "veryGood" | "good" | "acceptable" | "poor" | "scrape";

const CONDITION_ALIASES: Record<AssetConditionKey, string[]> = {
  new: ["new", "brand new", "جديد", "جديدة"],
  excellent: ["excellent", "ممتاز", "ممتازة"],
  veryGood: ["very good", "verygood", "جيد جدًا", "جيد جدا", "جيدة جدا"],
  good: ["good", "جيد", "جيدة"],
  acceptable: ["acceptable", "fair", "average", "مقبول", "مقبولة", "متوسط", "متوسطة"],
  poor: ["poor", "bad", "رديء", "ردئ", "رديئ", "ردي", "رديئة", "سيء", "سيئ", "سيئة"],
  scrape: ["scrap", "scrape", "خردة"],
};

/** الاسم المعروض في قائمة «الحالة» الافتراضية في سبارك فيجن. */
export const SPARK_CONDITION_LABELS: Record<AssetConditionKey, string> = {
  new: "جديد",
  excellent: "ممتاز",
  veryGood: "جيد جدًا",
  good: "جيد",
  acceptable: "مقبول",
  poor: "رديء",
  scrape: "خردة",
};

const TAQEEM_CONDITION_BY_KEY: Record<AssetConditionKey, TaqeemCondition> = {
  new: "جديد",
  excellent: "ممتاز",
  veryGood: "جيد جداً",
  good: "جيد",
  acceptable: "مقبول",
  poor: "ضعيف",
  scrape: "خردة",
};

/** نفس ‎compact()‎ في mv-asset-condition.ts، فتتطابق نتيجة المرادفات بين الشاشتين. */
function compactCondition(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[ً-ٰٟـ]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/[\s_\-.]+/g, "");
}

const CONDITION_BY_ALIAS = new Map<string, AssetConditionKey>();
for (const key of Object.keys(CONDITION_ALIASES) as AssetConditionKey[]) {
  CONDITION_BY_ALIAS.set(compactCondition(key), key);
  for (const alias of CONDITION_ALIASES[key]) CONDITION_BY_ALIAS.set(compactCondition(alias), key);
}

export function assetConditionKey(value: unknown): AssetConditionKey | null {
  if (typeof value !== "string") return null;
  const compacted = compactCondition(value);
  return compacted ? CONDITION_BY_ALIAS.get(compacted) ?? null : null;
}

export function mapCondition(value: unknown): TaqeemCondition | null {
  const key = assetConditionKey(value);
  return key ? TAQEEM_CONDITION_BY_KEY[key] : null;
}

/** حالة «قيمة» ← اسم الحالة الذي يُحفظ في الأصل نفسه (خيار قائمة المشروع إن وُجد). */
export function sparkConditionFor(taqeem: string, projectConditions: readonly string[]): string | null {
  const key = (Object.keys(TAQEEM_CONDITION_BY_KEY) as AssetConditionKey[]).find(
    (candidate) => TAQEEM_CONDITION_BY_KEY[candidate] === taqeem,
  );
  if (!key) return null;
  return projectConditions.find((option) => assetConditionKey(option) === key) ?? SPARK_CONDITION_LABELS[key];
}

export function mapValuationMethod(method: unknown): { approach: string; method: string } | null {
  return method === "market" || method === "cost" ? TAQEEM_VALUATION_METHODS[method] : null;
}

export function isTaqeemSector(value: unknown): value is TaqeemSector {
  return typeof value === "string" && (TAQEEM_SECTORS as readonly string[]).includes(value);
}

export function isTaqeemSiteScope(value: unknown): value is TaqeemSiteScope {
  return typeof value === "string" && (TAQEEM_SITE_SCOPES as readonly string[]).includes(value);
}

export function isTaqeemRole(value: unknown): value is TaqeemRole {
  return typeof value === "string" && (TAQEEM_ROLES as readonly string[]).includes(value);
}

/* ───────── اقتراح المشاركين ───────── */

export interface TaqeemTeamMember {
  memberId: string;
  name: string;
  membershipNo: string;
  jobTitle: string;
  /** الدور المكتوب في صفحة بيانات التقرير. */
  reportRole: string;
  isManager: boolean;
}

export interface TaqeemParticipantSetting {
  memberId: string;
  roles: string[];
  percentage: number;
}

/** 100% موزعة بالتساوي على أعداد صحيحة؛ الباقي يُضاف للأوائل (3 ← 34، 33، 33). */
export function splitEvenly(count: number): number[] {
  if (count <= 0) return [];
  const base = Math.floor(100 / count);
  return Array.from({ length: count }, (_, index) => base + (index < 100 - base * count ? 1 : 0));
}

/**
 * اقتراح فقط — لا يُعتمد إلا بعد أن يحفظه المستخدم.
 * كل دور غير مُسند يُقترح لمدير الشركة، ودور الاعتماد له وحده.
 */
export function suggestParticipants(team: readonly TaqeemTeamMember[]): TaqeemParticipantSetting[] {
  const rolesByMember = new Map<string, Set<TaqeemRole>>();
  for (const member of team) {
    const roles = new Set<TaqeemRole>();
    const current = compactText(member.reportRole);
    if (current === compactText(TAQEEM_ROLE_INSPECTION)) roles.add(TAQEEM_ROLE_INSPECTION);
    if (current === compactText(TAQEEM_ROLE_PREPARATION)) roles.add(TAQEEM_ROLE_PREPARATION);
    if (member.isManager) roles.add(TAQEEM_ROLE_APPROVAL);
    rolesByMember.set(member.memberId, roles);
  }
  const manager = team.find((member) => member.isManager);
  if (manager) {
    const assigned = new Set([...rolesByMember.values()].flatMap((roles) => [...roles]));
    for (const role of TAQEEM_ROLES) {
      if (!assigned.has(role)) rolesByMember.get(manager.memberId)!.add(role);
    }
  }
  const participants = team.map((member) => {
    const roles = rolesByMember.get(member.memberId)!;
    return {
      memberId: member.memberId,
      roles: TAQEEM_ROLES.filter((role) => roles.has(role)) as string[],
      percentage: 0,
    };
  });
  const sharing = participants.filter(
    (row) => row.roles.length > 0 && !(row.roles.length === 1 && row.roles[0] === TAQEEM_ROLE_INSPECTION),
  );
  const shares = splitEvenly(sharing.length);
  sharing.forEach((row, index) => {
    row.percentage = shares[index]!;
  });
  return participants;
}
