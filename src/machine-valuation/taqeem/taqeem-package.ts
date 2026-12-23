import { createHash } from "node:crypto";
import type { MvProjectTaqeem } from "../types";
import type { AssetTaqeemFields } from "@/assets/types";
import {
  approximateTaqeemCondition,
  guessTaqeemSector,
  literalTaqeemCondition,
  type TaqeemConditionGuess,
  type TaqeemSectorGuess,
} from "./taqeem-approximation";
import {
  compactText,
  isTaqeemSector,
  isTaqeemSiteScope,
  mapBasis,
  mapCondition,
  mapPremise,
  mapPurpose,
  mapReportType,
  mapValuationMethod,
  suggestParticipants,
  TAQEEM_ROLE_APPROVAL,
  TAQEEM_ROLES,
  TAQEEM_UNAVAILABLE,
  type TaqeemParticipantSetting,
  type TaqeemTeamMember,
} from "./taqeem-mapping";
import {
  applySharedCostShape,
  assetValue,
  isValuationDone,
  normalizeValuationConfig,
  r2,
  typeOf,
  valuationState,
  type ValuationAssetSource,
  type ValuationState,
} from "./taqeem-valuation";

/**
 * يبني «حزمة قيمة» من بيانات المشروع ويفحص نواقصها. دالة نقية: لا قاعدة بيانات ولا وقت داخلي،
 * فالنتيجة نفسها تُستخدم في الشاشة والإكسيل والـ API والاعتماد.
 */

export const TAQEEM_SCHEMA_VERSION = 1;
/** فرق التقريب المسموح بين القيمة النهائية ومجموع الأصول (ريال). */
export const TAQEEM_SUM_TOLERANCE = 1;

export type TaqeemStatus =
  | "incomplete"
  | "eligible"
  | "ready"
  | "outdated"
  | "uploading"
  | "submitted"
  | "failed";

export interface TaqeemIssue {
  code: string;
  level: "blocker" | "warning";
  /** مرحلة «قيمة»: 1 بيانات التقرير، 2 الأصول، 4 ملف PDF. */
  stage: 1 | 2 | 4;
  assetId?: string;
  field: string;
  message: string;
  /** قيم الرسالة نفسها لترجمتها في الواجهة. */
  params?: Record<string, string | number>;
}

export interface TaqeemReport {
  reportNumber: string | null;
  reportType: string | null;
  clientName: string | null;
  purpose: string | null;
  basis: string | null;
  premise: string | null;
  inspectionDate: string | null;
  valuationDate: string | null;
  issueDate: string | null;
  overallDescription: string | null;
}

export interface TaqeemParticipant {
  memberId: string;
  name: string | null;
  membershipNo: string | null;
  roles: string[];
  percentage: number;
}

export interface TaqeemAssetRow {
  assetId: string;
  no: number;
  name: string | null;
  sector: string | null;
  partialDescription: string | null;
  siteScope: string | null;
  manufacturer: string | null;
  model: string | null;
  year: number | null;
  origin: string | null;
  location: string | null;
  condition: string | null;
  approach: string | null;
  method: string | null;
  unitValue: number | null;
  quantity: number;
  value: number | null;
  weight: 1;
  finalOpinion: number | null;
}

/** ما تحتاجه شاشة الجاهزية لكل أصل فوق صف الحزمة: الإعدادات الخام وقيم سبارك المعروضة. */
export type TaqeemSectorSource = "asset" | "project" | "guess" | null;

export interface TaqeemAssetDetails {
  assetId: string;
  /** معرّف الأصل في مسارات ‎/subprojects‎ وصفحات المشروع. */
  subProjectId: string;
  excluded: boolean;
  excludeReason: string | null;
  sector: string | null;
  siteScope: string | null;
  /**
   * نوع أصل مقارب من بيانات الأصل نفسه، ‎null‎ إن لم يقترب من شيء أو كان للأصل نوعه. يُحسب حتى مع وجود
   * نوع افتراضي للمشروع ليُعرض اقتراحًا، ولا يُرفع إلا إن لم يوجد نوع للأصل ولا للمشروع. لا يُحفظ في الأصل.
   */
  sectorGuess: TaqeemSectorGuess | null;
  /** مصدر النوع الذي سيُرفع فعلًا: الأصل، ثم النوع الافتراضي للمشروع، ثم المقارب؛ ‎null‎ إن لم يوجد. */
  sectorSource: TaqeemSectorSource;
  /** حالة «قيمة» المقاربة لحالة الأصل التي لا مقابل حرفيًا لها. لا تُحفظ في الأصل. */
  conditionGuess: TaqeemConditionGuess | null;
  brandUnavailable: boolean;
  modelUnavailable: boolean;
  isPresent: boolean | null;
  done: boolean;
  spark: {
    name: string;
    description: string;
    brand: string;
    model: string;
    year: string;
    origin: string;
    location: string;
    condition: string;
    quantity: number;
  };
}

export interface TaqeemReportField {
  field: keyof TaqeemReport;
  spark: string;
  taqeem: string | null;
  status: "ok" | "missing" | "unmapped" | "invalid";
}

export interface TaqeemPackageAssetInput extends ValuationAssetSource {
  assetId: string;
  subProjectId: string;
  name: string;
  condition?: unknown;
  isPresent?: unknown;
  taqeem?: AssetTaqeemFields | null;
}

export interface TaqeemPackageInput {
  project: {
    id: string;
    name: string;
    referenceNumber: string | null;
    /** ‎reportData‎ كما هي مخزنة، قبل تعبئة القيم الافتراضية. */
    reportData: Record<string, unknown> | null;
    assetValuationSettings?: unknown;
    taqeem?: MvProjectTaqeem | null;
  };
  /** الأصول بترتيب صفحة «تقييم الأصول». */
  assets: TaqeemPackageAssetInput[];
  team: TaqeemTeamMember[];
  /** هل ملف ‎reportPdf‎ ما زال موجودًا في ملفات المشروع؟ */
  reportPdfAvailable: boolean;
  currentYear: number;
}

export interface TaqeemPackage {
  schemaVersion: number;
  project: { id: string; referenceNumber: string | null; name: string };
  status: TaqeemStatus;
  contentHash: string;
  report: TaqeemReport;
  participants: TaqeemParticipant[];
  assets: TaqeemAssetRow[];
  totals: { assetCount: number; sum: number; finalValue: number | null };
  reportPdf: { available: boolean; name: string | null; url: string | null };
  issues: TaqeemIssue[];
  submission: {
    status: string;
    taqeemReportId: string | null;
    contentHash: string;
    error: string | null;
    at: string;
  } | null;
}

export interface TaqeemBuildResult {
  package: TaqeemPackage;
  reportFields: TaqeemReportField[];
  assetDetails: TaqeemAssetDetails[];
  /** الأصول المستبعدة يدويًا، بنفس شكل صفوف الحزمة وبلا رقم (0). */
  excludedAssets: TaqeemAssetRow[];
  participantsSaved: boolean;
  suggestedParticipants: TaqeemParticipantSetting[];
  blockerCount: number;
  warningCount: number;
  eligible: boolean;
}

const DEFAULT_SUBJECT_DESCRIPTION = compactText("الات ومعدات واجهزة متنوعه");

function cleanText(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  return String(value).replace(/\u0000/g, "").replace(/\s+/g, " ").trim();
}

function orNull(value: string): string | null {
  return value || null;
}

/** ‎yyyy-mm-dd‎ لتاريخ حقيقي، أو ‎null‎. */
export function isoDate(value: unknown): string | null {
  const text = cleanText(value);
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|T)/);
  if (!match) return null;
  const date = new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return null;
  const iso = date.toISOString().slice(0, 10);
  return iso === `${match[1]}-${match[2]}-${match[3]}` ? iso : null;
}

function finiteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(String(value).replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}

const amountFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
export const formatAmount = (value: number): string => amountFormat.format(value);

/** ‎JSON‎ بمفاتيح مرتبة: نفس البيانات تعطي نفس النص مهما اختلف ترتيب مفاتيحها. */
export function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, entry) =>
    entry && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(
          Object.entries(entry as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : entry,
  );
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/* ───────── بيانات التقرير ───────── */

const REPORT_FIELD_LABELS: Record<keyof TaqeemReport, string> = {
  reportNumber: "رقم التقرير",
  reportType: "نوع التقرير",
  clientName: "اسم العميل",
  purpose: "الغرض من التقييم",
  basis: "أساس القيمة",
  premise: "فرضية القيمة",
  inspectionDate: "تاريخ المعاينة",
  valuationDate: "تاريخ التقييم",
  issueDate: "تاريخ إصدار التقرير",
  overallDescription: "الوصف الكلي للأصول",
};

/** رقم التقرير الذي يُرفع إلى قيمة: «رقم التقرير» في بيانات التقرير، ثم رقم المشروع. */
export function taqeemReportNumber(reportReference: unknown, referenceNumber: unknown): string | null {
  return cleanText(reportReference) || cleanText(referenceNumber) || null;
}

function reportFieldsOf(input: TaqeemPackageInput["project"]): TaqeemReportField[] {
  const data = input.reportData ?? {};
  const plain = (field: keyof TaqeemReport, raw: unknown): TaqeemReportField => {
    const text = cleanText(raw);
    return { field, spark: text, taqeem: orNull(text), status: text ? "ok" : "missing" };
  };
  const mapped = (
    field: keyof TaqeemReport,
    raw: unknown,
    map: (value: unknown) => string | null,
  ): TaqeemReportField => {
    const text = cleanText(raw);
    const taqeem = text ? map(text) : null;
    return { field, spark: text, taqeem, status: !text ? "missing" : taqeem ? "ok" : "unmapped" };
  };
  const date = (field: keyof TaqeemReport, raw: unknown): TaqeemReportField => {
    const text = cleanText(raw);
    const taqeem = isoDate(text);
    return { field, spark: text, taqeem, status: !text ? "missing" : taqeem ? "ok" : "invalid" };
  };
  return [
    plain("reportNumber", taqeemReportNumber(data.reportReference, input.referenceNumber) ?? ""),
    mapped("reportType", data.reportTypeLabel, mapReportType),
    plain("clientName", data.clientName),
    mapped("purpose", data.valuationPurpose, mapPurpose),
    mapped("basis", data.valuationBasis, mapBasis),
    mapped("premise", data.valuePremise, mapPremise),
    date("inspectionDate", data.inspectionDate),
    date("valuationDate", data.valuationDate),
    date("issueDate", data.reportIssueDate),
    plain("overallDescription", data.assetSubjectDescription),
  ];
}

/* ───────── الأصول ───────── */

/** الوصف + الرقم التسلسلي + القدرة + العداد + الكمية إن زادت عن 1 (من غير تكرار ما في الوصف). */
function partialDescription(state: ValuationState): string | null {
  const description = cleanText(state.desc);
  const parts: string[] = [];
  const add = (value: string, text: string) => {
    if (value && !compactText(description).includes(compactText(value))) parts.push(text);
  };
  const spec = (id: string) => cleanText(state.specs[id]);
  const serial = spec("serial");
  add(serial, `الرقم التسلسلي ${serial}`);
  const power = spec("power");
  add(power, /^[\d٠-٩.,٬\s]+$/.test(power) ? `القدرة ${power}` : power);
  const odometer = spec("odo");
  add(odometer, /^[\d٠-٩.,٬\s]+$/.test(odometer) ? `العداد ${odometer} كم` : `العداد ${odometer}`);
  const hours = spec("hrs");
  add(hours, `عداد الساعات ${hours}`);
  if (state.qty > 1) parts.push(`الكمية ${state.qty}`);
  return orNull([description, ...parts].filter(Boolean).join("، "));
}

function unavailableOr(value: string, unavailable: boolean): string | null {
  // «غير محدد» المكتوبة يدويًا لا تُقبل بديلًا إلا بعد أن يفعّلها المستخدم صراحة.
  const actual = compactText(value) === compactText(TAQEEM_UNAVAILABLE) ? "" : value;
  return actual || (unavailable ? TAQEEM_UNAVAILABLE : null);
}

export function buildTaqeemPackage(input: TaqeemPackageInput): TaqeemBuildResult {
  const { project, team } = input;
  const taqeem = project.taqeem ?? {};
  const issues: TaqeemIssue[] = [];
  const add = (
    level: TaqeemIssue["level"],
    stage: TaqeemIssue["stage"],
    code: string,
    field: string,
    message: string,
    params?: TaqeemIssue["params"],
    assetId?: string,
  ) => {
    issues.push({ code, level, stage, ...(assetId ? { assetId } : {}), field, message, ...(params ? { params } : {}) });
  };

  /* بيانات التقرير */
  const reportFields = reportFieldsOf(project);
  const report = Object.fromEntries(reportFields.map((row) => [row.field, row.taqeem])) as unknown as TaqeemReport;
  for (const row of reportFields) {
    const label = REPORT_FIELD_LABELS[row.field];
    if (row.status === "missing") {
      add("blocker", 1, "report_field_missing", row.field, `${label}: مطلوب`);
    } else if (row.status === "unmapped") {
      add("blocker", 1, "report_value_unmapped", row.field,
        `${label}: القيمة «${row.spark}» ليس لها مقابل في منصة قيمة`, { value: row.spark });
    } else if (row.status === "invalid") {
      add("blocker", 1, "report_date_invalid", row.field,
        `${label}: التاريخ «${row.spark}» غير صالح`, { value: row.spark });
    }
  }
  if (report.overallDescription && compactText(report.overallDescription) === DEFAULT_SUBJECT_DESCRIPTION) {
    add("warning", 1, "overall_description_default", "overallDescription",
      "الوصف الكلي للأصول هو النص الافتراضي، راجعه قبل الرفع");
  }
  if (report.issueDate && report.valuationDate && report.issueDate < report.valuationDate) {
    add("warning", 1, "issue_before_valuation", "issueDate",
      `تاريخ إصدار التقرير ${report.issueDate} قبل تاريخ التقييم ${report.valuationDate}`,
      { issueDate: report.issueDate, valuationDate: report.valuationDate });
  }

  /* المشاركون */
  const memberById = new Map(team.map((member) => [member.memberId, member]));
  const savedParticipants = Array.isArray(taqeem.participants) ? taqeem.participants : [];
  const participantsSaved = savedParticipants.length > 0;
  const participants: TaqeemParticipant[] = savedParticipants.map((row) => {
    const member = memberById.get(row.memberId);
    return {
      memberId: row.memberId,
      name: orNull(cleanText(member?.name)),
      membershipNo: orNull(cleanText(member?.membershipNo)),
      roles: TAQEEM_ROLES.filter((role) => (row.roles ?? []).includes(role)),
      percentage: finiteNumber(row.percentage) ?? 0,
    };
  });
  if (!participantsSaved) {
    add("blocker", 1, "participants_not_saved", "participants", "المشاركون: راجع الأدوار والنسب المقترحة ثم احفظها");
  } else {
    for (const row of participants) {
      const member = memberById.get(row.memberId);
      if (!member) {
        add("blocker", 1, "participant_unknown", "participants",
          "أحد المشاركين المحفوظين لم يعد ضمن معدّي التقرير", { memberId: row.memberId });
        continue;
      }
      const name = row.name ?? "—";
      const params = { name, memberId: row.memberId };
      if (!row.name) add("blocker", 1, "participant_name_missing", "participants", "اسم المشارك مطلوب", params);
      if (!row.membershipNo) {
        add("blocker", 1, "participant_membership_missing", "participants", `${name}: رقم العضوية مطلوب`, params);
      }
      if (!row.roles.length) {
        add("blocker", 1, "participant_without_role", "participants", `${name}: حدد دورًا واحدًا على الأقل`, params);
      }
      if (row.roles.includes(TAQEEM_ROLE_APPROVAL) && !member.isManager) {
        add("blocker", 1, "approval_not_manager", "participants",
          `${name}: دور «${TAQEEM_ROLE_APPROVAL}» لمدير الشركة فقط`, params);
      }
    }
    for (const role of TAQEEM_ROLES) {
      if (!participants.some((row) => row.roles.includes(role))) {
        add("blocker", 1, "role_unassigned", "participants", `الدور «${role}» غير مُسند لأي مشارك`, { role });
      }
    }
    const total = r2(participants.reduce((sum, row) => sum + row.percentage, 0));
    if (total !== 100) {
      add("blocker", 1, "percentage_total", "participants",
        `مجموع نسب المشاركين ${formatAmount(total)}% ويجب أن يكون 100%`, { total });
    }
  }

  /* الأصول */
  const config = normalizeValuationConfig(project.assetValuationSettings);
  const states = input.assets.map((asset) => valuationState(asset, config));
  applySharedCostShape(states, config);
  const valuationYear = report.valuationDate ? Number(report.valuationDate.slice(0, 4)) : input.currentYear;
  const defaultSector = isTaqeemSector(taqeem.defaultSector) ? taqeem.defaultSector : null;
  const defaultSiteScope = isTaqeemSiteScope(taqeem.defaultSiteScope) ? taqeem.defaultSiteScope : null;

  const assets: TaqeemAssetRow[] = [];
  const excludedAssets: TaqeemAssetRow[] = [];
  const assetDetails: TaqeemAssetDetails[] = [];

  input.assets.forEach((asset, index) => {
    const state = states[index]!;
    const own = asset.taqeem ?? {};
    const excludeReason = cleanText(own.excludeReason);
    const excluded = own.excluded === true && excludeReason.length > 0;
    const opinion = assetValue(state, config, valuationYear);
    const method = mapValuationMethod(opinion.method);
    const spec = (id: string) => cleanText(state.specs[id]);
    const rawCondition = cleanText(asset.condition);
    const year = Number(spec("year"));
    const validYear = spec("year").length === 4 && year >= 1800 && year <= input.currentYear + 1;
    const name = cleanText(asset.name);
    const ownSector = isTaqeemSector(own.sector) ? own.sector : null;
    const ownSiteScope = isTaqeemSiteScope(own.siteScope) ? own.siteScope : null;
    const done = isValuationDone(state);
    const valuationType = typeOf(state, config);
    const sectorGuess = ownSector ? null : guessTaqeemSector({
      assetType: spec("atype"),
      name,
      typeName: valuationType.name,
      description: state.desc,
      template: valuationType.tpl,
      category: asset.assetType,
    });
    const sectorSource: TaqeemSectorSource = ownSector ? "asset" : defaultSector ? "project" : sectorGuess ? "guess" : null;
    const exactCondition = mapCondition(rawCondition) ?? literalTaqeemCondition(rawCondition);
    const conditionGuess = exactCondition ? null : approximateTaqeemCondition(rawCondition);

    const row: TaqeemAssetRow = {
      assetId: asset.assetId,
      no: excluded ? 0 : assets.length + 1,
      name: orNull(name),
      sector: ownSector ?? defaultSector ?? sectorGuess?.value ?? null,
      partialDescription: partialDescription(state),
      siteScope: ownSiteScope ?? defaultSiteScope,
      manufacturer: unavailableOr(spec("maker"), own.brandUnavailable === true),
      model: unavailableOr(spec("model"), own.modelUnavailable === true),
      year: validYear ? year : null,
      origin: orNull(spec("origin")),
      location: orNull(spec("loc")),
      condition: exactCondition ?? conditionGuess?.value ?? null,
      approach: method?.approach ?? null,
      method: method?.method ?? null,
      unitValue: opinion.unit,
      quantity: opinion.quantity,
      value: opinion.total,
      weight: 1,
      finalOpinion: opinion.total,
    };
    assetDetails.push({
      assetId: asset.assetId,
      subProjectId: asset.subProjectId,
      excluded,
      excludeReason: orNull(excludeReason),
      sector: ownSector,
      siteScope: ownSiteScope,
      sectorGuess,
      sectorSource,
      conditionGuess,
      brandUnavailable: own.brandUnavailable === true,
      modelUnavailable: own.modelUnavailable === true,
      isPresent: typeof asset.isPresent === "boolean" ? asset.isPresent : null,
      done,
      spark: {
        name,
        description: cleanText(state.desc),
        brand: spec("maker"),
        model: spec("model"),
        year: spec("year"),
        origin: spec("origin"),
        location: spec("loc"),
        condition: rawCondition,
        quantity: state.qty,
      },
    });
    if (excluded) {
      excludedAssets.push(row);
      return;
    }
    assets.push(row);

    const title = `الأصل رقم ${row.no} (${name || "بلا اسم"})`;
    const issue = (
      level: TaqeemIssue["level"],
      code: string,
      field: string,
      text: string,
      params: Record<string, string | number> = {},
    ) => add(level, 2, code, field, `${title}: ${text}`, { no: row.no, name: name || "—", ...params }, asset.assetId);

    if (!row.name) issue("blocker", "asset_name_missing", "name", "اسم الأصل مطلوب");
    if (!row.sector) issue("blocker", "asset_sector_missing", "sector", "نوع الأصل (القطاع) مطلوب");
    else if (sectorSource === "guess" && sectorGuess) {
      issue("warning", "asset_sector_approximated", "sector",
        `نوع الأصل «${sectorGuess.value}» مقارب من «${sectorGuess.from}»، راجعه`,
        { value: sectorGuess.value, from: sectorGuess.from });
    }
    if (!row.siteScope) {
      issue("warning", "asset_site_scope_missing", "siteScope", "داخل أو خارج الموقع غير محدد");
    }
    if (!row.manufacturer) issue("blocker", "asset_manufacturer_missing", "manufacturer", "الشركة المصنعة مطلوبة");
    if (!row.model) issue("blocker", "asset_model_missing", "model", "الطراز مطلوب");
    if (!spec("year")) issue("blocker", "asset_year_missing", "year", "سنة الصنع مطلوبة");
    else if (!validYear) {
      issue("blocker", "asset_year_invalid", "year", `سنة الصنع «${spec("year")}» غير صالحة`, { value: spec("year") });
    }
    if (!rawCondition) issue("blocker", "asset_condition_missing", "condition", "الحالة المادية مطلوبة");
    else if (!row.condition) {
      issue("blocker", "asset_condition_unmapped", "condition",
        `الحالة «${rawCondition}» ليس لها مقابل في منصة قيمة`, { value: rawCondition });
    } else if (conditionGuess) {
      issue("warning", "asset_condition_approximated", "condition",
        `الحالة «${rawCondition}» قُرّبت إلى «${conditionGuess.value}»، راجعها`,
        { value: conditionGuess.value, from: rawCondition });
    }
    if (!method) issue("blocker", "asset_method_missing", "method", "أسلوب التقييم غير محدد");
    else if (opinion.total == null) {
      issue("blocker", "asset_value_missing", "value",
        opinion.method === "market" ? "لا توجد قيمة: اعتمد مقارنًا له سعر" : "لا توجد قيمة: أدخل تكلفة الإحلال",
        { method: opinion.method! });
    } else if (opinion.total <= 0) {
      issue("blocker", "asset_value_not_positive", "value", "القيمة يجب أن تكون أكبر من صفر");
    }
    if (!done) issue("blocker", "asset_valuation_incomplete", "done", "التقييم غير مكتمل");

    if (!row.location) issue("warning", "asset_location_missing", "location", "موقع الأصل فارغ");
    if (!row.origin) issue("warning", "asset_origin_missing", "origin", "بلد المنشأ فارغ");
    if (asset.isPresent === false) issue("warning", "asset_not_present", "isPresent", "الأصل مسجل «غير موجود»");
    /* سنة التقييم الفارغة: صفحة «تقييم الأصول» تأخذ سنة تاريخ التقييم مثل الحزمة تمامًا، فلا اختلاف ينبَّه إليه. */
  });

  if (assets.length === 0) add("blocker", 2, "no_assets", "assets", "لا توجد أصول في المشروع");

  /* القيمة النهائية */
  const sum = r2(assets.reduce((total, row) => total + (row.value ?? 0), 0));
  const finalValue = finiteNumber(project.reportData?.finalValue);
  if (finalValue == null) {
    add("blocker", 1, "final_value_missing", "finalValue", "القيمة النهائية في بيانات التقرير مطلوبة");
  } else if (Math.abs(finalValue - sum) > TAQEEM_SUM_TOLERANCE) {
    add("blocker", 1, "final_value_mismatch", "finalValue",
      `القيمة النهائية ${formatAmount(finalValue)} لا تساوي مجموع الأصول ${formatAmount(sum)}`, { finalValue, sum });
  }

  const contentHash = sha256(stableJson({
    schemaVersion: TAQEEM_SCHEMA_VERSION,
    report: Object.fromEntries(reportFields.map((row) => [row.field, row.taqeem ?? { unmapped: row.spark }])),
    participants,
    assets,
    excluded: excludedAssets.map((row) => row.assetId),
    finalValue,
  }));

  /* ملف التقرير */
  const pdf = taqeem.reportPdf;
  const pdfAvailable = Boolean(pdf && input.reportPdfAvailable);
  if (!pdfAvailable) {
    add("blocker", 4, "report_pdf_missing", "reportPdf", "لا توجد نسخة PDF معتمدة للتقرير");
  } else if (pdf!.contentHash !== contentHash) {
    add("blocker", 4, "report_pdf_outdated", "reportPdf", "بيانات التقرير تغيرت بعد اعتماد ملف PDF، اعتمد نسخة جديدة");
  }

  const blockerCount = issues.filter((issue) => issue.level === "blocker").length;
  const eligible = blockerCount === 0;
  const submission = taqeem.submission ?? null;
  return {
    package: {
      schemaVersion: TAQEEM_SCHEMA_VERSION,
      project: { id: project.id, referenceNumber: project.referenceNumber, name: project.name },
      status: taqeemStatus({ taqeem, contentHash, eligible }),
      contentHash,
      report,
      participants,
      assets,
      totals: { assetCount: assets.length, sum, finalValue },
      reportPdf: {
        available: pdfAvailable,
        name: pdfAvailable ? pdf!.name : null,
        url: pdfAvailable ? `/api/mv/projects/${project.id}/taqeem/report-pdf` : null,
      },
      issues,
      submission: submission
        ? {
            status: submission.status,
            taqeemReportId: submission.taqeemReportId ?? null,
            contentHash: submission.contentHash,
            error: submission.error ?? null,
            at: new Date(submission.at).toISOString(),
          }
        : null,
    },
    reportFields,
    assetDetails,
    excludedAssets,
    participantsSaved,
    suggestedParticipants: suggestParticipants(team),
    blockerCount,
    warningCount: issues.length - blockerCount,
    eligible,
  };
}

/* ───────── الحالة ───────── */

/**
 * حالة المشروع في «قيمة» من الحقول المخزنة وبصمة المحتوى فقط، فتُحسب بنفس القاعدة في الشاشة
 * (بصمة محسوبة الآن) وفي قائمة المشاريع (بصمة آخر فحص).
 */
export function taqeemStatus(input: {
  taqeem: MvProjectTaqeem;
  contentHash: string | null | undefined;
  eligible: boolean;
}): TaqeemStatus {
  const { taqeem, contentHash, eligible } = input;
  const { submission, ready } = taqeem;
  if (contentHash && submission?.contentHash === contentHash) {
    if (submission.status === "draft_created") return "submitted";
    if (submission.status === "uploading") return "uploading";
    if (submission.status === "failed" && ready?.contentHash === contentHash && eligible) return "failed";
  }
  if (ready) return ready.contentHash === contentHash && eligible ? "ready" : "outdated";
  if (submission?.status === "draft_created") return "outdated";
  return eligible ? "eligible" : "incomplete";
}

/** ملخص قائمة المشاريع: من الحقول المخزنة فقط، و‎null‎ لمشروع لم يُفحص بعد. */
export function taqeemListSummary(taqeem: MvProjectTaqeem | null | undefined) {
  if (!taqeem || (!taqeem.lastCheck && !taqeem.ready && !taqeem.submission)) return null;
  const check = taqeem.lastCheck;
  return {
    status: taqeemStatus({ taqeem, contentHash: check?.contentHash, eligible: check?.eligible === true }),
    blockerCount: check?.blockerCount ?? null,
    warningCount: check?.warningCount ?? null,
    assetCount: check?.assetCount ?? null,
    total: check?.total ?? null,
    checkedAt: check?.at ? new Date(check.at).toISOString() : null,
    readyAt: taqeem.ready?.at ? new Date(taqeem.ready.at).toISOString() : null,
    taqeemReportId: taqeem.submission?.taqeemReportId ?? null,
  };
}


