import type { ObjectId, WithId } from "mongodb";

export type UserRole =
  | "user"
  | "super_admin"
  | "company_admin"
  | "department_head"
  | "valuer"
  | "associate_valuer"
  | "accredited_valuer"
  | "data_entry"
  | "reviewer"
  | "inspector";

/** Value Tech product slugs granted to a company (and inherited by its users). */
export type ValueTechProductId =
  | "real-estate-valuation"
  | "machine-valuation"
  | "evaluation-source"
  | "value-tech-app"
  | "asset-inventory"
  | "asset-inspection";

/** صف مقيّم/توقيع افتراضي للشركة (يُعرض في تقارير تقييم الآلات). */
export interface CompanyReportSignatoryRow {
  id: string;
  name: string;
  /** Professional title shown below the report display name. */
  jobTitle?: string;
  /** Kept for backwards compatibility; currently mirrors `jobTitle`. */
  roleLabel: string;
  membershipNo?: string;
  signatureImageDataUrl: string;
  /** `report_only` = معدّ تقرير بدون حساب دخول. */
  memberRole: CompanyMembershipRole | "report_only";
  isCompanyAdmin: boolean;
  /** true عندما يكون السجل معدّاً للتقارير فقط (بدون مستخدم نظام). */
  isReportOnly?: boolean;
  productIds?: ValueTechProductId[];
}

/**
 * معدّ تقرير يُضاف من تاب «المقيمون والتوقيعات» بدون حساب دخول.
 * يُخزَّن على مستند الشركة ولا يظهر في مستخدمي الشركة.
 */
export interface CompanyReportOnlySignatory {
  id: string;
  name: string;
  jobTitle?: string;
  membershipNo?: string;
  signatureImageDataUrl?: string | null;
  productIds?: ValueTechProductId[];
  createdAt: string;
  updatedAt: string;
}

/**
 * قسم نطاق العمل والقيود ضمن قوالب التقرير الافتراضية للشركة.
 * تُستخدم هذه القيم كنصوص افتراضية في صفحات إعداد التقرير عند عدم وجود إدخال خاص بالمشروع.
 */
export interface CompanyReportScopeDefaults {
  /** تفاصيل نطاق العمل الافتراضية (نص متعدد الأسطر). */
  scopeOfWorkDetails?: string;
  /** تعريف/توضيح أساس القيمة. */
  valuationBasisDefinition?: string;
  /** تعريف/توضيح فرضية القيمة (12.0). */
  valuePremiseDefinition?: string;
  /** قيود الاستخدام/التوزيع/النشر. */
  useRestriction?: string;
  /** الاستعانة بأخصائيين خارجيين. */
  externalSpecialistUse?: string;
  /** اعتبارات ESG. */
  esgConsiderations?: string;
  /** مصادر المعلومات والمدخلات الرئيسية. */
  informationSources?: string;
  /**
   * بيان الامتثال لمعايير التقييم الدولية (قسم 3.0). نص ثابت غالباً عبر مشاريع
   * الشركة، يمكن تخصيصه ليعكس الاتفاقيات الموقعة.
   */
  complianceStatement?: string;
  /**
   * إقرار الاستقلالية وعدم تضارب المصالح (قسم 4.0). يحتوي على اسم الشركة
   * تلقائياً عبر استبدال `{companyName}` في وقت العرض.
   */
  independenceStatement?: string;
  /** نص افتراضي للاستخدام المقصود (قسم 10.0). */
  intendedUseStatement?: string;
}

/**
 * قسم الأصل والمنهجية ضمن قوالب التقرير الافتراضية للشركة.
 * (موقع المعاينة ورابطها يبقيان ضمن بيانات المشروع وليس قوالب الشركة.)
 */
export interface CompanyReportMethodologyDefaults {
  /** الوصف العام للأصل محل التقييم (نص افتراضي). */
  assetSubjectDescription?: string;
  /** الوصف التفصيلي للأصول. */
  assetDetailedDescription?: string;
  /** مبررات اختيار المنهجية (قسم 21.0). */
  methodologyRationale?: string;
  /** تفاصيل تطبيق أسلوب التكلفة (قسم 22.0). */
  costApproachDetails?: string;
  /** القيمة المتبقية / التخريدية (قسم 22.1). */
  salvageValueDescription?: string;
  /** الإهلاك المادي وطرق احتسابه (قسم 22.2). */
  physicalDepreciationDescription?: string;
  /** التقادم الوظيفي (قسم 22.3). */
  functionalObsolescenceDescription?: string;
  /** التقادم الاقتصادي (قسم 22.4). */
  economicObsolescenceDescription?: string;
}

/** قسم الافتراضات (عامة وخاصة) ضمن قوالب التقرير الافتراضية للشركة. */
export interface CompanyReportAssumptionsDefaults {
  /** افتراضات عامة (سابقاً «افتراضات مهمة»). */
  generalAssumptions?: string;
  /** افتراضات خاصة. */
  specialAssumptions?: string;
}

export interface CompanyReportCustomSection {
  id: string;
  groupId?: string;
  groupTitle?: string;
  sectionNumber?: string;
  title: string;
  body: string;
}

export interface CompanyReportCustomGroup {
  id: string;
  title: string;
}

export interface CompanyReportSystemTemplate {
  templateId?: string | null;
  outputFormat?: "pdf" | "pptx" | null;
  customTemplates?: CompanyReportSystemTemplateDefinition[];
  companyName?: string;
  headerLine?: string;
  footerText?: string;
  logoPosition?: "right" | "center" | "left";
  showOnAllPages?: boolean;
  dataModelId?: string;
}

export interface CompanyReportSummaryTableField {
  id: string;
  sourceKey: string;
  label: string;
  type?: "text" | "textarea" | "number" | "date";
  /** Own value text for the row; may contain `{{variables}}`. Overrides the field value. */
  valueTemplate?: string;
}

export interface CompanyReportSummaryTable {
  enabled: boolean;
  title?: string;
  labelColumnPct?: number;
  fields: CompanyReportSummaryTableField[];
}

export interface CompanyReportSystemTemplateDefinition {
  id: string;
  name: string;
  description?: string;
  createdAt?: string;
  updatedAt?: string;
  canvasElements?: CompanyReportTemplateCanvasElement[];
  summaryTable?: CompanyReportSummaryTable;
  colors: {
    primary: string;
    secondary: string;
    accent: string;
    coverText: string;
    text: string;
    mutedText: string;
    pageBackground: string;
    headerBackground: string;
    footerBackground: string;
    closingPrimary?: string;
    closingSecondary?: string;
    closingText?: string;
  };
  typography: {
    fontFamily: string;
    headingFontFamily: string;
    baseFontSize: number;
    headingScale: number;
    lineHeight: number;
    fontWeight: number;
    googleFontUrl?: string;
  };
  assets: {
    coverBackgroundImage?: string | null;
    closingBackgroundImage?: string | null;
    portraitPageBackgroundImage?: string | null;
    landscapePageBackgroundImage?: string | null;
    headerImage?: string | null;
    footerImage?: string | null;
  };
  layout: {
    backgroundFit: "cover" | "fill";
    contentAlign: "right" | "center" | "left";
    logoPosition: "right" | "center" | "left";
    pageMarginMm: number;
    headerHeightMm: number;
    footerHeightMm: number;
    coverOverlayOpacity: number;
    borderRadiusPx: number;
    showHeader: boolean;
    showFooter: boolean;
    showLogo: boolean;
    showWatermark: boolean;
    coverColorMode?: "solid" | "gradient";
    coverGradientAngle?: number;
    closingColorMode?: "solid" | "gradient";
    closingGradientAngle?: number;
    closingOverlayOpacity?: number;
  };
}

export interface CompanyReportTemplateCanvasElement {
  id: string;
  name: string;
  page: "cover" | "interior" | "closing";
  kind: "text" | "logo" | "shape" | "image" | "binding";
  binding?: "companyName" | "reportContent" | "footerContent" | "reportTitle" | "clientName" | "commercialRegistration" | "companyManagerName" | "companyManagerMembership" | "reportReference" | "reportDate";
  shapeType?: "rectangle" | "rounded" | "circle" | "pill" | "line" | "triangle" | "diamond" | "hexagon" | "star" | "arrow" | "chevron" | "speech";
  text?: string;
  imageDataUrl?: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  zIndex: number;
  opacity: number;
  color?: string;
  backgroundColor?: string;
  borderColor?: string;
  borderWidth?: number;
  borderRadius?: number;
  fontFamily?: string;
  fontSize?: number;
  fontWeight?: number;
  textAlign?: "right" | "center" | "left";
  locked?: boolean;
  hidden?: boolean;
}

export interface CompanyAiReportTemplateVariable {
  key: string;
  label: string;
  source: string;
  required?: boolean;
}

export interface CompanyAiReportTemplateSection {
  id: string;
  title: string;
  order: number;
  description?: string;
  dynamicVariables?: string[];
}

export interface CompanyAiReportTemplate {
  id: string;
  type: "AI Template";
  name: string;
  sourceFileName?: string;
  createdAt: string;
  updatedAt: string;
  analysisSummary?: string;
  coverImageDataUrl?: string | null;
  pageImageDataUrl?: string | null;
  landscapePageImageDataUrl?: string | null;
  theme?: Record<string, unknown>;
  layout?: Record<string, unknown>;
  sections?: CompanyAiReportTemplateSection[];
  dynamicVariables?: CompanyAiReportTemplateVariable[];
  rules?: string[];
  templateJson?: Record<string, unknown>;
}

export interface CompanyReportWordTemplate {
  reportDataModelId?: string;
  /** Stable id selected by projects; never a GridFS id. */
  id?: string;
  /** Human-readable name shown in template selectors. */
  name?: string;
  fileName?: string;
  fileUrl?: string | null;
  /** معرف ملف GridFS — يضمن توفر القالب على أي سيرفر حتى لو اختفى مجلد uploads */
  gridFsFileId?: string | null;
  uploadedAt?: string;
  sizeBytes?: number;
  bookmarkNames?: string[];
  /** Dashboard-controlled links between the scanned Word variables and system data. */
  variableMappings?: CompanyReportTemplateVariableMapping[];
  /** Variables intentionally left untouched when the template is merged. */
  excludedVariableNames?: string[];
  /** ملف القالب غير موجود في التخزين وقت آخر حفظ: يبقى القالب ويُطلب رفع ملفه من جديد. */
  fileMissing?: boolean;
}

/**
 * قالب PowerPoint النهائي المحفوظ للشركة. يُحفظ الملف نفسه على القرص وGridFS
 * بينما تبقى أسماء المتغيرات بيانات وصفية خفيفة تُستخدم في لوحة الربط.
 */
export interface CompanyReportPptxTemplate {
  reportDataModelId?: string;
  /** Stable id selected by projects; never a GridFS id. */
  id?: string;
  /** Human-readable name shown in template selectors. */
  name?: string;
  fileName?: string;
  fileUrl?: string | null;
  /** معرف ملف GridFS؛ منفصل عن bucket Word حتى لا يستبدل أحد القالبين الآخر. */
  gridFsFileId?: string | null;
  uploadedAt?: string;
  sizeBytes?: number;
  /** أسماء المتغيرات المستخرجة من النصوص في الشرائح، بدون << >> أو « ». */
  variableNames?: string[];
  /** Alias aligned with the existing Word dashboard contract. */
  bookmarkNames?: string[];
  /** Dashboard-controlled links between the scanned PowerPoint variables and system data. */
  variableMappings?: CompanyReportTemplateVariableMapping[];
  /** Variables intentionally left untouched when the template is merged. */
  excludedVariableNames?: string[];
  /** ملف القالب غير موجود في التخزين وقت آخر حفظ: يبقى القالب ويُطلب رفع ملفه من جديد. */
  fileMissing?: boolean;
}

export type CompanyReportTemplateKind = "word" | "pptx";

/** ربط متغير ظاهر في قالب Word أو PowerPoint بمصدر بيانات مرن داخل النظام. */
export interface CompanyReportTemplateVariableMapping {
  /** Stable dashboard row ID, independent from a variable name that may be edited. */
  id: string;
  /** الاسم الداخلي للمتغير كما ظهر عند فحص القالب. */
  variable: string;
  /** System-field key or special image token, for example `reportData.reportTitle`. */
  sourceKey?: string;
  /** A manually supplied value, used when no sourceKey is selected. */
  staticValue?: string;
}

/** تحفظ الربوط بشكل مستقل لكل نوع ملف، لأن اسم متغير واحد قد يعني شيئين مختلفين. */
export interface CompanyReportTemplateVariableMappings {
  word?: CompanyReportTemplateVariableMapping[];
  pptx?: CompanyReportTemplateVariableMapping[];
}

/** المتغيرات التي اختارت الشركة عدم دمجها في كل نوع قالب. */
export interface CompanyReportTemplateExcludedVariables {
  word?: string[];
  pptx?: string[];
}

/** A company-owned layout for the simplified project's report-data fields. */
export interface CompanyReportDataModelField {
  id: string;
  label: string;
  /** Existing system key or a safe `field:<id>` custom-field key. */
  sourceKey: string;
  type?: "text" | "textarea" | "number" | "date";
  required?: boolean;
  system?: boolean;
}

export interface CompanyReportDataModelSection {
  id: string;
  title: string;
  fields: CompanyReportDataModelField[];
}

export interface CompanyReportDataModel {
  id: string;
  name: string;
  isDefault?: boolean;
  sections: CompanyReportDataModelSection[];
}

/** A reusable, company-owned structure for the narrative sections of the final report. */
export interface CompanyReportSectionModelItem {
  id: string;
  title: string;
  body?: string;
  visibleInReport?: boolean;
  overrideSystemContent?: boolean;
}

export interface CompanyReportSectionModelSection {
  id: string;
  title: string;
  sectionNumber?: string;
  visibleInReport?: boolean;
  systemAnchor?: string;
  items: CompanyReportSectionModelItem[];
}

export interface CompanyReportSectionModel {
  id: string;
  name: string;
  isDefault?: boolean;
  visibleInReport?: boolean;
  sections: CompanyReportSectionModelSection[];
}

/** قوالب التقرير النهائي الافتراضية على مستوى الشركة. */
export interface CompanyReportDefaults {
  scope?: CompanyReportScopeDefaults;
  methodology?: CompanyReportMethodologyDefaults;
  assumptions?: CompanyReportAssumptionsDefaults;
  customGroups?: CompanyReportCustomGroup[];
  customSections?: CompanyReportCustomSection[];
  letterhead?: CompanyReportSystemTemplate;
  aiTemplates?: CompanyAiReportTemplate[];
  /** Canonical multi-template collections. */
  wordTemplates?: CompanyReportWordTemplate[];
  pptxTemplates?: CompanyReportPptxTemplate[];
  /** Compatibility mirrors for clients created before multi-template support. */
  wordTemplate?: CompanyReportWordTemplate | null;
  pptxTemplate?: CompanyReportPptxTemplate | null;
  variableMappings?: CompanyReportTemplateVariableMappings;
  excludedVariables?: CompanyReportTemplateExcludedVariables;
  /** Models offered before entering report data in a simplified project. */
  reportDataModels?: CompanyReportDataModel[];
  /** Reusable narrative section models available when preparing a final report. */
  reportSectionModels?: CompanyReportSectionModel[];
}

/**
 * حقول شركة في `companies` — لا تُعرّف `_id` هنا؛ Atlas/MongoDB يُنشئانه تلقائياً عند الإدراج.
 * للقراءة استخدم `WithId<CompanyDoc>` أو `CompanyMongoDoc`.
 */
export interface CompanyDoc {
  name: string;
  valueTechProductIds: ValueTechProductId[];
  /** مسؤول الشركة — نفس `users._id`؛ يوجد أيضاً صف عضوية `company_admin` في `user_company_memberships`. */
  adminUserId?: ObjectId;
  /** السجل التجاري للشركة — يُعرض في تذييل التقرير بجانب اسم الشركة. */
  commercialRegistration?: string | null;
  logoDataUrl?: string | null;
  /**
   * @deprecated لم يعد يُستخدم كمصدر؛ القائمة تُبنى ديناميكياً من الأعضاء + reportOnlySignatories.
   * يُبقى للتوافق مع بيانات قديمة إن وُجدت.
   */
  reportSignatoryRows?: CompanyReportSignatoryRow[];
  /** معدّو تقارير بدون حساب دخول (يظهرون في المقيمون والتوقيعات + اختيار معدّي التقرير فقط). */
  reportOnlySignatories?: CompanyReportOnlySignatory[];
  /** قوالب أقسام التقرير النهائي الافتراضية (نطاق العمل، المنهجية، الافتراضات). */
  reportDefaults?: CompanyReportDefaults;
  /**
   * آخر تغيير في إعدادات التقرير (‎reportDefaults‎) أو في المفوّضين بالتوقيع (معدّو التقارير فقط، أو
   * اسم/مسمى/عضوية/توقيع عضو). ملف ‎PDF‎ أُنشئ قبله لا يُعتمد في «قيمة». ‎updatedAt‎ لا يصلح بديلًا:
   * يتغيّر مع كل مشروع جديد (حجز العدّاد).
   */
  reportSettingsUpdatedAt?: Date;
  /**
   * عدّاد ترقيم تسلسلي للمشاريع داخل الشركة (1, 2, 3, ...).
   * يُستخدم في الزيادة الذرية عند إنشاء مشروع لإنتاج `displayNumber`.
   */
  projectSequenceCounter?: number;
  /** صيغة الرقم المرجعي (بادئة + طول + نوع الجزء التسلسلي). */
  serialNumbering?: {
    referenceNumber?: {
      valueType?: "numbers" | "letters" | "mixed";
      length?: number;
      hasPrefix?: boolean;
      prefixKind?: "letters" | "year" | "month" | "day";
      prefixKinds?: Array<"letters" | "year" | "month" | "day">;
      prefixLetters?: string;
      separatePrefix?: boolean;
    };
  };
  createdAt: Date;
  updatedAt: Date;
  createdByUserId: ObjectId;
}

/** مستند شركة كما يُسترجع من MongoDB (يضم `_id` المولَّد). */
export type CompanyMongoDoc = WithId<CompanyDoc>;

/** دور المستخدم داخل شركة معيّنة (المصدر عند التفويض داخل الشركة). */
export type CompanyMembershipRole =
  | "company_admin"
  | "department_head"
  | "valuer"
  | "associate_valuer"
  | "accredited_valuer"
  | "data_entry"
  | "reviewer"
  | "inspector";

/** أعضاء الشركة باستثناء `company_admin` — للتحقق من الـ API وتجميع العدّ والفلترة. */
export const COMPANY_MEMBER_ROLES: readonly CompanyMembershipRole[] = [
  "department_head",
  "valuer",
  "associate_valuer",
  "accredited_valuer",
  "data_entry",
  "inspector",
  "reviewer",
];

/**
 * حقول عضوية مستخدم في شركة — `_id` يُولَّد تلقائياً في Atlas.
 * المفتاح المنطقي: (`userId`, `companyId`).
 */
export interface UserCompanyMembershipDoc {
  userId: ObjectId;
  companyId: ObjectId;
  role: CompanyMembershipRole;
  /**
   * Product-level access inside the company. Missing or empty means legacy
   * membership and is treated as all company products for backwards
   * compatibility.
   */
  productIds?: ValueTechProductId[];
  /** Reusable permission profiles assigned independently inside every product. */
  permissionProfileIds?: Partial<Record<ValueTechProductId, string[]>>;
  /** Per-user exceptions applied after the assigned profiles are merged. */
  permissionOverrides?: Partial<
    Record<ValueTechProductId, { allow?: string[]; deny?: string[] }>
  >;
  createdAt: Date;
  updatedAt: Date;
}

export type UserCompanyMembershipMongoDoc = WithId<UserCompanyMembershipDoc>;

/**
 * حقول مستخدم في `users` — لا تُعرّف `_id`؛ يُنشَأ تلقائياً في Atlas.
 * `company` يشير إلى الشركة الأساسية (نفس منطق العضوية النشطة عادةً).
 * يبقى `user_company_memberships` مصدر الصلاحيات التفصيلي؛ يُمزامن `role` و`company` مع العضوية عند الإنشاء والإقلاع.
 */
export interface UserDoc {
  username: string;
  usernameLower: string;
  passwordHash: string;
  email?: string | null;
  phone?: string | null;
  /** Independent display name used in valuation reports; never derived from the login phone. */
  valuationReportDisplayName?: string | null;
  /** Professional title shown under the user's name in valuation reports. */
  valuationReportJobTitle?: string | null;
  /** Membership number shown with the user's signature in valuation reports. */
  valuationReportMembershipNo?: string | null;
  /**
   * الدور الظاهر في الشركة: `super_admin`، أو `company_admin`، أو أحد أدوار العضو: `valuer` / `data_entry` / `reviewer` / `inspector`.
   * يُحدَّث ليتوافق مع `user_company_memberships` للشركة الأساسية.
   */
  role: UserRole;
  /** مرجع `companies._id` للشركة الأساسية (غير موجود لسوبر الأدمن). ربط الشركات التفصيلي في `user_company_memberships.companyId`. */
  company?: ObjectId | null;
  /**
   * توقيع تقرير تقييم الآلات (PNG كـ data URL) — يُدار من لوحة مدير الشركة.
   */
  valuationReportSignatureDataUrl?: string | null;
  createdAt: Date;
  updatedAt: Date;
  lastLoginAt?: Date | null;
  isBlocked: boolean;
  blockedAt?: Date | null;
}

/** مستخدم كما يُسترجع من MongoDB (يضم `_id`). */
export type UserMongoDoc = WithId<UserDoc>;

export interface UserProfileDoc {
  userId: ObjectId;
  email?: string | null;
  phone?: string | null;
  additionalInfo?: Record<string, unknown> | null;
  updatedAt: Date;
}

export type UserProfileMongoDoc = WithId<UserProfileDoc>;

export interface SessionDeviceInfo {
  type: "mobile" | "tablet" | "desktop" | "bot" | "unknown";
  os: string;
  browser: string;
  screenResolution?: string;
  language?: string;
}

export interface SessionGeoInfo {
  ipAddress: string;
  country?: string;
  city?: string;
  region?: string;
}

export interface SessionDoc {
  _id: string;
  userId?: ObjectId | null;
  /** الشركة النشطة في الواجهة (مستخدم عضو فيها). */
  activeCompanyId?: ObjectId | null;
  identityId: string;
  fingerprintId: string;
  localBackupId?: string | null;
  userAgent: string;
  device: SessionDeviceInfo;
  geo: SessionGeoInfo;
  referrer?: string | null;
  firstVisitAt: Date;
  startTime: Date;
  lastSeenAt: Date;
  endTime?: Date | null;
  durationMs: number;
  idleMs: number;
  activeMs: number;
  isActive: boolean;
  isRemembered: boolean;
  metadata?: Record<string, unknown>;
}

export interface ActivityDoc {
  activityId: string;
  userIdentifier: string;
  /** نص hex لـ `users._id` (سجل النشاط يبقى قابلاً للقراءة في التصدير). */
  userId?: string | null;
  sessionId: string;
  actionType: string;
  actionDetails?: Record<string, unknown>;
  timestamp: Date;
  pageUrl?: string;
  route?: string;
  referrer?: string | null;
  userAgent?: string;
  ipAddress?: string;
}

export interface GuestAttemptDoc {
  _id?: string;
  identityId: string;
  fingerprintId: string;
  attemptCount: number;
  firstVisit: Date;
  lastVisit: Date;
}

export interface AdminConfigDoc {
  _id: "system";
  guestAttemptLimit: number;
  registrationRequired: boolean;
  sessionTimeoutMinutes: number;
  dataRetentionDays: number;
  updatedAt: Date;
  updatedBy: string;
  enableTracking: boolean;
}

export interface BlockedEntityDoc {
  _id?: string;
  entityType: "identity" | "user";
  entityId: string;
  reason?: string;
  blockedAt: Date;
  blockedBy: string;
}

export interface TrackingActionInput {
  actionType: string;
  actionDetails?: Record<string, unknown>;
  pageUrl?: string;
  route?: string;
  timestamp?: string;
}

export interface SessionPayloadInput {
  eventType: "start" | "heartbeat" | "end";
  pageUrl?: string;
  referrer?: string;
  localBackupId?: string;
  fingerprint?: {
    canvas?: string;
    webgl?: string;
    audio?: string;
    timezone?: string;
    platform?: string;
    language?: string;
    screenResolution?: string;
    deviceMemory?: string;
    hardwareConcurrency?: string;
  };
  activeMs?: number;
  idleMs?: number;
  durationMs?: number;
}

export interface GuestAccessStatus {
  limit: number;
  attemptsUsed: number;
  attemptsRemaining: number;
  registrationRequired: boolean;
  isBlocked: boolean;
}

/**
 * ملف مستخدم للـ API — بدون حقل `_id` BSON؛ `id` هو معرّف وثيقة `user_profiles` عند وجودها.
 */
export interface PublicUserProfile {
  id?: string;
  userId: string;
  email?: string | null;
  phone?: string | null;
  additionalInfo?: Record<string, unknown> | null;
  updatedAt: string;
}

export interface PublicUser {
  id: string;
  username: string;
  email?: string | null;
  phone?: string | null;
  valuationReportDisplayName?: string | null;
  valuationReportJobTitle?: string | null;
  valuationReportMembershipNo?: string | null;
  /** الدور الفعّال في `companyId` النشط (من العضوية أو سوبر أدمن). */
  role: UserRole;
  /** الشركة النشطة في الجلسة (نفس `companies._id` كنص). */
  companyId?: string | null;
  /** كل الشركات المرتبطة بالمستخدم (عضويات). */
  companyIds: string[];
  companyName?: string | null;
  /** When null, all Value Tech products are allowed (super admin or legacy user). */
  valueTechProductIds: string[] | null;
  createdAt: string;
  lastLoginAt?: string | null;
}
