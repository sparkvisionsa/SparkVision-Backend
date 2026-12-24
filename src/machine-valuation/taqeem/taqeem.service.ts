import { createHash } from "node:crypto";
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { ObjectId, type Filter, type UpdateFilter } from "mongodb";
import { PDFDocument } from "pdf-lib";
import { ASSETS_COLLECTION } from "@/assets/collections";
import type { AssetDoc } from "@/assets/types";
import { getAuthCollections } from "@/server/auth-tracking/collections";
import { timed } from "@/common/request-timing";
import { getMongoDb } from "@/server/mongodb";
import { MV_FILES_FILES_COLLECTION, MV_PROJECTS_COLLECTION } from "../collections";
import { MachineValuationService } from "../machine-valuation.service";
import {
  TAQEEM_SUBMISSION_STATUSES,
  type MvAccessContext,
  type MvProjectDoc,
  type MvProjectTaqeem,
  type TaqeemSubmissionStatus,
} from "../types";
import { buildTaqeemAssetsWorkbook, buildTaqeemFullWorkbook, taqeemExcelFileName } from "./taqeem-excel";
import {
  isTaqeemRole,
  isTaqeemSector,
  isTaqeemSiteScope,
  sparkConditionFor,
  TAQEEM_CONDITIONS,
  TAQEEM_ROLE_APPROVAL,
  TAQEEM_ROLES,
  TAQEEM_SECTORS,
  TAQEEM_SITE_SCOPES,
  type TaqeemTeamMember,
} from "./taqeem-mapping";
import { numberToArabicRiyalWords } from "./taqeem-number-words";
import {
  buildTaqeemPackage,
  TAQEEM_SCHEMA_VERSION,
  taqeemListSummary,
  taqeemReportNumber,
  type TaqeemBuildResult,
} from "./taqeem-package";
import { loadTaqeemTeam } from "./taqeem-team";
import { cleanYear, normalizeValuationConfig } from "./taqeem-valuation";

export const TAQEEM_REPORT_PDF_SCOPE = "taqeem-report-pdf";
export const TAQEEM_REPORT_PDF_MAX_BYTES = 100 * 1024 * 1024;
const MAX_ASSET_IDS = 5000;
/** مبلغان متساويان حتى الهللة. */
const SAME_AMOUNT = 0.005;
const CHECK_TIME_REFRESH_MS = 60 * 60 * 1000;

/** حقول الأصل الأصلية (المشتركة مع تبويب الأصول وتقييم الأصول) التي تُعدَّل من شاشة الجاهزية. */
export const TAQEEM_ASSET_CORE_FIELDS = [
  "name", "description", "manufacturer", "model", "year", "origin", "location", "condition",
] as const;
const TAQEEM_ASSET_OWN_FIELDS = [
  "sector", "siteScope", "brandUnavailable", "modelUnavailable", "excluded", "excludeReason",
] as const;

type Body = Record<string, unknown>;

/**
 * عمر ملف PDF المعتمد بالمللي ثانية: ‎ageMs‎ (منذ إنتاجه في المتصفح) أو ‎capturedAt‎ (لحظة إنتاجه/آخر تعديل له).
 * أحدهما مطلوب، وإلا لا يمكن التأكد أن الملف أُنتج بعد آخر تعديل على المشروع.
 */
export function reportPdfAgeMs(body: Body, now = Date.now()): number {
  const present = (value: unknown) => value !== undefined && value !== null && String(value).trim() !== "";
  if (present(body.ageMs)) {
    const age = Number(body.ageMs);
    if (!Number.isFinite(age) || age < 0) throw new BadRequestException("عمر ملف التقرير غير صالح.");
    return age;
  }
  if (present(body.capturedAt)) {
    const at = Number(body.capturedAt);
    if (!Number.isFinite(at) || at <= 0) throw new BadRequestException("وقت إنشاء ملف التقرير غير صالح.");
    return Math.max(0, now - at);
  }
  throw new BadRequestException("وقت إنشاء ملف التقرير مطلوب (ageMs أو capturedAt): أنشئ التقرير من النظام أو أعد اختيار الملف ثم اعتمده.");
}
type LoadedProject = Awaited<ReturnType<MachineValuationService["loadTaqeemProject"]>>;

interface EvaluationInputs {
  assets: Awaited<ReturnType<MachineValuationService["loadTaqeemAssets"]>>;
  team: TaqeemTeamMember[];
  reportPdfAvailable: boolean;
}

interface Evaluation {
  project: LoadedProject;
  team: TaqeemTeamMember[];
  result: TaqeemBuildResult;
  /** ما بُنيت منه الحزمة غير وثيقة المشروع، لإعادة بنائها بعد تعديل المشروع وحده. */
  inputs: EvaluationInputs;
}

const asBody = (value: unknown): Body => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new BadRequestException("بيانات الطلب غير صالحة.");
  }
  return value as Body;
};

const has = (body: Body, key: string) =>
  Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined;

function rejectUnknownKeys(body: Body, allowed: readonly string[]) {
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new BadRequestException(`حقول غير معروفة: ${unknown.join(", ")}`);
}

/** نص أو ‎null‎؛ الفارغ يعني مسح القيمة. */
function textField(body: Body, key: string, max: number): string | null {
  const value = body[key];
  if (value === null) return null;
  if (typeof value !== "string" && typeof value !== "number") {
    throw new BadRequestException(`قيمة ${key} غير صالحة.`);
  }
  return String(value).replace(/\u0000/g, "").trim().slice(0, max) || null;
}

/** ‎$set‎ و‎$unset‎ غير الفارغين فقط، أو ‎null‎ إن لم يوجد ما يُحفظ. */
function updateOf($set: Body, $unset: Body): Record<string, Body> | null {
  const update: Record<string, Body> = {};
  if (Object.keys($set).length) update.$set = $set;
  if (Object.keys($unset).length) update.$unset = $unset;
  return Object.keys(update).length ? update : null;
}

const conflict = (code: string, message: string, extra: Body = {}) =>
  new ConflictException({ statusCode: 409, error: code, message, ...extra });

type PackageIssue = TaqeemBuildResult["package"]["issues"][number];

/**
 * نواقص الأصول في رد الشاشة: كل نوع مرة واحدة، ولكل أصل أرقام أنواعه (‎mv-taqeem-api.ts‎ يعيد بناءها).
 * الشاشة تكتب النص من الرمز، ورقم الأصل واسمه من صفه؛ نص الرسالة المكرر لكل أصل كان معظم حجم الرد
 * (آلاف الأصول × عشرة نواقص). ‎at‎: موضعها في ‎issues‎ (نواقص الأصول متتالية في الحزمة).
 * حزمة تطبيق الرفع تبقى كاملة.
 */
export function compactAssetIssues(issues: PackageIssue[]) {
  const general: PackageIssue[] = [];
  const kinds: Array<Pick<PackageIssue, "code" | "level" | "stage" | "field">> = [];
  const kindIndex = new Map<string, number>();
  const byAsset: Array<[string, number[]]> = [];
  let at = -1;
  for (const issue of issues) {
    if (!issue.assetId) {
      general.push(issue);
      continue;
    }
    if (at < 0) at = general.length;
    const key = `${issue.code}\u0000${issue.level}\u0000${issue.stage}\u0000${issue.field}`;
    let kind = kindIndex.get(key);
    if (kind === undefined) {
      kind = kinds.push({ code: issue.code, level: issue.level, stage: issue.stage, field: issue.field }) - 1;
      kindIndex.set(key, kind);
    }
    const last = byAsset[byAsset.length - 1];
    if (last && last[0] === issue.assetId) last[1].push(kind);
    else byAsset.push([issue.assetId, [kind]]);
  }
  return { general, assets: { at: at < 0 ? general.length : at, kinds, byAsset } };
}

@Injectable()
export class TaqeemService {
  constructor(private readonly mv: MachineValuationService) {}

  /* ───────── القراءة والفحص ───────── */

  private async evaluate(projectId: string, ctx: MvAccessContext): Promise<Evaluation> {
    return this.evaluateProject(await timed("loadProject", () => this.mv.loadTaqeemProject(projectId, ctx)));
  }

  /**
   * تقييمات القراءة الجارية الآن، لكل مشروع ولنفس نطاق الوصول (الشركة/السوبر أدمن، وهما كل ما يفحصه
   * ‎loadTaqeemProject‎). تطبيق الرفع يطلب الحزمة والشاشة والإكسيل معًا: يشتركون في تقييم واحد بدل ثلاثة.
   * يُحذف الوعد فور انتهائه، فلا تُعاد نتيجة قديمة لطلب يصل بعده، ويُحذف أيضًا مع كل حفظ في هذه الخدمة.
   * للقراءة فقط: مسارات الحفظ تقيّم من جديد دائمًا.
   */
  private readonly inFlight = new Map<string, Promise<Evaluation>>();

  private evaluateShared(projectId: string, ctx: MvAccessContext): Promise<Evaluation> {
    const key = `${projectId}|${ctx.isSuperAdmin ? "*" : ctx.companyId ?? ""}`;
    const running = this.inFlight.get(key);
    if (running) return running;
    const evaluation = this.evaluate(projectId, ctx).finally(() => {
      if (this.inFlight.get(key) === evaluation) this.inFlight.delete(key);
    });
    this.inFlight.set(key, evaluation);
    return evaluation;
  }

  /** بعد حفظ: الطلبات التالية لا تنضم لتقييم بدأ قبله. */
  private forgetInFlight(projectId: ObjectId | string): void {
    const prefix = `${projectId.toString()}|`;
    for (const key of this.inFlight.keys()) if (key.startsWith(prefix)) this.inFlight.delete(key);
  }

  private async evaluateProject(project: LoadedProject): Promise<Evaluation> {
    const db = await getMongoDb();
    const reportData = (project.reportData ?? null) as unknown as Record<string, unknown> | null;
    const [assets, team, reportPdfAvailable] = await Promise.all([
      timed("assets", () => this.mv.loadTaqeemAssets(project._id)),
      timed("team", () => loadTaqeemTeam(db, project.companyId, reportData?.valuationTeam)),
      timed("pdfExists", () => this.reportPdfExists(project)),
    ]);
    return this.buildEvaluation(project, { assets, team, reportPdfAvailable });
  }

  private async buildEvaluation(project: LoadedProject, inputs: EvaluationInputs): Promise<Evaluation> {
    const { assets, team, reportPdfAvailable } = inputs;
    const reportData = (project.reportData ?? null) as unknown as Record<string, unknown> | null;
    const result = await timed("build", () => buildTaqeemPackage({
      project: {
        id: project._id.toString(),
        name: String(project.name ?? ""),
        referenceNumber:
          typeof project.referenceNumber === "string" ? project.referenceNumber.trim() || null : null,
        reportData,
        assetValuationSettings: project.assetValuationSettings,
        taqeem: project.taqeem ?? null,
      },
      assets,
      team,
      reportPdfAvailable,
      currentYear: new Date().getFullYear(),
    }));
    return { project, team, result, inputs };
  }

  private async reportPdfExists(project: LoadedProject): Promise<boolean> {
    const fileId = project.taqeem?.reportPdf?.fileId;
    if (!fileId || !ObjectId.isValid(fileId)) return false;
    const db = await getMongoDb();
    const file = await db.collection(MV_FILES_FILES_COLLECTION).findOne(
      { _id: new ObjectId(fileId), "metadata.projectId": project._id },
      { projection: { _id: 1 } },
    );
    return file != null;
  }

  private checkOf(result: TaqeemBuildResult) {
    return {
      eligible: result.eligible,
      blockerCount: result.blockerCount,
      warningCount: result.warningCount,
      assetCount: result.package.totals.assetCount,
      total: result.package.totals.sum,
      contentHash: result.package.contentHash,
    };
  }

  /**
   * يحفظ نتيجة الفحص لشارة قائمة المشاريع. لا يغيّر ‎updatedAt‎ لأنه ليس تعديلًا على المشروع،
   * ولا يكتب شيئًا إن لم تتغير النتيجة (إلا وقت الفحص، مرة كل ساعة على الأكثر).
   */
  private readonly lastCheckSaves = new WeakMap<Evaluation, Promise<void>>();

  private saveLastCheck(evaluation: Evaluation): Promise<void> {
    // طلبان يشتركان في نفس التقييم (الحزمة والشاشة معًا) يحفظان نتيجته مرة واحدة.
    let saving = this.lastCheckSaves.get(evaluation);
    if (!saving) {
      saving = this.writeLastCheck(evaluation);
      this.lastCheckSaves.set(evaluation, saving);
    }
    return saving;
  }

  private async writeLastCheck({ project, result }: Evaluation): Promise<void> {
    const next = this.checkOf(result);
    const current = project.taqeem?.lastCheck;
    const same =
      current && (Object.keys(next) as Array<keyof typeof next>).every((key) => current[key] === next[key]);
    if (same && Date.now() - new Date(current.at).getTime() < CHECK_TIME_REFRESH_MS) return;
    await timed("saveLastCheck", () =>
      this.updateProject(project._id, { $set: { "taqeem.lastCheck": { ...next, at: new Date() } } }, {}, false));
  }

  private async updateProject(
    projectId: ObjectId,
    update: Record<string, unknown>,
    guard: Record<string, unknown> = {},
    /** ‎false‎ لحفظ نتيجة الفحص فقط: لا تتغير بها الحزمة. */
    changesContent = true,
  ): Promise<boolean> {
    if (changesContent) this.forgetInFlight(projectId);
    const db = await getMongoDb();
    const saved = await db
      .collection<MvProjectDoc>(MV_PROJECTS_COLLECTION)
      .updateOne(
        { _id: projectId, deletedAt: null, ...guard } as Filter<MvProjectDoc>,
        update as UpdateFilter<MvProjectDoc>,
      );
    return saved.matchedCount > 0;
  }

  async getPackage(projectId: string, ctx: MvAccessContext) {
    const evaluation = await this.evaluateShared(projectId, ctx);
    await this.saveLastCheck(evaluation);
    return evaluation.result.package;
  }

  /**
   * الحزمة نفسها + ‎screen‎: ما تحتاجه شاشة «الرفع على قيمة» للعرض والتعديل.
   * يُستدعى أيضًا بعد كل حفظ، فتعود للواجهة النتيجة المحسوبة من قاعدة البيانات نفسها.
   * ‎onlyAssets‎: صفوف الأصول المعدّلة فقط (بقية الحزمة كاملة) لتخفيف الرد في المشاريع الكبيرة.
   * ‎shareInFlight‎: لطلب القراءة من المتحكم فقط؛ بعد الحفظ يُقيَّم المشروع من جديد دائمًا.
   */
  async getScreen(
    projectId: string,
    ctx: MvAccessContext,
    onlyAssets?: ReadonlySet<string>,
    options: { shareInFlight?: boolean } = {},
  ) {
    const evaluation = options.shareInFlight
      ? await this.evaluateShared(projectId, ctx)
      : await this.evaluate(projectId, ctx);
    const { project, team, result } = evaluation;
    const taqeem = project.taqeem ?? {};
    const [names] = await Promise.all([
      timed("userNames", () => this.userNames([taqeem.ready?.by, taqeem.reportPdf?.by])),
      this.saveLastCheck(evaluation),
    ]);
    const { conditions } = normalizeValuationConfig(project.assetValuationSettings);
    const pick = <T extends { assetId: string }>(rows: T[]) =>
      onlyAssets ? rows.filter((row) => onlyAssets.has(row.assetId)) : rows;
    const issues = compactAssetIssues(result.package.issues);
    return {
      ...result.package,
      assets: pick(result.package.assets),
      issues: issues.general,
      screen: {
        blockerCount: result.blockerCount,
        warningCount: result.warningCount,
        eligible: result.eligible,
        reportFields: result.reportFields,
        settings: {
          defaultSector: isTaqeemSector(taqeem.defaultSector) ? taqeem.defaultSector : null,
          defaultSiteScope: isTaqeemSiteScope(taqeem.defaultSiteScope) ? taqeem.defaultSiteScope : null,
        },
        options: {
          sectors: TAQEEM_SECTORS,
          siteScopes: TAQEEM_SITE_SCOPES,
          conditions: TAQEEM_CONDITIONS.filter((value) => sparkConditionFor(value, conditions)),
          roles: TAQEEM_ROLES,
          approvalRole: TAQEEM_ROLE_APPROVAL,
        },
        team: team.map(({ memberId, name, membershipNo, jobTitle, isManager }) => ({
          memberId, name, membershipNo, jobTitle, isManager,
        })),
        participantsSaved: result.participantsSaved,
        suggestedParticipants: result.suggestedParticipants,
        assetIssues: issues.assets,
        assetDetails: pick(result.assetDetails),
        excludedAssets: pick(result.excludedAssets),
        reportDraft: project.reportData?.reportPresentationDraft !== false,
        reportPdf: taqeem.reportPdf && result.package.reportPdf.available
          ? {
              size: taqeem.reportPdf.size,
              current: taqeem.reportPdf.contentHash === result.package.contentHash,
              at: new Date(taqeem.reportPdf.at).toISOString(),
              by: names.get(taqeem.reportPdf.by ?? "") ?? null,
            }
          : null,
        ready: taqeem.ready
          ? {
              current: taqeem.ready.contentHash === result.package.contentHash,
              at: new Date(taqeem.ready.at).toISOString(),
              by: names.get(taqeem.ready.by ?? "") ?? null,
            }
          : null,
      },
    };
  }

  private async userNames(ids: Array<string | null | undefined>): Promise<Map<string, string>> {
    const valid = [...new Set(ids.filter((id): id is string => Boolean(id && ObjectId.isValid(id))))];
    if (!valid.length) return new Map();
    const rows = await getAuthCollections(await getMongoDb()).users
      .find({ _id: { $in: valid.map((id) => new ObjectId(id)) } })
      .project<{ _id: ObjectId; username?: string; valuationReportDisplayName?: string | null }>({
        username: 1, valuationReportDisplayName: 1,
      })
      .toArray();
    return new Map(
      rows.map((row) => [
        row._id.toString(),
        row.valuationReportDisplayName?.trim() || String(row.username ?? ""),
      ]),
    );
  }

  /* ───────── إعدادات المشروع والمشاركون ───────── */

  async patchSettings(projectId: string, ctx: MvAccessContext, raw: unknown) {
    const body = asBody(raw);
    rejectUnknownKeys(body, ["defaultSector", "defaultSiteScope", "participants", "adoptAssetsTotal", "reportDraft"]);
    const project = await this.mv.loadTaqeemProject(projectId, ctx);
    const $set: Body = {};
    const $unset: Body = {};

    this.listField(body, "defaultSector", isTaqeemSector, $set, $unset);
    this.listField(body, "defaultSiteScope", isTaqeemSiteScope, $set, $unset);
    if (has(body, "participants")) {
      const team = await loadTaqeemTeam(
        await getMongoDb(),
        project.companyId,
        (project.reportData as unknown as Body | undefined)?.valuationTeam,
      );
      const participants = this.parseParticipants(body.participants, team);
      if (participants.length) $set["taqeem.participants"] = participants;
      else $unset["taqeem.participants"] = "";
    }

    const report: Body = {};
    if (has(body, "reportDraft")) {
      if (typeof body.reportDraft !== "boolean") throw new BadRequestException("قيمة وضع المسودة غير صالحة.");
      report.reportPresentationDraft = body.reportDraft;
    }
    if (has(body, "adoptAssetsTotal")) {
      const { result } = await this.evaluateProject(project);
      Object.assign(report, this.confirmedTotal(result, asBody(body.adoptAssetsTotal).expectedTotal));
    }
    if (Object.keys(report).length) {
      if (!project.reportData) throw new BadRequestException("أدخل بيانات التقرير أولًا.");
      for (const [key, value] of Object.entries(report)) $set[`reportData.${key}`] = value;
      $set.updatedAt = new Date();
    }

    const update = updateOf($set, $unset);
    if (!update) throw new BadRequestException("لا توجد حقول للتعديل.");
    if (!(await this.updateProject(project._id, update))) throw new NotFoundException("Project not found");
    return this.getScreen(projectId, ctx);
  }

  /** المستخدم أكّد مبلغًا معينًا؛ إن تغيّر المجموع منذ عرضه لا يُعتمد رقم لم يره. */
  private confirmedTotal(result: TaqeemBuildResult, expectedTotal: unknown) {
    const { sum } = result.package.totals;
    const expected = Number(expectedTotal);
    if (!Number.isFinite(expected) || Math.abs(expected - sum) > SAME_AMOUNT) {
      throw conflict("total_changed", "تغيّر مجموع الأصول منذ عرضه. راجع المجموع الجديد ثم أكّد مرة أخرى.", { sum });
    }
    if (!(sum > 0)) throw new BadRequestException("لا يوجد مجموع أصول لاعتماده.");
    return { finalValue: sum, finalValueWords: numberToArabicRiyalWords(sum) };
  }

  /* ───────── القيمة النهائية = مجموع الأصول (تبويب «تقييم الأصول») ───────── */

  /**
   * مجموع القيم النهائية للأصول مقابل القيمة النهائية في بيانات التقرير. قراءة فقط.
   * المجموع هو نفسه مجموع شاشة «الرفع على قيمة»، فلا يدخل فيه أصل استبعده المستخدم هناك.
   */
  async getFinalValue(projectId: string, ctx: MvAccessContext) {
    return this.finalValueOf((await this.evaluateShared(projectId, ctx)).result);
  }

  async saveFinalValue(projectId: string, ctx: MvAccessContext, raw: unknown) {
    const body = asBody(raw);
    rejectUnknownKeys(body, ["expectedTotal"]);
    const { project, result } = await this.evaluate(projectId, ctx);
    const current = this.finalValueOf(result);
    if (!current.complete) {
      throw conflict("assets_incomplete", "أكمل تقييم كل الأصول قبل حفظ القيمة النهائية.", current);
    }
    const value = this.confirmedTotal(result, body.expectedTotal);
    const $set: Body = project.reportData
      ? { "reportData.finalValue": value.finalValue, "reportData.finalValueWords": value.finalValueWords }
      : { reportData: value };
    $set.updatedAt = new Date();
    if (!(await this.updateProject(project._id, { $set }))) throw new NotFoundException("Project not found");
    return { ...current, finalValue: value.finalValue, matches: true };
  }

  private finalValueOf({ package: pack, assetDetails }: TaqeemBuildResult) {
    const { sum, finalValue, assetCount } = pack.totals;
    const value = new Map(pack.assets.map((row) => [row.assetId, row.value]));
    const pending = assetDetails.filter((row) => !row.excluded && !(row.done && value.get(row.assetId) != null));
    return {
      assetCount,
      pendingCount: pending.length,
      /** كل الأصول «التقييم مكتمل» ولها قيمة نهائية. */
      complete: assetCount > 0 && pending.length === 0 && sum > 0,
      sum,
      finalValue,
      matches: finalValue !== null && Math.abs(finalValue - sum) <= SAME_AMOUNT,
      /** أصول مستبعدة من المجموع (معرّف مجلد الأصل كما تستخدمه صفحة «تقييم الأصول»). */
      excludedIds: assetDetails.filter((row) => row.excluded).map((row) => row.subProjectId),
    };
  }

  /** حقل من قوائم «قيمة»: قيمة من القائمة، أو ‎null‎/فارغ لمسحه. */
  private listField(body: Body, key: string, valid: (value: unknown) => boolean, $set: Body, $unset: Body) {
    if (!has(body, key)) return;
    const value = body[key];
    if (value === null || value === "") $unset[`taqeem.${key}`] = "";
    else if (valid(value)) $set[`taqeem.${key}`] = value;
    else throw new BadRequestException("القيمة ليست من قوائم منصة قيمة.");
  }

  private parseParticipants(raw: unknown, team: TaqeemTeamMember[]): NonNullable<MvProjectTaqeem["participants"]> {
    if (!Array.isArray(raw) || raw.length > 12) throw new BadRequestException("قائمة المشاركين غير صالحة.");
    const members = new Map(team.map((member) => [member.memberId, member]));
    const seen = new Set<string>();
    const rows = raw.map((item) => {
      const row = asBody(item);
      const memberId = String(row.memberId ?? "");
      const member = members.get(memberId);
      if (!member || seen.has(memberId)) {
        throw new BadRequestException("أحد المشاركين ليس من معدّي تقرير هذا المشروع.");
      }
      seen.add(memberId);
      const roles = Array.isArray(row.roles) ? row.roles : [];
      if (!roles.every(isTaqeemRole)) throw new BadRequestException("أحد الأدوار ليس من أدوار منصة قيمة.");
      if (roles.includes(TAQEEM_ROLE_APPROVAL) && !member.isManager) {
        throw new BadRequestException(`دور «${TAQEEM_ROLE_APPROVAL}» لمدير الشركة فقط.`);
      }
      const percentage = Number(row.percentage);
      if (!Number.isFinite(percentage) || percentage < 0 || percentage > 100) {
        throw new BadRequestException("نسبة المشارك يجب أن تكون بين 0 و100.");
      }
      return {
        memberId,
        roles: TAQEEM_ROLES.filter((role) => roles.includes(role)) as string[],
        percentage: Math.round(percentage * 100) / 100,
      };
    });
    // لا يُحفظ المشاركون إلا ومجموع نسبهم 100% بالضبط.
    if (Math.round(rows.reduce((sum, row) => sum + row.percentage, 0) * 100) / 100 !== 100) {
      throw new BadRequestException("مجموع نسب المشاركين يجب أن يساوي 100%.");
    }
    return rows;
  }

  /* ───────── الأصول ───────── */

  /** هل يعدّل الطلب حقول الأصل الأصلية؟ عندها تلزم أيضًا صلاحية تعديل بيانات الأصول. */
  static touchesCoreFields(raw: unknown): boolean {
    const set = raw && typeof raw === "object" ? (raw as Body).set : null;
    return Boolean(set && typeof set === "object" && TAQEEM_ASSET_CORE_FIELDS.some((key) => has(set as Body, key)));
  }

  /** ‎{ assetIds, set }‎ — تعديل جماعي لإعدادات «قيمة»، وتعديل فردي لحقول الأصل نفسها. */
  async patchAssets(projectId: string, ctx: MvAccessContext, raw: unknown) {
    const body = asBody(raw);
    rejectUnknownKeys(body, ["assetIds", "set"]);
    const set = asBody(body.set);
    rejectUnknownKeys(set, [...TAQEEM_ASSET_OWN_FIELDS, ...TAQEEM_ASSET_CORE_FIELDS]);
    const sent = body.assetIds;
    if (
      !Array.isArray(sent) || !sent.length || sent.length > MAX_ASSET_IDS ||
      !sent.every((id) => typeof id === "string" && ObjectId.isValid(id))
    ) {
      throw new BadRequestException("حدد أصلًا واحدًا على الأقل.");
    }
    const ids = [...new Set(sent as string[])];
    const core = TaqeemService.touchesCoreFields(body);
    const own = this.ownFieldsUpdate(set);
    if (!own && !core) throw new BadRequestException("لا توجد حقول للتعديل.");
    if (core && ids.length > 1) throw new BadRequestException("بيانات الأصل نفسها تُعدَّل لأصل واحد في كل مرة.");

    const project = await this.mv.loadTaqeemProject(projectId, ctx);
    const assets = (await getMongoDb()).collection<AssetDoc>(ASSETS_COLLECTION);
    const filter = {
      _id: { $in: ids.map((id) => new ObjectId(id)) },
      projectId: project._id,
      isAssetFolder: true,
    } as Filter<AssetDoc>;
    if ((await assets.countDocuments(filter)) !== ids.length) {
      throw new NotFoundException("أحد الأصول المحددة غير موجود في هذا المشروع. حدّث الصفحة وحاول مرة أخرى.");
    }
    this.forgetInFlight(project._id);
    if (core) await this.patchCoreFields(project, ids[0]!, ctx, set);
    if (own) await assets.updateMany(filter, own as UpdateFilter<AssetDoc>);
    this.forgetInFlight(project._id);
    return this.getScreen(projectId, ctx, new Set(ids));
  }

  private ownFieldsUpdate(set: Body): Record<string, Body> | null {
    const $set: Body = {};
    const $unset: Body = {};
    this.listField(set, "sector", isTaqeemSector, $set, $unset);
    this.listField(set, "siteScope", isTaqeemSiteScope, $set, $unset);
    for (const key of ["brandUnavailable", "modelUnavailable"] as const) {
      if (!has(set, key)) continue;
      if (typeof set[key] !== "boolean") throw new BadRequestException(`قيمة ${key} غير صالحة.`);
      if (set[key]) $set[`taqeem.${key}`] = true;
      else $unset[`taqeem.${key}`] = "";
    }
    if (has(set, "excluded")) {
      if (typeof set.excluded !== "boolean") throw new BadRequestException("قيمة الاستبعاد غير صالحة.");
      if (set.excluded) {
        const reason = has(set, "excludeReason") ? textField(set, "excludeReason", 500) : null;
        if (!reason) throw new BadRequestException("اكتب سبب استبعاد الأصل.");
        $set["taqeem.excluded"] = true;
        $set["taqeem.excludeReason"] = reason;
      } else {
        $unset["taqeem.excluded"] = "";
        $unset["taqeem.excludeReason"] = "";
      }
    } else if (has(set, "excludeReason")) {
      throw new BadRequestException("سبب الاستبعاد يُرسل مع الاستبعاد نفسه.");
    }
    return updateOf($set, $unset);
  }

  /**
   * يعدّل حقول الأصل الأصلية من نفس مسار تبويب الأصول (‎patchSubProject‎)، ثم الحقول المقابلة داخل
   * ‎valuation.x.specs‎ بـ ‎$set‎ محدد — فيظهر التعديل في «تقييم الأصول» دون المساس ببقية التقييم.
   */
  private async patchCoreFields(project: LoadedProject, assetId: string, ctx: MvAccessContext, set: Body) {
    const root: Body = {};
    const specs: Record<string, string> = {};
    if (has(set, "name")) {
      const name = textField(set, "name", 200);
      if (!name) throw new BadRequestException("اسم الأصل مطلوب.");
      root.name = name;
    }
    if (has(set, "description")) root.writtenDescription = textField(set, "description", 4000) ?? "";
    if (has(set, "manufacturer")) {
      const maker = textField(set, "manufacturer", 200);
      root.brand = maker;
      specs.maker = maker ?? "";
    }
    if (has(set, "model")) {
      const model = textField(set, "model", 200);
      root.model = model;
      specs.model = model ?? "";
    }
    if (has(set, "year")) {
      const input = textField(set, "year", 20);
      const year = cleanYear(input);
      const digits = String(input ?? "").replace(/[^\d٠-٩۰-۹]/g, "").length;
      if (input && (year.length !== 4 || digits !== 4)) {
        throw new BadRequestException("سنة الصنع أربعة أرقام، مثل 2021.");
      }
      root.manufactureYear = year || null;
      specs.year = year;
    }
    if (has(set, "origin")) specs.origin = textField(set, "origin", 160) ?? "";
    if (has(set, "location")) {
      const location = textField(set, "location", 160);
      root.asset_location = location;
      specs.loc = location ?? "";
    }
    if (has(set, "condition")) {
      const value = textField(set, "condition", 60);
      const { conditions } = normalizeValuationConfig(project.assetValuationSettings);
      const condition = value ? sparkConditionFor(value, conditions) : null;
      if (value && !condition) throw new BadRequestException("الحالة ليست من قائمة منصة قيمة.");
      root.condition = condition;
    }

    if (Object.keys(root).length) {
      await this.mv.patchSubProject(project._id.toString(), assetId, ctx, root as never);
    }
    if (!Object.keys(specs).length) return;
    await this.saveSpecs(project._id, assetId, specs);
  }

  private async saveSpecs(projectId: ObjectId, assetId: string, specs: Record<string, string>) {
    const assets = (await getMongoDb()).collection<AssetDoc>(ASSETS_COLLECTION);
    const save = async (guard: Body, $set: Body) => {
      const saved = await assets.updateOne(
        { _id: new ObjectId(assetId), projectId, ...guard } as Filter<AssetDoc>,
        { $set: { ...$set, updatedAt: new Date() } } as unknown as UpdateFilter<AssetDoc>,
      );
      return saved.matchedCount > 0;
    };
    const dotted = Object.fromEntries(
      Object.entries(specs).map(([key, value]) => [`valuation.x.specs.${key}`, value]),
    );
    if (await save({ "valuation.x.specs": { $type: "object" } }, dotted)) return;
    // أصل لم يُفتح في «تقييم الأصول» بعد: بقية الحقول تُقرأ من جذر الأصل، وبلد المنشأ مكانه ‎specs‎ فقط.
    if (!specs.origin) return;
    const origin = { origin: specs.origin };
    if (await save({ "valuation.x": { $type: "object" } }, { "valuation.x.specs": origin })) return;
    await save({ valuation: null }, { valuation: { v: 1, x: { specs: origin } } });
  }

  /* ───────── الاستعداد ───────── */

  async markReady(projectId: string, ctx: MvAccessContext, raw: unknown) {
    const body = raw == null ? {} : asBody(raw);
    const evaluation = await this.evaluate(projectId, ctx);
    await this.saveLastCheck(evaluation);
    const { project, result } = evaluation;
    if (!result.eligible) {
      const blockers = result.package.issues.filter((issue) => issue.level === "blocker");
      const more = blockers.length > 1 ? ` (و${blockers.length - 1} بنود أخرى غير مكتملة)` : "";
      throw conflict("not_eligible", `لا يمكن اعتماد الاستعداد: ${blockers[0]!.message}${more}`, {
        issues: blockers.slice(0, 100),
      });
    }
    this.assertSameContent(body.contentHash, result.package.contentHash);
    const saved = await this.updateProject(project._id, {
      $set: { "taqeem.ready": { contentHash: result.package.contentHash, at: new Date(), by: ctx.userId } },
    });
    if (!saved) throw new NotFoundException("Project not found");
    return this.getScreen(projectId, ctx);
  }

  async cancelReady(projectId: string, ctx: MvAccessContext) {
    const project = await this.mv.loadTaqeemProject(projectId, ctx);
    await this.updateProject(project._id, { $unset: { "taqeem.ready": "" } });
    return this.getScreen(projectId, ctx);
  }

  /** إن أرسل العميل البصمة التي يراها، لا يُعتمد محتوى مختلف عنها. */
  private assertSameContent(sent: unknown, current: string) {
    if (sent !== undefined && sent !== null && sent !== current) {
      throw conflict("content_changed", "تغيّرت بيانات المشروع منذ عرضها. راجعها ثم حاول مرة أخرى.", {
        contentHash: current,
      });
    }
  }

  /* ───────── الإكسيل ───────── */

  async excel(projectId: string, ctx: MvAccessContext, type: string | undefined) {
    if (type !== "assets" && type !== "full") {
      throw new BadRequestException("نوع الملف يجب أن يكون assets أو full.");
    }
    const { project, result } = await this.evaluateShared(projectId, ctx);
    const fileName = taqeemExcelFileName(result.package.report.reportNumber, project._id.toString(), type);
    if (type === "full") return { fileName, buffer: await timed("excel.build", () => buildTaqeemFullWorkbook(result, new Date())) };
    const blockers = result.package.issues.filter((issue) => issue.level === "blocker" && issue.stage === 2);
    if (blockers.length) {
      throw conflict("assets_incomplete", `لا يمكن تصدير ملف أصول قيمة قبل إكمال الأصول: ${blockers[0]!.message}`, {
        issues: blockers.slice(0, 100),
      });
    }
    return { fileName, buffer: await timed("excel.build", () => buildTaqeemAssetsWorkbook(result.package.assets)) };
  }

  /* ───────── ملف التقرير ───────── */

  /** الرفع على أجزاء (‎taqeem-report-pdf-uploads.service.ts‎): نفس فحص الوصول للمشروع قبل قبول أي جزء. */
  async assertReportPdfAccess(projectId: string, ctx: MvAccessContext): Promise<void> {
    await this.mv.loadTaqeemProject(projectId, ctx);
  }

  async approveReportPdf(
    projectId: string,
    ctx: MvAccessContext,
    file: Express.Multer.File | undefined,
    raw: unknown,
  ) {
    const body = (raw && typeof raw === "object" ? raw : {}) as Body;
    const { project, result } = await this.evaluate(projectId, ctx);
    // وضع «المسودة» لا يمنع الاعتماد: الملف يحمل علامة «مسودة» المائية بنفسه.
    if (!file?.buffer?.length) throw new BadRequestException("اختر ملف PDF للتقرير.");
    await this.assertPdf(file.buffer);
    await this.assertGeneratedFromCurrentData(project, reportPdfAgeMs(body));

    const [stored] = await this.mv.uploadProjectFiles(
      projectId,
      [{ ...file, originalname: file.originalname || "report.pdf", mimetype: "application/pdf" }],
      ctx,
      undefined,
      { scope: TAQEEM_REPORT_PDF_SCOPE, preferDigitalOcean: true },
    );
    await this.updateProject(project._id, {
      $set: {
        "taqeem.reportPdf": {
          fileId: stored!._id,
          name: stored!.name,
          size: file.buffer.length,
          sha256: createHash("sha256").update(file.buffer).digest("hex"),
          contentHash: result.package.contentHash,
          at: new Date(),
          by: ctx.userId,
        },
      },
    });
    // النسخة السابقة لم تعد مرجعًا لأي شيء: تُحذف من التخزين بعد حفظ الجديدة فقط (إن فشل الحذف تبقى، ولا يفشل الاعتماد).
    const previousFileId = project.taqeem?.reportPdf?.fileId;
    if (previousFileId && previousFileId !== String(stored!._id)) {
      await this.mv.deleteTaqeemReportPdfFile(project._id, previousFileId, TAQEEM_REPORT_PDF_SCOPE).catch(() => 0);
    }
    return this.getScreen(projectId, ctx);
  }

  private async assertPdf(buffer: Buffer): Promise<void> {
    const invalid = () => new BadRequestException("الملف ليس PDF صالحًا.");
    if (buffer.subarray(0, 5).toString("latin1") !== "%PDF-") throw invalid();
    let pages = 0;
    try {
      pages = (await PDFDocument.load(buffer, { ignoreEncryption: true, updateMetadata: false })).getPageCount();
    } catch {
      throw invalid();
    }
    if (pages < 1) throw invalid();
  }

  /**
   * النسخة الناتجة من التصدير تصل مع عمرها (منذ إنشائها في المتصفح). إن تغيّر المشروع أو أصوله، أو إعدادات
   * تقرير الشركة أو المفوّضون بالتوقيع (‎reportSettingsUpdatedAt‎)، بعدها فالملف لا يطابق البيانات الحالية ولا يُعتمد لها.
   */
  private async assertGeneratedFromCurrentData(project: LoadedProject, ageMs: number) {
    if (!Number.isFinite(ageMs) || ageMs < 0) throw new BadRequestException("عمر الملف غير صالح.");
    const db = await getMongoDb();
    const companyId =
      project.companyId instanceof ObjectId
        ? project.companyId
        : ObjectId.isValid(String(project.companyId ?? "")) ? new ObjectId(String(project.companyId)) : null;
    const [lastAsset, company] = await Promise.all([
      db
        .collection<AssetDoc>(ASSETS_COLLECTION)
        .find({ projectId: project._id, isAssetFolder: true } as Filter<AssetDoc>, { projection: { updatedAt: 1 } })
        .sort({ updatedAt: -1 })
        .limit(1)
        .next(),
      companyId
        ? getAuthCollections(db).companies.findOne({ _id: companyId }, { projection: { reportSettingsUpdatedAt: 1 } })
        : null,
    ]);
    const time = (value: unknown) => new Date((value as Date | undefined) ?? 0).getTime() || 0;
    if (
      Math.max(time(project.updatedAt), time(lastAsset?.updatedAt), time(company?.reportSettingsUpdatedAt)) >
      Date.now() - ageMs
    ) {
      throw conflict("report_outdated", "تغيّرت بيانات المشروع أو إعدادات التقرير بعد إنشاء هذا الملف. أنشئ التقرير من جديد ثم اعتمده.");
    }
  }

  async downloadReportPdf(projectId: string, ctx: MvAccessContext) {
    const opened = await timed("pdf.open", () => this.mv.openTaqeemReportPdf(projectId, ctx));
    if (!opened) throw new NotFoundException("لا توجد نسخة PDF معتمدة لهذا المشروع.");
    return { stream: opened.stream, name: opened.pdf.name, sha256: opened.pdf.sha256 };
  }

  /* ───────── نتيجة الرفع من التطبيق الخارجي ───────── */

  async patchSubmission(projectId: string, ctx: MvAccessContext, raw: unknown) {
    const body = asBody(raw);
    rejectUnknownKeys(body, ["status", "contentHash", "taqeemReportId", "error", "confirmReupload"]);
    const status = body.status as TaqeemSubmissionStatus;
    if (!TAQEEM_SUBMISSION_STATUSES.includes(status)) {
      throw new BadRequestException("status يجب أن يكون uploading أو draft_created أو failed.");
    }
    if (typeof body.contentHash !== "string" || !/^[a-f0-9]{64}$/.test(body.contentHash)) {
      throw new BadRequestException("contentHash مطلوب.");
    }
    const contentHash = body.contentHash;
    const evaluation = await this.evaluate(projectId, ctx);
    const { project, result } = evaluation;
    const previous = project.taqeem?.submission;
    const current = result.package.contentHash;
    const sameContent = previous?.contentHash === contentHash;
    // نتيجة رفع بدأ فعلًا تُقبل ببصمة ذلك الرفع حتى لو تغيّر المشروع أثناءه، وإلا ضاع رقم المسودة المنشأة.
    const closesRunningUpload = status !== "uploading" && previous?.status === "uploading" && sameContent;
    if (!closesRunningUpload) this.assertSameContent(contentHash, current);

    if (status === "uploading") {
      if (!result.eligible || project.taqeem?.ready?.contentHash !== current) {
        throw conflict("not_ready", "المشروع غير معتمد «مستعد للرفع» بمحتواه الحالي.");
      }
      if (sameContent && body.confirmReupload !== true) {
        if (previous?.taqeemReportId) {
          throw conflict(
            "already_submitted",
            "لهذا المشروع مسودة في منصة قيمة بنفس المحتوى. أرسل confirmReupload لتأكيد رفع جديد.",
            { taqeemReportId: previous.taqeemReportId },
          );
        }
        if (previous?.status === "uploading") {
          throw conflict(
            "upload_in_progress",
            "يوجد رفع جارٍ لنفس المحتوى. أرسل confirmReupload إن كان قد توقف.",
            { startedAt: new Date(previous.at).toISOString() },
          );
        }
      }
    }
    let taqeemReportId = has(body, "taqeemReportId") ? textField(body, "taqeemReportId", 120) : null;
    if (status === "draft_created" && !taqeemReportId) throw new BadRequestException("taqeemReportId مطلوب.");
    // رقم المسودة السابقة لنفس المحتوى يبقى محفوظًا، فلا يسمح فشلٌ لاحق بتكرار الرفع بلا تأكيد.
    if (!taqeemReportId && sameContent) taqeemReportId = previous?.taqeemReportId ?? null;
    const error = status === "failed" && has(body, "error") ? textField(body, "error", 1000) : null;

    const saved = await timed("submission.save", () => this.updateProject(
      project._id,
      {
        $set: {
          "taqeem.submission": {
            status,
            contentHash,
            ...(taqeemReportId ? { taqeemReportId } : {}),
            ...(error ? { error } : {}),
            at: new Date(),
            by: ctx.userId,
          },
        },
      },
      // جهازان يبدآن الرفع معًا: يُقبل الأول فقط.
      previous
        ? { "taqeem.submission.at": previous.at, "taqeem.submission.status": previous.status }
        : { "taqeem.submission": null },
    ));
    if (!saved) throw conflict("submission_changed", "تغيّرت حالة الرفع من جهاز آخر. أعد قراءة المشروع.");
    // الرد من وثيقة المشروع بعد الحفظ (حالة الرفع الجديدة) مع نفس الأصول والفريق: لا تُقرأ الأصول ثانية.
    const next = (await timed("submission.reload", () => this.rebuildWithCurrentProject(evaluation, projectId, ctx)))
      .result.package;
    return {
      schemaVersion: TAQEEM_SCHEMA_VERSION,
      status: next.status,
      contentHash: next.contentHash,
      submission: next.submission,
    };
  }

  /** يعيد بناء الحزمة من وثيقة المشروع الحالية مع أصول التقييم السابق وفريقه (ما لم يتغير ملف PDF). */
  private async rebuildWithCurrentProject(
    previous: Evaluation,
    projectId: string,
    ctx: MvAccessContext,
  ): Promise<Evaluation> {
    const project = await timed("loadProject", () => this.mv.loadTaqeemProject(projectId, ctx));
    const samePdf = project.taqeem?.reportPdf?.fileId === previous.project.taqeem?.reportPdf?.fileId;
    const reportPdfAvailable = samePdf ? previous.inputs.reportPdfAvailable : await this.reportPdfExists(project);
    return this.buildEvaluation(project, { ...previous.inputs, reportPdfAvailable });
  }

  /* ───────── قائمة المشاريع للتطبيق الخارجي ───────── */

  async listProjects(ctx: MvAccessContext, query: { scope?: string; page?: string; limit?: string; q?: string }) {
    const scope = query.scope ?? "ready";
    if (scope !== "ready" && scope !== "all") throw new BadRequestException("scope يجب أن يكون ready أو all.");
    const page = Math.max(1, Math.floor(Number(query.page)) || 1);
    const limit = Math.min(50, Math.max(1, Math.floor(Number(query.limit)) || 20));
    const conditions: unknown[] = [this.mv.taqeemProjectsFilter(ctx)];
    if (scope === "ready") conditions.push({ "taqeem.ready": { $type: "object" } });
    const q = String(query.q ?? "").trim().slice(0, 120);
    if (q) {
      const pattern = { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" };
      conditions.push({
        $or: [
          { name: pattern },
          { referenceNumber: pattern },
          { "reportData.reportReference": pattern },
          { "reportData.clientName": pattern },
        ],
      });
    }
    const filter = { $and: conditions } as Filter<MvProjectDoc>;
    const collection = (await getMongoDb()).collection<MvProjectDoc>(MV_PROJECTS_COLLECTION);
    const [total, rows] = await Promise.all([
      collection.countDocuments(filter),
      collection
        .find(filter)
        .project<LoadedProject>({
          name: 1, companyId: 1, referenceNumber: 1, taqeem: 1,
          "reportData.clientName": 1, "reportData.reportReference": 1,
        })
        .sort(scope === "ready" ? { "taqeem.ready.at": -1, _id: -1 } : { createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .toArray(),
    ]);

    // القائمة للقراءة فقط في النطاقين: تعرض آخر فحص محفوظ (‎taqeem.lastCheck‎) دون تقييم الأصول ولا كتابة.
    // الفحص من البيانات الحالية يحدث عند فتح المشروع (الشاشة، الحزمة، الإكسيل، الاعتماد، الرفع).
    const items = rows.map((row) => {
      const taqeem = row.taqeem ?? null;
      const reportNumber = taqeemReportNumber(row.reportData?.reportReference, row.referenceNumber);
      const summary = taqeemListSummary(taqeem);
      return {
        id: row._id.toString(),
        referenceNumber: row.referenceNumber ?? null,
        /** رقم التقرير الذي يُرفع إلى قيمة (رقم التقرير في بيانات التقرير، ثم رقم المشروع). */
        reportNumber,
        name: row.name,
        clientName: row.reportData?.clientName?.trim() || null,
        /** ‎null‎: لم يُفحص المشروع بعد. */
        status: summary?.status ?? null,
        contentHash: taqeem?.lastCheck?.contentHash ?? null,
        assetCount: summary?.assetCount ?? null,
        total: summary?.total ?? null,
        blockerCount: summary?.blockerCount ?? null,
        checkedAt: summary?.checkedAt ?? null,
        readyAt: summary?.readyAt ?? null,
        taqeemReportId: summary?.taqeemReportId ?? null,
      };
    });
    return { schemaVersion: TAQEEM_SCHEMA_VERSION, scope, page, limit, total, items };
  }
}
