import type { Long, ObjectId, WithId } from "mongodb";
import type { AssetDoc, AssetType } from "@/assets/types";

export type MvColumnFormatKind =
  | "general"
  | "number"
  | "currency"
  | "percent"
  | "date";

export type MvCellFontFamily =
  | "default"
  | "sans"
  | "display"
  | "serif"
  | "mono";

export type MvCellTextAlign = "start" | "center" | "end";

export interface MvCellStyle {
  backgroundColor?: string;
  textColor?: string;
  fontSize?: number;
  fontFamily?: MvCellFontFamily;
  fontWeight?: "normal" | "bold";
  textAlign?: MvCellTextAlign;
}

export interface MvSpreadsheetMeta {
  columnFormats?: MvColumnFormatKind[];
  columnWidths?: number[];
  frozenCols?: number;
  cellStyles?: (MvCellStyle | null)[][];
}

/**
 * حالة المشروع (تحديث يدوي): جديد / قيد التنفيذ / مكتمل / معلق / ملغي.
 * القيم القديمة تُقرأ كالتالي: `review` ← `in_progress`، `approved` ← `completed`.
 */
export const MV_PROJECT_WORKFLOW_STATUSES = [
  "new",
  "in_progress",
  "completed",
  "on_hold",
  "cancelled",
] as const;
export type MvProjectWorkflowStatus = (typeof MV_PROJECT_WORKFLOW_STATUSES)[number];

export const MV_PROJECT_WORKFLOW_STATUS_META: Record<
  MvProjectWorkflowStatus,
  { labelAr: string; labelEn: string }
> = {
  new: { labelAr: "جديد", labelEn: "New" },
  in_progress: { labelAr: "قيد التنفيذ", labelEn: "In progress" },
  completed: { labelAr: "مكتمل", labelEn: "Completed" },
  on_hold: { labelAr: "معلق", labelEn: "On hold" },
  cancelled: { labelAr: "ملغي", labelEn: "Cancelled" },
};

/** مرحلة المشروع في دورة العمل (تحديث يدوي من صفحة المشاريع). */
export const MV_PROJECT_STAGES = [
  "new",
  "inspection",
  "audit",
  "valuation",
  "review",
  "client_approval",
  "final_report",
  "qima",
  "client_received",
] as const;
export type MvProjectStage = (typeof MV_PROJECT_STAGES)[number];

export const MV_PROJECT_REPORT_TYPES = ["simple", "advanced"] as const;
export type MvProjectReportType = (typeof MV_PROJECT_REPORT_TYPES)[number];

export interface MvReportTeamMember {
  id: string;
  name: string;
  title?: string;
  membershipNo?: string;
  role?: string;
}

export interface MvReportEditableSection {
  id: string;
  sectionNumber?: string;
  title: string;
  body: string;
  insertAfterAnchorId?: string;
  companyDefaultSectionId?: string;
}

export type MvReportInsertedBlockKind = "heading" | "paragraph" | "image";

export interface MvReportInsertedBlock {
  id: string;
  anchorId: string;
  kind: MvReportInsertedBlockKind;
  content?: string;
  imageDataUrl?: string;
  caption?: string;
  position?: "before" | "after";
  align?: "start" | "center" | "end";
  widthPercent?: number;
}

export type MvReportPageOrientationPreference = "portrait" | "landscape";

export type MvReportCustomFieldType = "text" | "textarea" | "number" | "date";

export interface MvReportCustomField {
  id: string;
  sectionId: string;
  modelId?: string;
  label: string;
  type: MvReportCustomFieldType;
  required: boolean;
  value?: string;
}

export interface MvReportCustomSection {
  id: string;
  modelId?: string;
  title: string;
}

/**
 * The project's own copy of the report-data model it was set up with.
 * A project keeps working (fields, sections, labels) even after the company
 * edits or deletes the original model.
 */
export interface MvReportDataModelSnapshotField {
  id: string;
  label: string;
  sourceKey: string;
  type: MvReportCustomFieldType;
  required: boolean;
  system?: boolean;
}

export interface MvReportDataModelSnapshot {
  id: string;
  name: string;
  sections: Array<{ id: string; title: string; fields: MvReportDataModelSnapshotField[] }>;
}

export interface MvProjectReportData {
  /** Company report-data model selected for this simplified project. */
  reportDataModelId?: string;
  /** Project-owned copy of the selected report-data model. */
  reportDataModelSnapshot?: MvReportDataModelSnapshot;
  /** Company report-section model selected for this project's final report. */
  reportSectionModelId?: string;
  reportReference?: string;
  reportTitle?: string;
  valuationMethod?: string;
  valuationPurpose?: string;
  /** الصيغة المستخدمة داخل نص التقرير عند الإشارة إلى أصل واحد أو عدة أصول. */
  assetSingularPlural?: string;
  valuePremise?: string;
  /** الشرح التفصيلي لفرضية القيمة المستخدم في قالب Word والتقرير. */
  valuePremiseDefinition?: string;
  valuationBasis?: string;
  valuationBasisDefinition?: string;
  includeAssetImages?: boolean;
  includeValuationAccountImages?: boolean;
  reportIssueDate?: string;
  /** تاريخ اتفاقية نطاق العمل */
  agreementDate?: string;
  inspectionDate?: string;
  valuationDate?: string;
  clientId?: string;
  clientName?: string;
  clientEmail?: string;
  clientPhone?: string;
  clientLegalType?: string;
  clientActivity?: string;
  clientRepresentativeName?: string;
  clientRepresentativeRole?: string;
  intendedUsers?: string;
  intendedUse?: string;
  valuationFirmName?: string;
  valuationFirmLicense?: string;
  valuationFirmAddress?: string;
  leadValuerName?: string;
  leadValuerTitle?: string;
  leadValuerMembershipNo?: string;
  reportTypeLabel?: string;
  standardsVersion?: string;
  scopeOfWorkDetails?: string;
  useRestriction?: string;
  externalSpecialistUse?: string;
  esgConsiderations?: string;
  informationSources?: string;
  assetSubjectDescription?: string;
  assetDetailedDescription?: string;
  inspectionLocation?: string;
  inspectionMapUrl?: string;
  currencyLabel?: string;
  methodologyRationale?: string;
  costApproachDetails?: string;
  /**
   * معدّو هذا التقرير بالترتيب الظاهر في «رأي القيمة».
   * الاسم/الوظيفة/العضوية لقطات احتياطية؛ الهوية والتوقيع يُحسمان من إعدادات الشركة عبر `id`.
   */
  valuationTeam?: MvReportTeamMember[];
  /** @deprecated استخدم `generalAssumptions`. يُبقى للتوافق العكسي. */
  importantAssumptions?: string;
  /** افتراضات عامة (سابقاً «افتراضات مهمة») — يستلم القيمة من لوحة الشركة افتراضياً. */
  generalAssumptions?: string;
  specialAssumptions?: string;
  finalValue?: number | null;
  finalValueWords?: string;
  /** قالب إخراج التقرير المختار داخل خطوات المشروع البسيط. */
  reportTemplateId?: string;
  /** قالب Word المختار لهذا المشروع من قوالب الشركة. */
  wordTemplateId?: string;
  /** قالب PowerPoint المختار لهذا المشروع من قوالب الشركة. */
  pptxTemplateId?: string;
  /** مسودة: علامة مائية وإخفاء صور التوقيع في رأي القيمة */
  reportPresentationDraft?: boolean;
  /** HTML — مستندات مستلمة من العميل */
  receivedClientDocumentsHtml?: string;
  /** عدد صور مستندات العميل في الصف/الارتفاع (1|2|3) لمرفق 3 وWord */
  clientDocumentsImagesPerRow?: 1 | 2 | 3;
  /** عدد صور الأصول في صف مرفق Word (1..6). */
  wordAssetImagesPerRow?: number;
  /** 0 = auto by height; otherwise maximum valuation images per Word page. */
  wordValuationImagesPerPage?: number;
  /** عدد صور الأصول في صف شريحة PowerPoint (1..6). */
  pptxAssetImagesPerRow?: number;
  /** 0 = auto by height; otherwise maximum valuation images per PowerPoint slide. */
  pptxValuationImagesPerSlide?: number;
  /** عدد صور مرفقات العميل في صف شريحة PowerPoint (1..6). */
  pptxClientImagesPerRow?: number;
  /** جودة صور Word كنسبة مئوية (60..100). */
  wordImageQuality?: number;
  /** HTML — شهادة التسجيل في بوابة «تقييم» */
  sceRegistrationCertificateHtml?: string;
  /** تعديلات نصية مباشرة داخل صفحة إعداد التقرير، بما يشمل القيم الديناميكية. */
  reportTextOverrides?: Record<string, string>;
  /** HTML — نص المقدمة الإضافي داخل صفحة إعداد التقرير. */
  reportIntroExtraHtml?: string;
  /** HTML — أقسام التقرير المهنية القابلة للتحرير. */
  reportNarrativeB1?: string;
  reportNarrativeB2?: string;
  reportNarrativeB3?: string;
  reportNarrativeB4?: string;
  /** أقسام إضافية يضيفها المستخدم داخل التقرير. */
  reportEditableSections?: MvReportEditableSection[];
  /** كتل مضافة من قائمة النقر داخل صفحات التقرير. */
  reportInsertedBlocks?: MvReportInsertedBlock[];
  /** مرتكزات الأقسام المخفية من التقرير. */
  reportHiddenAnchorIds?: string[];
  /** اتجاهات صفحات التقرير اليدوية، مفاتيحها anchor الصفحة أو معرف الصورة. */
  reportPageOrientations?: Record<string, MvReportPageOrientationPreference>;
  /** حقول يضيفها المستخدم داخل أقسام بيانات التقرير. */
  customFields?: MvReportCustomField[];
  /** أقسام إضافية في نهاية صفحة بيانات التقرير. */
  customSections?: MvReportCustomSection[];
}

export interface MvProjectLocation {
  id?: string;
  name?: string;
  region: string;
  city: string;
  latitude: number | null;
  longitude: number | null;
  mapUrl?: string;
  primaryPhone?: string;
  secondaryPhone?: string;
  /** Free-form inspection-site notes persisted on the location. */
  notes?: string;
}

export type MvProjectContactType = "primary" | "secondary";

export interface MvProjectContact {
  type: MvProjectContactType;
  phone: string;
  locationId?: string;
  locationIndex?: number;
  locationName?: string;
}

export interface MvInspectionAssignment {
  id: string;
  inspectorUserId: string;
  inspectorName: string;
  /** Empty/missing means the assignment applies to every inspection location. */
  locationIds?: string[];
  assignedBy?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** نوع منطقي لملف المعاين (للواجهة والتصفية) */
export type MvInspectorLogicalFileType =
  | "pdf"
  | "excel"
  | "word"
  | "image"
  | "video"
  | "audio"
  | "other";

export type MvInspectorStorageKind = "digitalocean" | "gridfs" | "external";

/** عنصر ملف معاين في `mv_projects.inspectorFiles` — التخزين الجديد على DigitalOcean Spaces. */
export interface MvInspectorFileDoc {
  id: string;
  name: string;
  type: MvInspectorLogicalFileType;
  /** رابط الكائن في Spaces أو مسار API للمعاينة والتنزيل. */
  url: string;
  uploadedBy: string | null;
  createdAt: Date;
  storage?: MvInspectorStorageKind;
  spacesKey?: string;
  sizeBytes?: number;
  /** Legacy files only. New inspector uploads go to DigitalOcean Spaces. */
  gridFsFileId?: ObjectId | string;
  mimeType?: string;
  /** Empty/missing means shared with every inspection location. */
  locationIds?: string[];
}

/* ───────── تكامل «قيمة» ───────── */

export const TAQEEM_SUBMISSION_STATUSES = ["uploading", "draft_created", "failed"] as const;
export type TaqeemSubmissionStatus = (typeof TAQEEM_SUBMISSION_STATUSES)[number];

/** بيانات تكامل «قيمة» على المشروع. كل حقولها اختيارية، ولا تُنسخ مع المشروع أو مع بيانات تقريره. */
export interface MvProjectTaqeem {
  defaultSector?: string;
  defaultSiteScope?: "داخل الموقع" | "خارج الموقع";
  participants?: Array<{ memberId: string; roles: string[]; percentage: number }>;
  /** نسخة التقرير المعتمدة للرفع؛ الملف نفسه في ملفات المشروع. */
  reportPdf?: {
    fileId: string;
    name: string;
    size: number;
    sha256: string;
    contentHash: string;
    at: Date;
    by: string | null;
  };
  /** آخر نتيجة فحص، لشارة قائمة المشاريع دون تحميل الأصول. */
  lastCheck?: {
    eligible: boolean;
    blockerCount: number;
    warningCount: number;
    assetCount: number;
    total: number;
    /** بصمة المحتوى وقت الفحص: يُعرف منها أن الاعتماد صار قديمًا. */
    contentHash?: string;
    at: Date;
  };
  ready?: { contentHash: string; at: Date; by: string | null };
  submission?: {
    status: TaqeemSubmissionStatus;
    taqeemReportId?: string;
    contentHash: string;
    error?: string;
    at: Date;
    by: string | null;
  };
}

/** حقول مشروع MV في `mv_projects` — بدون `_id`؛ يُولَّد تلقائياً في Atlas عند الإدراج. */
export interface MvProjectDoc {
  name: string;
  /** مشروع حقيقي خاص بمعاينة صفحات الصلاحيات، واحد لكل شركة. */
  permissionPreview?: boolean;
  /** إصدار بيانات المعاينة ليسهل ترقية المشروع التجريبي دون إنشاء نسخ مكررة. */
  permissionPreviewVersion?: number;
  createdAt: Date;
  updatedAt: Date;
  deletedAt?: Date | null;
  purgeAt?: Date | null;
  deletedBy?: ObjectId | null;
  /** مفتاح عدم التكرار من طلب الإنشاء (‎Idempotency-Key‎): إعادة الطلب نفسه ترجع هذا المشروع. */
  createIdempotencyKey?: string;
  purgingAt?: Date | null;
  /**
   * منشئ المشروع — نفس `users._id` (يفضّل ObjectId في BSON).
   * قد يُخزَّن كنص hex في بيانات قديمة أو يدوية.
   */
  userId?: ObjectId | string;
  /** FK إلى `companies._id` — مشروع واحد لشركة واحدة؛ ObjectId أو نص hex نادراً. */
  companyId?: ObjectId | string;
  /**
   * رقم تسلسلي للتقرير داخل الشركة (1, 2, 3, ...).
   * ثابت بعد الإنشاء؛ يُستخدم كمعرّف مرئي للتقرير في القوائم وداخل بيانات أساسية.
   * المستندات القديمة قد لا تحوي القيمة وتُحسب عند العرض من ترتيب `createdAt`.
   */
  displayNumber?: number;
  /** الرقم المرجعي المنسّق حسب إعدادات الشركة، مثل SV000001. */
  referenceNumber?: string | null;
  /** اختياري؛ المستندات القديمة تُعامل كـ `new` */
  workflowStatus?: MvProjectWorkflowStatus | "review" | "approved";
  /** مرحلة المشروع؛ المستندات القديمة تُشتق من الحالة (مكتمل ← استلام العميل، غير ذلك ← جديد). */
  stage?: MvProjectStage;
  /** نوع مسار التقرير: مبسط حالياً، ومتقدم لاحقاً. */
  reportType?: MvProjectReportType;
  /** بيانات التقرير التي تُملأ من كارد "بيانات التقرير". */
  reportData?: MvProjectReportData;
  locations?: MvProjectLocation[];
  contacts?: MvProjectContact[];
  inspectionAssignments?: MvInspectionAssignment[];
  /** ملفات معاينة المشروع المخزنة على DigitalOcean Spaces مع بيانات وصفية. */
  inspectorFiles?: MvInspectorFileDoc[];
  /**
   * حالة واجهة «إجراءات التقييم» (مسار النظام): مصادر Excel/PDF/صورة + اقتطاعات — بيانات وصفية فقط (بدون dataUrl).
   * الملفات الثنائية: يُفضَّل DigitalOcean Spaces (مع ‎spacesKey‎ في ‎fs.files‎) عند التهيئة؛ وإلا GridFS.
   */
  valuationAccountingWorkspace?: unknown;
  /** إعدادات صفحة «تقييم الأصول» على مستوى المشروع (الحالات، فئات الأصول وأعمدتها، أعمدة التكلفة). */
  assetValuationSettings?: Record<string, unknown> | null;
  /**
   * حالة مسار «إكسيل جاهز»: نتيجة الاستيراد + صور مقتطعة من الجدول (مرجع ملفات) + شريحة التقرير.
   */
  valuationReadyExcelWorkspace?: unknown;
  /** مستندات العميل (PDF/صور) لخطوة «ملفات العميل» ومرفق 3 / إشارة مستنداتعميل. */
  clientDocumentsWorkspace?: unknown;
  /** شهادة التسجيل في بوابة «تقييم» (PDF/صور) لمرفق 4 ومتغيرات القوالب. */
  sceCertificateWorkspace?: unknown;
  /** تكامل «قيمة» (اختياري؛ المشاريع القديمة بلا هذا الحقل تعمل كما كانت). */
  taqeem?: MvProjectTaqeem;
}

export type MvProjectMongoDoc = WithId<MvProjectDoc>;

/** Scope for MV APIs: tenant users see only their company’s projects; super_admin may see all. */
export interface MvAccessContext {
  userId: string | null;
  companyId: string | null;
  isSuperAdmin: boolean;
  /** من ‎`users.role`‎ — يُستعمل لتقييد عرض المجلدات (مثلاً ‎`inspector`‎) */
  userRole: string | null;
}

/**
 * مجلد فرعي فقط — هيكل شجرة الملفات في ‎`mv_subprojects`‎.
 * ‎`parent`‎: معرّف المجلد الأب؛ ‎`null`‎ عند جذر المشروع (مثل المجلدات الافتراضية غير ‎2.صور المعاينة‎).
 * مجلدات أصول الصور (مولّدة أو يدويًا) تُخزَّن في مجموعة ‎`assets`‎ مع ‎`isAssetFolder: true`‎.
 */
export interface MvSubProjectDoc {
  projectId: ObjectId;
  parent?: ObjectId | null;
  name: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * شكل حقول مجلد صور المعاينة عند الإدراج (بدون حقول استيراد Excel الإلزامية).
 * التخزين الفعلي: مجموعة ‎`assets`‎ مع ‎`isAssetFolder: true`‎.
 */
export interface PicAssetDoc {
  projectId: ObjectId;
  parent: ObjectId;
  name: string;
  lable?: string | null;
  client_code?: string | null;
  employer?: string | null;
  val_tech_id?: Long | null;
  createdAt: Date;
  updatedAt: Date;
  isAssetFolder: true;
  writtenDescription: string | null;
  condition: string | null;
  assetType: AssetType;
  subAssetType: string | null;
  quantity: number | string | null;
  brand: string | null;
  code: string | null;
  model: string | null;
  manufactureYear: number | string | null;
  kilometersDriven: number | string | null;
  isPresent: boolean;
  createdBy: ObjectId | null;
  /** معرّفات GridFS ‎(ObjectId)‎ أو كائنات صور خارجية ‎(url, publicId, …)‎ */
  images: unknown[];
  voiceNotes: ObjectId[] | unknown[];
  isDone: boolean;
  assetDescription?: {
    id: string;
    category: string;
    type: string;
    name: string;
  } | null;
  /** مكان الأصل المستورد من Excel أو المحدد من قائمة أماكن الأصول. */
  asset_location: string | null;
  asset_source?: string | null;
}

/** وثيقة مجلد صور في ‎`assets`‎ */
export type PicAssetMongoDoc = AssetDoc;

/** تحديث بيانات مجلد صور المعاينة (PATCH) */
export type PicAssetPatch = Partial<{
  writtenDescription: string | null;
  condition: string | null;
  /** ملاحظات نصية — تُكتب في الحقل العلوي ‎notes‎ فقط، دون المساس بـ ‎rawData‎ */
  notes: string | null;
  assetType: AssetType;
  subAssetType: string | null;
  quantity: number | string | null;
  brand: string | null;
  code: string | null;
  model: string | null;
  manufactureYear: number | string | null;
  kilometersDriven: number | string | null;
  isPresent: boolean;
  isDone: boolean;
  assetDescription: {
    id: string;
    category: string;
    type: string;
    name: string;
  } | null;
  asset_location: string | null;
  employer: string | null;
  category: string | null;
  type: string | null;
  /** معرّفات GridFS أو مصفوفة كائنات وسائط خارجية ‎(لإعادة الترتيب/الحذف)‎ */
  images: string[] | unknown[];
  /**
   * تحديث حالة ظهور الصور في التقرير فقط. هذا الحقل لا يستبدل ‎images‎ إطلاقًا؛
   * إذ قد تكون مخزنة كبنية مصنّفة من تطبيق المعاينة مثل ‎main/brand/details/other‎.
   */
  imageReportSelections: Array<{
    includeInReport: boolean;
    fileId?: string;
    _id?: string;
    url?: string;
  }>;
  voiceNotes: string[] | unknown[];
  /** حالة صفحة «تقييم الأصول» لهذا الأصل — كائن JSON أو ‎null‎ للمسح. */
  valuation: Record<string, unknown> | null;
  /** آخر نسخة من ‎valuation‎ عرفتها الشاشة: الخادم يحفظ ما غيّرته فقط ويترك ما غيّره غيرها (مثل نافذة «قيمة»). */
  valuationBase: Record<string, unknown> | null;
  /** حذف صور بعينها (‎_id‎ أو ‎fileId‎ أو ‎url‎) بعملية ذرية، بدل إرسال القائمة كلها (لا تضيع صورة رُفعت للتو). */
  removeImages: string[];
}>;

/** @deprecated استخدم ‎PicAssetPatch‎ */
export type MvSubProjectAssetPatch = PicAssetPatch;

export type MvSubProjectMongoDoc = WithId<MvSubProjectDoc>;

/**
 * وثيقة ‎2.صور المعاينة‎ (الجذر) — نفس شكل ‎`MvSubProjectDoc`‎ لكن تُخزَّن في ‎`items`‎.
 */
export type MvItemDoc = MvSubProjectDoc;

export interface MvStoredFileMetadata {
  projectId: ObjectId;
  subProjectId?: ObjectId;
  /** مجلد صور معاينة في ‎`assets`‎ (بلا ‎`mv_subprojects`‎) */
  picAssetId?: ObjectId;
  /** نطاق الملف داخل واجهة المشروع، مثل صور الأصول. */
  scope?: string;
  /** مسار الملف النسبي كما رفعه المستخدم عند رفع مجلدات/صور. */
  relativePath?: string;
  /** مسار المجلد النسبي بدون اسم الملف؛ فارغ يعني جذر صور الأصول. */
  folderPath?: string;
  /** ترتيب العرض داخل المجلد (صور الأصول). */
  displayOrder?: number;
  /** يحدد هل تظهر الصورة داخل إعداد/تصدير التقرير. القيمة الافتراضية true للملفات القديمة. */
  includeInReport?: boolean;
  mimeType?: string;
  extension?: string;
  originalFileName?: string;
  sourceUrl?: string;
  updatedAt?: Date;
  /** معرف عنصر `inspectorFiles[].id` عند ‎scope ===‎ ‎mv-inspector‎ */
  inspectorEntryId?: string;
  /**
   * الملف الثنائي على DigitalOcean Spaces (بدون أجزاء GridFS).
   * عند التعيين مع ‎spacesKey‎ يُستَرَد المحتوى من S3 وليس من ‎openDownloadStream‎.
   */
  storage?: "digitalocean" | "gridfs";
  spacesKey?: string;
}

export interface MvSheetDoc {
  projectId: ObjectId;
  subProjectId?: ObjectId;
  name: string;
  headers: string[];
  /** Compact row storage (preferred; avoids duplicate header keys per cell in BSON) */
  rowValues?: (string | number | null)[][];
  /** Legacy documents only */
  rows?: Record<string, string | number | null>[];
  sourceType: "file-import" | "manual";
  sourceFileName?: string;
  spreadsheetMeta?: MvSpreadsheetMeta;
  createdAt: Date;
  updatedAt: Date;
}

export type MvSheetMongoDoc = WithId<MvSheetDoc>;

export interface MvHeaderOptionDoc {
  name: string;
  userId?: string;
}

export type MvHeaderOptionMongoDoc = WithId<MvHeaderOptionDoc>;

export interface ParsedSheet {
  name: string;
  headers: string[];
  rows: Record<string, string | number | null>[];
  spreadsheetMeta?: MvSpreadsheetMeta;
}

export interface ParsedFileResult {
  sheets: ParsedSheet[];
  sourceFileName: string;
}
