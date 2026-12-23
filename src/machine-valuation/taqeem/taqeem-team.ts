import { ObjectId, type Db } from "mongodb";
import { getAuthCollections } from "@/server/auth-tracking/collections";
import type { TaqeemTeamMember } from "./taqeem-mapping";

/**
 * معدّو التقرير كما تعرضهم صفحة «بيانات التقرير» (‎/api/company/report-defaults‎ + ‎normalizeReportTeam‎):
 * مدير الشركة أولًا، ثم أعضاء ‎valuationTeam‎ الذين ما زالوا في الشركة ولهم صلاحية الآلات
 * (أو من «معدّي التقارير فقط» المتاحين للآلات). الاسم والمسمى ورقم العضوية من إعدادات المستخدم
 * الحالية، ثم مما حُفظ في بيانات التقرير إن كانت فارغة.
 */

const PRODUCT_ID = "machine-valuation";

const text = (value: unknown, max: number): string => (typeof value === "string" ? value.trim().slice(0, max) : "");

/** رقم الهاتف أو اسم الدخول لا يُستخدم اسمًا في التقرير. */
function personName(value: unknown): string {
  const name = text(value, 200);
  if (!name || /[0-9٠-٩۰-۹]/.test(name)) return "";
  return /[A-Za-zÀ-ɏ؀-ۿ]/.test(name) ? name : "";
}

function objectId(value: unknown): ObjectId | null {
  if (value instanceof ObjectId) return value;
  const raw = text(value, 100);
  return ObjectId.isValid(raw) ? new ObjectId(raw) : null;
}

const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

/** نفس ‎membershipHasProductAccess‎ في ‎auth-tracking/service.ts‎. */
function hasProductAccess(membership: { role?: unknown; productIds?: unknown }, companyProducts: string[]): boolean {
  if (membership.role === "company_admin") return true;
  const explicit = stringList(membership.productIds);
  if (explicit.length === 0) return companyProducts.includes(PRODUCT_ID);
  return explicit.includes(PRODUCT_ID) && companyProducts.includes(PRODUCT_ID);
}

/** نفس ‎reportOnlySignatoryMatchesProduct‎. */
function reportOnlyForProduct(row: { productIds?: unknown }): boolean {
  const ids = stringList(row.productIds);
  return ids.length === 0 || ids.includes(PRODUCT_ID) || ids.includes("all");
}

type ReportOnlyRow = { id: string; name?: unknown; jobTitle?: unknown; membershipNo?: unknown; productIds?: unknown };
type UserRow = {
  _id: ObjectId;
  username?: string;
  valuationReportDisplayName?: string | null;
  valuationReportJobTitle?: string | null;
  valuationReportMembershipNo?: string | null;
};

/** الاسم الذي تعرضه بقية صفحات النظام (‎resolveValuationReportDisplayName‎). */
const displayNameOf = (user: UserRow) =>
  personName(user.valuationReportDisplayName) || personName(user.username);

export async function loadTaqeemTeam(
  db: Db,
  companyIdRaw: unknown,
  valuationTeam: unknown,
): Promise<TaqeemTeamMember[]> {
  const companyId = objectId(companyIdRaw);
  if (!companyId) return [];
  const { companies, users, userCompanyMemberships } = getAuthCollections(db);
  // وثيقة الشركة تحمل الشعار وقوالب التقرير (قد تبلغ ميجابايتات): الحقول المطلوبة فقط.
  const [company, memberships] = await Promise.all([
    companies.findOne(
      { _id: companyId },
      {
        projection: {
          adminUserId: 1,
          valueTechProductIds: 1,
          "reportOnlySignatories.id": 1,
          "reportOnlySignatories.name": 1,
          "reportOnlySignatories.jobTitle": 1,
          "reportOnlySignatories.membershipNo": 1,
          "reportOnlySignatories.productIds": 1,
        },
      },
    ),
    userCompanyMemberships
      .find({ companyId }, { projection: { userId: 1, role: 1, productIds: 1 } })
      .toArray(),
  ]);

  const companyProducts = stringList(company?.valueTechProductIds);
  const eligibleIds = new Set(
    memberships.filter((row) => hasProductAccess(row, companyProducts)).map((row) => row.userId.toString()),
  );
  const adminIds = [...new Set(memberships.filter((row) => row.role === "company_admin").map((row) => row.userId.toString()))];
  const reportOnly = new Map(
    (Array.isArray(company?.reportOnlySignatories) ? (company.reportOnlySignatories as unknown[]) : [])
      .filter((row): row is ReportOnlyRow =>
        Boolean(row) && typeof (row as ReportOnlyRow).id === "string" && Boolean(text((row as ReportOnlyRow).name, 200)))
      .filter(reportOnlyForProduct)
      .map((row) => [row.id.trim(), row] as const),
  );

  const stored = new Map<string, Record<string, unknown>>();
  for (const row of Array.isArray(valuationTeam) ? valuationTeam : []) {
    const id = row && typeof row === "object" ? text((row as { id?: unknown }).id, 100) : "";
    if (id && !stored.has(id)) stored.set(id, row as Record<string, unknown>);
  }

  // قراءة واحدة لكل من قد يظهر: المدراء وأعضاء الفريق المحفوظ.
  const candidateIds = [...new Set([...adminIds, ...[...stored.keys()].filter((id) => eligibleIds.has(id))])];
  const fallbackAdmin = adminIds.length === 0 ? company?.adminUserId?.toString() ?? "" : "";
  if (fallbackAdmin) candidateIds.push(fallbackAdmin);
  const userObjectIds = candidateIds.map(objectId).filter((id): id is ObjectId => id !== null);
  const userRows = userObjectIds.length
    ? await users
        .find({ _id: { $in: userObjectIds } })
        .project<UserRow>({ username: 1, valuationReportDisplayName: 1, valuationReportJobTitle: 1, valuationReportMembershipNo: 1 })
        .toArray()
    : [];
  const userById = new Map(userRows.map((user) => [user._id.toString(), user]));

  // المدير كما في «بيانات التقرير»: أول مدير شركة بترتيب الاسم (عادةً مدير واحد).
  const managerId =
    adminIds
      .filter((id) => userById.has(id))
      .sort((a, b) => displayNameOf(userById.get(a)!).localeCompare(displayNameOf(userById.get(b)!), "ar"))[0] ??
    (userById.has(fallbackAdmin) ? fallbackAdmin : "");

  const ids = [
    ...(managerId ? [managerId] : []),
    ...[...stored.keys()].filter((id) => id !== managerId && (eligibleIds.has(id) || reportOnly.has(id))),
  ].slice(0, 12);

  const team: TaqeemTeamMember[] = [];
  for (const memberId of ids) {
    const saved = stored.get(memberId);
    const external = reportOnly.get(memberId);
    const user = userById.get(memberId);
    if (!external && !user) continue;
    team.push({
      memberId,
      name: external
        ? personName(external.name) || personName(saved?.name)
        : displayNameOf(user!) || personName(saved?.name),
      membershipNo:
        text(external ? external.membershipNo : user!.valuationReportMembershipNo, 100) || text(saved?.membershipNo, 100),
      jobTitle: text(external ? external.jobTitle : user!.valuationReportJobTitle, 200) || text(saved?.title, 200),
      reportRole: text(saved?.role, 500),
      isManager: memberId === managerId,
    });
  }
  return team;
}
