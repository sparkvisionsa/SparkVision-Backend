import {
  Injectable,
  BadRequestException,
  ForbiddenException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  OnModuleInit,
  OnModuleDestroy,
  UnauthorizedException,
} from "@nestjs/common";
import { readFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { assetUploadImageId, mongoAssetPhotos, mongoAssetHasImage } from "./asset-upload-idempotency";
import { assetMediaRevision } from "./asset-media-realtime";
import { ATTACHMENT_FIELDS, attachmentWorkspaceUpdate } from "./attachment-workspace";
import { PassThrough, Readable } from "node:stream";
import ZipStream from "zip-stream";
import { tryCoerceToObjectId, tryParseObjectId } from "@/common/object-id.util";
import { AnyBulkWriteOperation, type Db, Filter, GridFSBucket, ObjectId, type UpdateFilter } from "mongodb";
import { getMongoDb } from "@/server/mongodb";
import { getAuthCollections } from "@/server/auth-tracking/collections";
import { skipStartupMaintenance } from "@/server/startup-maintenance";
import type { UserDoc, UserProfileDoc } from "@/server/auth-tracking/types";
import {
  formatReferenceNumber,
  resolveSerialNumberingSettings,
  toProjectSerialApiFields,
  trimReferenceNumber,
} from "@/organization/serial-numbering";
import {
  MV_FILES_BUCKET,
  MV_FILES_FILES_COLLECTION,
  MV_PROJECTS_COLLECTION,
  MV_SUBPROJECTS_COLLECTION,
  MV_ITEMS_COLLECTION,
  MV_SHEETS_COLLECTION,
  MV_HEADER_OPTIONS_COLLECTION,
} from "./collections";
import type { AssetType } from "@/assets/types";
import {
  MV_PROJECT_STAGES,
  MV_PROJECT_WORKFLOW_STATUSES,
  MV_PROJECT_WORKFLOW_STATUS_META,
} from "./types";
import type {
  MvAccessContext,
  MvProjectDoc,
  MvProjectContact,
  MvProjectLocation,
  MvProjectMongoDoc,
  MvProjectReportData,
  MvProjectReportType,
  MvProjectWorkflowStatus,
  MvProjectStage,
  MvReportCustomField,
  MvReportCustomFieldType,
  MvReportCustomSection,
  MvReportDataModelSnapshot,
  MvReportDataModelSnapshotField,
  MvReportEditableSection,
  MvReportInsertedBlock,
  MvReportInsertedBlockKind,
  MvReportTeamMember,
  PicAssetDoc,
  PicAssetPatch,
  MvSubProjectDoc,
  MvSubProjectMongoDoc,
  PicAssetMongoDoc,
  MvItemDoc,
  MvSheetDoc,
  MvSheetMongoDoc,
  MvHeaderOptionDoc,
  MvHeaderOptionMongoDoc,
  MvInspectionAssignment,
  MvInspectorFileDoc,
  MvSpreadsheetMeta,
  MvStoredFileMetadata,
} from "./types";
import {
  MV_REPORT_DEFAULT_ASSET_SINGULAR_PLURAL,
  MV_REPORT_DEFAULT_ASSET_SUBJECT_DESCRIPTION,
  MV_REPORT_DEFAULT_VALUATION_BASIS_DEFINITION,
  MV_REPORT_DEFAULT_VALUE_PREMISE_DEFINITION,
} from "./report-data-defaults";
import { DigitalOceanSpacesService } from "./digitalocean-spaces.service";
import { MV_INSPECTOR_FILE_MAX_BYTES } from "./inspector-files.constants";
import {
  inspectorLogicalTypeFromMime,
  normalizeInspectorFilesArray,
  serializeInspectorFileForClient,
} from "./inspector-files.util";
import { parseInspectorBytesRange } from "./inspector-download-range.util";
import {
  decodeUploadFilename,
  recordsToRowValues,
  rowValuesToRecords,
} from "./sheet-rows.util";
import { mvProjectSharesCompany } from "./mv-project-scope.util";
import { ASSETS_COLLECTION, ASSET_IMPORTS_COLLECTION, ASSET_COLUMN_CONFIGS_COLLECTION, ASSET_AUDIT_LOGS_COLLECTION, ensureAssetsCollectionsInitialized } from "@/assets/collections";
import { reserveValTechIds } from "@/assets/asset-sequence";
import { isAppAssetSource, resolveAssetSource } from "@/assets/asset-source";
import type { AssetDoc, AssetImportDoc, AssetRawData } from "@/assets/types";
import { sanitizeTextInput } from "@/assets/asset-import.utils";
import { ASSET_IMPORT_MAX_FILE_BYTES } from "@/assets/asset-import.constants";
import { computeMvProjectProgressPct } from "./mv-project-progress.util";
import {
  MV_TRASH_COLLECTION,
  MV_TRASH_COMPANY_RESTORE_DAYS,
  configureMvTrash,
  createMvTrashEntry,
  detachMvFilesToTrash,
  diffRemovedEmbeddedItems,
  groupEmbeddedRemovals,
  isMvTrashAdmin,
  listMvTrashEntries,
  mvTrashRestoreUntil,
  purgeExpiredMvTrash,
  purgeMvTrashEntry,
  purgeMvTrashForProject,
  registerMvTrashKind,
  restoreMvTrashEntry,
  trashEmbeddedRemovals,
  type MvEmbeddedSpec,
  type MvTrashEntry,
} from "./mv-trash";
import { rowsUnderPhotosRoot } from "./taqeem/taqeem-asset-order";
import { stableJson, taqeemListSummary } from "./taqeem/taqeem-package";
import { sanitizeReportHtml } from "./report-html-sanitize";

/**
 * صلاحيات تعديل كل حقل من ‎PATCH /mv/projects/:id‎: يكفي واحد منها. الحقل الذي يُرسَل بقيمته المحفوظة
 * نفسها لا يحتاج صلاحية (شاشتا التقرير ترسلان الاسم والنوع كما هما مع بيانات التقرير).
 * كل مجموعة = صلاحية المسار الذي تحفظ منه الشاشات هذا الحقل اليوم في ‎permissions.guard.ts‎.
 */
export const MV_PROJECT_FIELD_GRANTS: Record<string, readonly string[]> = {
  workflowStatus: ["projects.edit"],
  stage: ["projects.edit"],
  name: ["projects.edit", "project_workflow.edit"],
  reportType: ["projects.edit", "project_workflow.edit"],
  reportData: ["project_workflow.edit", "reports.edit"],
  locations: ["projects.edit"],
  contacts: ["projects.edit"],
  inspectionAssignments: ["projects.edit"],
  valuationAccountingWorkspace: ["valuation.edit", "reports.edit"],
  assetValuationSettings: ["projects.edit"],
  valuationReadyExcelWorkspace: ["projects.edit"],
  clientDocumentsWorkspace: ["asset_media.delete"],
  sceCertificateWorkspace: ["asset_media.delete"],
};

const MV_PHOTO_FOLDER_FILTER = { isAssetFolder: true as const };
/**
 * حقول وثيقة الأصل التي تقرأها «الرفع على قيمة» (‎loadTaqeemAssets‎): المطابقة مع المجلد (‎parent/name/lable‎)،
 * وما يُنقل من ‎serializePicAsset‎، واحتياط الكمية والموقع في ‎normalizedData‎ و‎rawData‎.
 */
const TAQEEM_ASSET_PROJECTION = {
  _id: 1, projectId: 1, parent: 1, name: 1, lable: 1, createdAt: 1, importedAt: 1, updatedAt: 1,
  writtenDescription: 1, condition: 1, quantity: 1, brand: 1, model: 1, manufactureYear: 1, kilometersDriven: 1,
  asset_location: 1, newAssetLocation: 1, assetType: 1, isPresent: 1, valuation: 1, taqeem: 1,
  "normalizedData.quantity": 1, "normalizedData.asset_location": 1, "rawData.quantity": 1,
} as const;
const EXTERNAL_ASSET_IMAGE_FETCH_TIMEOUT_MS = 15_000;
const MV_VALUATION_EXCEL_SCOPE = "valuation-excel" as const;
const PERMISSION_PREVIEW_PROJECT_NAME = "مشروع معاينة الصلاحيات — بيانات تجريبية";
const PERMISSION_PREVIEW_SHEET_NAME = "أصول تجريبية لمعاينة الصلاحيات";
const PERMISSION_PREVIEW_ASSET_SOURCE = "permission-preview-assets.xlsx";
const PERMISSION_PREVIEW_VERSION = 1;

const MV_ATTACHMENT_TRASH_KINDS: Record<(typeof ATTACHMENT_FIELDS)[number], { source: string; image: string }> = {
  valuationAccountingWorkspace: { source: "valuationFile", image: "valuationImage" },
  clientDocumentsWorkspace: { source: "clientFile", image: "clientFileImage" },
  sceCertificateWorkspace: { source: "sceCertificate", image: "sceCertificateImage" },
};

/**
 * المصفوفات داخل مستند المشروع التي يُعد اختفاء عنصر منها «حذفاً» ينتقل إلى
 * سلة المحذوفات ويُستعاد إلى موضعه. كل عناصرها تحمل ‎`id`‎ ثابتاً.
 */
const MV_PROJECT_TRASH_SPECS: MvEmbeddedSpec[] = [
  { field: "locations", kind: "inspectionSite", labelKeys: ["name", "city", "region"] },
  { field: "inspectionAssignments", kind: "inspectionAssignment", labelKeys: ["inspectorName"] },
  { field: "reportData.customSections", kind: "reportCustomSection", labelKeys: ["title"] },
  { field: "reportData.customFields", kind: "reportCustomField", labelKeys: ["label"] },
  { field: "reportData.valuationTeam", kind: "reportTeamMember", labelKeys: ["name"] },
  { field: "reportData.reportEditableSections", kind: "reportSection", labelKeys: ["title"] },
  { field: "reportData.reportInsertedBlocks", kind: "reportBlock", labelKeys: ["caption", "content", "kind"] },
  ...ATTACHMENT_FIELDS.flatMap((field) => [
    { field: `${field}.sources`, kind: MV_ATTACHMENT_TRASH_KINDS[field].source, labelKeys: ["name", "fileName", "sourceFileName"] },
    { field: `${field}.images`, kind: MV_ATTACHMENT_TRASH_KINDS[field].image, labelKeys: ["name", "sourceFileName"] },
  ]),
];

function trashTextSnippet(value: unknown, max = 90): string {
  return String(value ?? "").replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function toId(raw: string): ObjectId {
  if (!ObjectId.isValid(raw)) throw new NotFoundException("Not found");
  return new ObjectId(raw);
}

function normalizeWorkflowStatus(raw: unknown): MvProjectWorkflowStatus {
  if ((MV_PROJECT_WORKFLOW_STATUSES as readonly string[]).includes(raw as string)) {
    return raw as MvProjectWorkflowStatus;
  }
  // القيم القديمة قبل توسيع الحالات.
  if (raw === "review") return "in_progress";
  if (raw === "approved") return "completed";
  return "new";
}

function isMvProjectStage(raw: unknown): raw is MvProjectStage {
  return (MV_PROJECT_STAGES as readonly string[]).includes(raw as string);
}

/** المرحلة المحفوظة، أو مشتقة من الحالة للمستندات القديمة. */
function projectStage(doc: Pick<MvProjectDoc, "stage" | "workflowStatus">): MvProjectStage {
  if (isMvProjectStage(doc.stage)) return doc.stage;
  return normalizeWorkflowStatus(doc.workflowStatus) === "completed" ? "client_received" : "new";
}

function normalizeReportType(raw: unknown): MvProjectReportType {
  if (raw === "advanced") return "advanced";
  return "simple";
}

function projectWorkflowStatus(doc: MvProjectDoc): MvProjectWorkflowStatus {
  return normalizeWorkflowStatus(doc.workflowStatus);
}

function projectReportType(doc: MvProjectDoc): MvProjectReportType {
  return normalizeReportType(doc.reportType);
}

function sanitizeOptionalText(value: unknown, maxLength = 1000): string {
  if (value == null) return "";
  return String(value).trim().slice(0, maxLength);
}

function normalizeRoleName(value: unknown): string {
  return String(value ?? "").trim().toLowerCase();
}

function sanitizeStringList(value: unknown, maxItems = 80, maxLength = 120): string[] {
  const rawItems =
    Array.isArray(value) ? value : typeof value === "string" ? value.split(/[,،]/) : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawItems) {
    const text = sanitizeOptionalText(item, maxLength);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= maxItems) break;
  }
  return out;
}

function isFreelanceInspectorRole(value: unknown): boolean {
  const normalized = normalizeRoleName(value).replace(/[\s_-]+/g, " ");
  return normalized === "inspector" || normalized === "freelance inspector";
}

function optionalProfileText(
  profile: Pick<UserProfileDoc, "additionalInfo"> | null | undefined,
  keys: string[],
  maxLength = 120,
): string | null {
  const info = profile?.additionalInfo;
  if (!info || typeof info !== "object") return null;
  for (const key of keys) {
    const value = (info as Record<string, unknown>)[key];
    const text = sanitizeOptionalText(value, maxLength);
    if (text) return text;
  }
  return null;
}

function sanitizeCoordinate(value: unknown, kind: "lat" | "lng"): number | null {
  if (value === undefined || value === null || value === "") return null;
  const n = typeof value === "number" ? value : Number(String(value).trim());
  if (!Number.isFinite(n)) return null;
  if (kind === "lat" && (n < -90 || n > 90)) return null;
  if (kind === "lng" && (n < -180 || n > 180)) return null;
  return Math.round(n * 1_000_000) / 1_000_000;
}

function sanitizeProjectLocations(value: unknown, strict = true): MvProjectLocation[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    if (!strict) return [];
    throw new BadRequestException("locations must be an array");
  }

  return value
    .slice(0, 10)
    .map((item, index): MvProjectLocation | null => {
      const data =
        item && typeof item === "object" && !Array.isArray(item)
          ? (item as Record<string, unknown>)
          : {};
      const id =
        sanitizeOptionalText(data.id ?? data.siteId ?? data.locationId ?? data._id, 80) ||
        `site-${index + 1}`;
      const region = sanitizeOptionalText(data.region, 120);
      const city = sanitizeOptionalText(data.city, 120);
      const latitude = sanitizeCoordinate(data.latitude ?? data.lat, "lat");
      const longitude = sanitizeCoordinate(data.longitude ?? data.lng, "lng");
      const mapUrl = sanitizeOptionalText(data.mapUrl ?? data.url, 600);
      const name = sanitizeOptionalText(data.name ?? data.label ?? data.title, 120);
      const primaryPhone = sanitizeOptionalText(
        data.primaryPhone ?? data.primaryContactPhone ?? data.contactPhone ?? data.phone,
        60,
      );
      const secondaryPhone = sanitizeOptionalText(
        data.secondaryPhone ?? data.secondaryContactPhone ?? data.backupPhone ?? data.alternatePhone,
        60,
      );
      const notes = sanitizeOptionalText(data.notes ?? data.note, 2000);

      if (
        !name &&
        !region &&
        !city &&
        latitude === null &&
        longitude === null &&
        !mapUrl &&
        !primaryPhone &&
        !secondaryPhone &&
        !notes
      ) {
        return null;
      }

      return {
        id,
        ...(name ? { name } : {}),
        region,
        city,
        latitude,
        longitude,
        ...(mapUrl ? { mapUrl } : {}),
        ...(primaryPhone ? { primaryPhone } : {}),
        ...(secondaryPhone ? { secondaryPhone } : {}),
        ...(notes ? { notes } : {}),
      } satisfies MvProjectLocation;
    })
    .filter((item): item is MvProjectLocation => item != null);
}

function sanitizeProjectContacts(value: unknown, strict = true): MvProjectContact[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    if (!strict) return [];
    throw new BadRequestException("contacts must be an array");
  }

  return value
    .slice(0, 20)
    .flatMap((item, index): MvProjectContact[] => {
      if (typeof item === "string") {
        const phone = sanitizeOptionalText(item, 60);
        return phone
          ? [{ type: index === 1 ? "secondary" : "primary", phone }]
          : [];
      }

      const data =
        item && typeof item === "object" && !Array.isArray(item)
          ? (item as Record<string, unknown>)
          : {};
      const primaryPhone = sanitizeOptionalText(data.primaryPhone ?? data.primaryContactPhone ?? data.contactPhone, 60);
      const secondaryPhone = sanitizeOptionalText(
        data.secondaryPhone ?? data.secondaryContactPhone ?? data.backupPhone ?? data.alternatePhone,
        60,
      );
      const type =
        data.type === "secondary" || (!data.type && !data.phone && !data.value && !data.number && secondaryPhone)
          ? "secondary"
          : "primary";
      const phone = sanitizeOptionalText(
        data.phone ?? data.value ?? data.number ?? (type === "secondary" ? secondaryPhone : primaryPhone),
        60,
      );
      const locationId = sanitizeOptionalText(data.locationId ?? data.siteId, 80);
      const rawLocationIndex = Number(data.locationIndex ?? data.siteIndex);
      const locationIndex =
        Number.isInteger(rawLocationIndex) && rawLocationIndex >= 0 && rawLocationIndex < 10
          ? rawLocationIndex
          : undefined;
      const locationName = sanitizeOptionalText(data.locationName ?? data.siteName, 120);
      return phone
        ? [
            {
              type,
              phone,
              ...(locationId ? { locationId } : {}),
              ...(locationIndex !== undefined ? { locationIndex } : {}),
              ...(locationName ? { locationName } : {}),
            },
          ]
        : [];
    });
}

function mergeProjectContactsWithLocationPhones(
  contactsRaw: unknown,
  locations: MvProjectLocation[],
  strict = true,
): MvProjectContact[] {
  const rawContacts = sanitizeProjectContacts(contactsRaw, strict);
  const hasExplicitContactLinks = rawContacts.some(
    (contact) => contact.locationId || typeof contact.locationIndex === "number" || contact.locationName,
  );
  const typeOccurrence = new Map<MvProjectContact["type"], number>();
  const contacts = rawContacts.map((contact) => {
    if (!hasExplicitContactLinks && locations.length > 0) {
      const occurrence = typeOccurrence.get(contact.type) ?? 0;
      typeOccurrence.set(contact.type, occurrence + 1);
      const locationIndex = Math.min(occurrence, locations.length - 1);
      const location = locations[locationIndex];
      return {
        ...contact,
        locationIndex,
        ...(location?.id ? { locationId: location.id } : {}),
        ...(location?.name ? { locationName: location.name } : {}),
      };
    }

    const location =
      contact.locationId
        ? locations.find((item) => item.id === contact.locationId)
        : typeof contact.locationIndex === "number"
          ? locations[contact.locationIndex]
          : undefined;
    return {
      ...contact,
      ...(location?.id && !contact.locationId ? { locationId: location.id } : {}),
      ...(location?.name && !contact.locationName ? { locationName: location.name } : {}),
    };
  });
  const contactKey = (contact: Pick<MvProjectContact, "type" | "locationId" | "locationIndex">) =>
    contact.locationId
      ? `${contact.type}:id:${contact.locationId}`
      : `${contact.type}:index:${contact.locationIndex ?? 0}`;
  const existing = new Set(contacts.map(contactKey));

  for (const [index, location] of locations.slice(0, 10).entries()) {
    const locationId = sanitizeOptionalText(location.id, 80) || `site-${index + 1}`;
    const locationName = sanitizeOptionalText(location.name, 120);
    const primaryPhone = sanitizeOptionalText(location.primaryPhone, 60);
    if (primaryPhone && !existing.has(`primary:id:${locationId}`) && !existing.has(`primary:index:${index}`)) {
      contacts.push({
        type: "primary",
        phone: primaryPhone,
        locationId,
        locationIndex: index,
        ...(locationName ? { locationName } : {}),
      });
      existing.add(`primary:id:${locationId}`);
    }

    const secondaryPhone = sanitizeOptionalText(location.secondaryPhone, 60);
    if (secondaryPhone && !existing.has(`secondary:id:${locationId}`) && !existing.has(`secondary:index:${index}`)) {
      contacts.push({
        type: "secondary",
        phone: secondaryPhone,
        locationId,
        locationIndex: index,
        ...(locationName ? { locationName } : {}),
      });
      existing.add(`secondary:id:${locationId}`);
    }
  }

  return contacts.slice(0, 20);
}

function mergeProjectLocationsWithContacts(
  locations: MvProjectLocation[],
  contacts: MvProjectContact[],
): MvProjectLocation[] {
  const hasExplicitContactLinks = contacts.some(
    (contact) => contact.locationId || typeof contact.locationIndex === "number" || contact.locationName,
  );
  const unlinkedPrimaryContacts = hasExplicitContactLinks
    ? []
    : contacts.filter((contact) => contact.type === "primary");
  const unlinkedSecondaryContacts = hasExplicitContactLinks
    ? []
    : contacts.filter((contact) => contact.type === "secondary");

  return locations.map((location, index) => {
    const locationId = sanitizeOptionalText(location.id, 80) || `site-${index + 1}`;
    const locationName = sanitizeOptionalText(location.name, 120);
    const linkedContacts = hasExplicitContactLinks
      ? contacts.filter((contact) => {
          if (contact.locationId && contact.locationId === locationId) return true;
          if (typeof contact.locationIndex === "number" && contact.locationIndex === index) return true;
          return !!contact.locationName && !!locationName && contact.locationName === locationName;
        })
      : [unlinkedPrimaryContacts[index], unlinkedSecondaryContacts[index]].filter(
          (contact): contact is MvProjectContact => contact != null,
        );

    const primaryPhone =
      sanitizeOptionalText(location.primaryPhone, 60) ||
      linkedContacts.find((contact) => contact.type === "primary")?.phone ||
      "";
    const secondaryPhone =
      sanitizeOptionalText(location.secondaryPhone, 60) ||
      linkedContacts.find((contact) => contact.type === "secondary")?.phone ||
      "";

    return {
      ...location,
      id: locationId,
      ...(primaryPhone ? { primaryPhone } : {}),
      ...(secondaryPhone ? { secondaryPhone } : {}),
    };
  });
}

function parseStringArrayField(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string") return [];
  const trimmed = value.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // Fall back to comma-separated form below.
  }
  return trimmed.split(",");
}

function sanitizeLocationIdSelection(value: unknown, locations: MvProjectLocation[]): string[] {
  const allowed = new Set(
    locations
      .map((location, index) => sanitizeOptionalText(location.id, 80) || `site-${index + 1}`)
      .filter(Boolean),
  );
  const raw = parseStringArrayField(value);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const id = sanitizeOptionalText(item, 80);
    if (!id || id === "__all__" || id === "all") return [];
    if (allowed.size > 0 && !allowed.has(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= 20) break;
  }
  return out;
}

function coerceDate(value: unknown, fallback: Date): Date {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value;
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return fallback;
}

function sanitizeInspectionAssignments(
  value: unknown,
  locations: MvProjectLocation[],
  assignedBy?: string | null,
): MvInspectionAssignment[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new BadRequestException("inspectionAssignments must be an array");
  const now = new Date();
  const out: MvInspectionAssignment[] = [];
  const seen = new Set<string>();
  for (const item of value.slice(0, 50)) {
    const data =
      item && typeof item === "object" && !Array.isArray(item)
        ? (item as Record<string, unknown>)
        : {};
    const inspectorUserId = sanitizeOptionalText(data.inspectorUserId ?? data.userId ?? data.id, 80);
    const inspectorName = sanitizeOptionalText(data.inspectorName ?? data.name ?? data.username, 180);
    if (!inspectorUserId || !inspectorName) continue;
    const locationIds = sanitizeLocationIdSelection(data.locationIds, locations);
    const key = `${inspectorUserId}:${locationIds.length > 0 ? locationIds.join("|") : "all"}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: sanitizeOptionalText(data.id, 80) || randomUUID(),
      inspectorUserId,
      inspectorName,
      ...(locationIds.length > 0 ? { locationIds } : {}),
      assignedBy:
        typeof data.assignedBy === "string"
          ? sanitizeOptionalText(data.assignedBy, 80) || null
          : assignedBy ?? null,
      createdAt: coerceDate(data.createdAt, now),
      updatedAt: coerceDate(data.updatedAt, now),
    });
  }
  return out;
}

function serializeInspectionAssignment(row: MvInspectionAssignment | Record<string, unknown>) {
  const r = row as Record<string, unknown>;
  const now = new Date();
  const locationIds = parseStringArrayField(r.locationIds)
    .map((item) => sanitizeOptionalText(item, 80))
    .filter(Boolean)
    .slice(0, 20);
  return {
    id: sanitizeOptionalText(r.id, 80) || randomUUID(),
    inspectorUserId: sanitizeOptionalText(r.inspectorUserId ?? r.userId, 80),
    inspectorName: sanitizeOptionalText(r.inspectorName ?? r.name ?? r.username, 180),
    locationIds,
    assignedBy: r.assignedBy != null ? sanitizeOptionalText(r.assignedBy, 80) || null : null,
    createdAt: coerceDate(r.createdAt, now).toISOString(),
    updatedAt: coerceDate(r.updatedAt, now).toISOString(),
  };
}

function sanitizeIsoDateOnly(value: unknown): string {
  const text = sanitizeOptionalText(value, 32);
  if (!text) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return "";
  return parsed.toISOString().slice(0, 10);
}

function sanitizeFinalValue(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(String(value).replace(/,/g, ""));
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.round(n * 100) / 100);
}

function sanitizeReportTeamMembers(value: unknown): MvReportTeamMember[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, 12)
    .map((item, index) => {
      const data =
        item && typeof item === "object" && !Array.isArray(item)
          ? (item as Record<string, unknown>)
          : {};
      const name = sanitizeOptionalText(data.name, 180);
      const title = sanitizeOptionalText(data.title, 180);
      const membershipNo = sanitizeOptionalText(data.membershipNo, 80);
      const role = sanitizeOptionalText(data.role, 500);

      if (!name && !title && !membershipNo && !role) return null;

      return {
        id: sanitizeOptionalText(data.id, 80) || `member-${index + 1}`,
        name,
        ...(title ? { title } : {}),
        ...(membershipNo ? { membershipNo } : {}),
        ...(role ? { role } : {}),
      } satisfies MvReportTeamMember;
    })
    .filter((item): item is MvReportTeamMember => item != null);
}

function sanitizeReportTextOverrides(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(value as Record<string, unknown>).slice(0, 260)) {
    const key = sanitizeOptionalText(rawKey, 180);
    if (!key) continue;
    out[key] = sanitizeOptionalText(rawValue, 4000);
  }
  return out;
}

function sanitizeReportEditableSections(value: unknown): MvReportEditableSection[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, 40)
    .map((item, index) => {
      const data =
        item && typeof item === "object" && !Array.isArray(item)
          ? (item as Record<string, unknown>)
          : {};
      const title = sanitizeOptionalText(data.title, 220);
      const body = sanitizeOptionalText(data.body, 50_000);
      const sectionNumber = sanitizeOptionalText(data.sectionNumber, 40);
      const companyDefaultSectionId = sanitizeOptionalText(data.companyDefaultSectionId, 120);
      if (!title && !body) return null;
      return {
        id: sanitizeOptionalText(data.id, 120) || `section-${index + 1}`,
        ...(sectionNumber ? { sectionNumber } : {}),
        title: title || "قسم جديد",
        body,
        ...(sanitizeOptionalText(data.insertAfterAnchorId, 180)
          ? { insertAfterAnchorId: sanitizeOptionalText(data.insertAfterAnchorId, 180) }
          : {}),
        ...(companyDefaultSectionId ? { companyDefaultSectionId } : {}),
      } satisfies MvReportEditableSection;
    })
    .filter((item): item is MvReportEditableSection => item != null);
}

function sanitizeReportInsertedBlockKind(value: unknown): MvReportInsertedBlockKind {
  return value === "paragraph" || value === "image" ? value : "heading";
}

function sanitizeReportInsertedBlocks(value: unknown): MvReportInsertedBlock[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, 120)
    .map((item, index) => {
      const data =
        item && typeof item === "object" && !Array.isArray(item)
          ? (item as Record<string, unknown>)
          : {};
      const kind = sanitizeReportInsertedBlockKind(data.kind);
      const content = sanitizeOptionalText(data.content, 50_000);
      const imageDataUrl = sanitizeOptionalText(data.imageDataUrl, 10_000_000);
      const caption = sanitizeOptionalText(data.caption, 2000);
      const position = data.position === "before" ? "before" : data.position === "after" ? "after" : undefined;
      const align =
        data.align === "start" || data.align === "center" || data.align === "end"
          ? data.align
          : undefined;
      const widthPercent =
        typeof data.widthPercent === "number" && Number.isFinite(data.widthPercent)
          ? Math.min(100, Math.max(20, Math.round(data.widthPercent)))
          : undefined;
      if (kind === "image" && !imageDataUrl) return null;
      return {
        id: sanitizeOptionalText(data.id, 120) || `block-${index + 1}`,
        anchorId: sanitizeOptionalText(data.anchorId, 180) || "report-cover",
        kind,
        ...(content ? { content } : {}),
        ...(imageDataUrl ? { imageDataUrl } : {}),
        ...(caption ? { caption } : {}),
        ...(position ? { position } : {}),
        ...(align ? { align } : {}),
        ...(widthPercent != null ? { widthPercent } : {}),
      } satisfies MvReportInsertedBlock;
    })
    .filter((item): item is MvReportInsertedBlock => item != null);
}

function sanitizeReportAnchorIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const raw of value.slice(0, 180)) {
    const id = sanitizeOptionalText(raw, 180);
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

const MV_REPORT_CUSTOM_FIELD_TYPES = new Set<MvReportCustomFieldType>([
  "text",
  "textarea",
  "number",
  "date",
]);

function sanitizeReportCustomFields(value: unknown): MvReportCustomField[] {
  if (!Array.isArray(value)) return [];
  const fields: MvReportCustomField[] = [];
  for (const [index, item] of value.slice(0, 120).entries()) {
    const data =
      item && typeof item === "object" && !Array.isArray(item)
        ? (item as Record<string, unknown>)
        : {};
    const label = sanitizeOptionalText(data.label, 180);
    const sectionId = sanitizeOptionalText(data.sectionId, 120);
    if (!label || !sectionId) continue;
    const type = MV_REPORT_CUSTOM_FIELD_TYPES.has(data.type as MvReportCustomFieldType)
      ? (data.type as MvReportCustomFieldType)
      : "text";
    fields.push({
      id: sanitizeOptionalText(data.id, 120) || `custom-field-${index + 1}`,
      sectionId,
      ...(sanitizeOptionalText(data.modelId, 120)
        ? { modelId: sanitizeOptionalText(data.modelId, 120) }
        : {}),
      label,
      type,
      required: data.required === true,
      value: sanitizeOptionalText(data.value, 4000),
    });
  }
  return fields;
}

function sanitizeReportCustomSections(value: unknown): MvReportCustomSection[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, 30)
    .map((item, index) => {
      const data =
        item && typeof item === "object" && !Array.isArray(item)
          ? (item as Record<string, unknown>)
          : {};
      const title = sanitizeOptionalText(data.title, 180);
      if (!title) return null;
      return {
        id: sanitizeOptionalText(data.id, 120) || `custom-section-${index + 1}`,
        ...(sanitizeOptionalText(data.modelId, 120)
          ? { modelId: sanitizeOptionalText(data.modelId, 120) }
          : {}),
        title,
      } satisfies MvReportCustomSection;
    })
    .filter((item): item is MvReportCustomSection => item != null);
}

/**
 * The project's private copy of its report-data model (same limits as the
 * company catalogue). Without it a project whose model is later deleted would
 * lose its sections, labels and field types.
 */
function sanitizeReportDataModelSnapshot(value: unknown): MvReportDataModelSnapshot | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const id = sanitizeOptionalText(raw.id, 120);
  if (!id) return undefined;
  const sections: MvReportDataModelSnapshot["sections"] = [];
  const seenSections = new Set<string>();
  let fieldCount = 0;
  for (const rawSection of Array.isArray(raw.sections) ? raw.sections.slice(0, 30) : []) {
    if (!rawSection || typeof rawSection !== "object" || Array.isArray(rawSection)) continue;
    const sectionRaw = rawSection as Record<string, unknown>;
    const sectionId = sanitizeOptionalText(sectionRaw.id, 120);
    const title = sanitizeOptionalText(sectionRaw.title, 180);
    if (!sectionId || !title || seenSections.has(sectionId)) continue;
    seenSections.add(sectionId);
    const fields: MvReportDataModelSnapshotField[] = [];
    const seenFields = new Set<string>();
    for (const rawField of Array.isArray(sectionRaw.fields) ? sectionRaw.fields : []) {
      if (fieldCount >= 120) break;
      if (!rawField || typeof rawField !== "object" || Array.isArray(rawField)) continue;
      const fieldRaw = rawField as Record<string, unknown>;
      const fieldId = sanitizeOptionalText(fieldRaw.id, 120);
      const label = sanitizeOptionalText(fieldRaw.label, 180);
      const sourceKey = sanitizeOptionalText(fieldRaw.sourceKey, 180);
      if (!fieldId || !label || !sourceKey || seenFields.has(fieldId)) continue;
      seenFields.add(fieldId);
      fields.push({
        id: fieldId,
        label,
        sourceKey,
        type: MV_REPORT_CUSTOM_FIELD_TYPES.has(fieldRaw.type as MvReportCustomFieldType)
          ? (fieldRaw.type as MvReportCustomFieldType)
          : "text",
        required: fieldRaw.required === true,
        ...(fieldRaw.system === true || !sourceKey.startsWith("field:") ? { system: true } : {}),
      });
      fieldCount += 1;
    }
    sections.push({ id: sectionId, title, fields });
  }
  if (sections.length === 0) return undefined;
  return { id, name: sanitizeOptionalText(raw.name, 160) || "نموذج البيانات", sections };
}

function sanitizeReportPageOrientations(value: unknown): Record<string, "portrait" | "landscape"> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, "portrait" | "landscape"> = {};
  for (const [rawKey, rawValue] of Object.entries(value as Record<string, unknown>).slice(0, 220)) {
    const key = sanitizeOptionalText(rawKey, 180);
    if (!key) continue;
    if (rawValue === "portrait" || rawValue === "landscape") out[key] = rawValue;
  }
  return out;
}

const MV_LEGACY_ARABIC_VALUATION_PURPOSES: Record<string, string> = {
  بيع: "البيع",
  شراء: "الشراء",
  محاسبة: "المحاسبة",
  رهن: "الرهن",
  إفلاس: "الإفلاس",
  تمويل: "التمويل",
  تأمين: "التأمين",
  "نزاعات و تقاضي": "النزاعات والتقاضي",
  أخرى: "الأخرى",
};

function sanitizeValuationPurpose(value: unknown): string {
  const purpose = sanitizeOptionalText(value, 120);
  return MV_LEGACY_ARABIC_VALUATION_PURPOSES[purpose] ?? purpose;
}

/** Windows-style: `Name - نسخة` / `Name - Copy`, then `(2)`, `(3)`, … */
function buildWindowsStyleCopyName(
  baseName: string,
  existingNames: Iterable<string>,
  locale: "ar" | "en",
): string {
  const base = String(baseName ?? "").trim() || (locale === "ar" ? "مشروع" : "Project");
  const suffix = locale === "ar" ? "نسخة" : "Copy";
  const existing = new Set(
    [...existingNames]
      .map((name) => String(name ?? "").trim().toLocaleLowerCase())
      .filter(Boolean),
  );
  const first = `${base} - ${suffix}`;
  if (!existing.has(first.toLocaleLowerCase())) return first;
  for (let n = 2; n < 10_000; n += 1) {
    const candidate = `${base} - ${suffix} (${n})`;
    if (!existing.has(candidate.toLocaleLowerCase())) return candidate;
  }
  return `${base} - ${suffix} (${Date.now()})`;
}

/** Meaningful user-filled report-data (ignores sanitize defaults). */
function hasMeaningfulSanitizedReportData(data: MvProjectReportData): boolean {
  if (data.finalValue != null && Number.isFinite(Number(data.finalValue))) return true;
  if (Array.isArray(data.valuationTeam) && data.valuationTeam.length > 0) return true;
  const textKeys: (keyof MvProjectReportData)[] = [
    "valuationMethod",
    "reportReference",
    "reportTitle",
    "valuationPurpose",
    "valuePremise",
    "valuationBasis",
    "reportIssueDate",
    "agreementDate",
    "inspectionDate",
    "valuationDate",
    "clientName",
    "clientEmail",
    "clientPhone",
    "clientLegalType",
    "clientActivity",
    "clientRepresentativeName",
    "clientRepresentativeRole",
    "intendedUsers",
    "intendedUse",
    "inspectionLocation",
    "inspectionMapUrl",
    "finalValueWords",
    "reportNarrativeB1",
    "reportNarrativeB2",
    "reportNarrativeB3",
    "reportNarrativeB4",
    "reportIntroExtraHtml",
    "receivedClientDocumentsHtml",
    "sceRegistrationCertificateHtml",
  ];
  for (const key of textKeys) {
    const value = data[key];
    if (typeof value === "string" && value.trim().length > 0) return true;
  }
  if (data.reportTextOverrides && Object.keys(data.reportTextOverrides).length > 0) return true;
  if (Array.isArray(data.reportEditableSections) && data.reportEditableSections.length > 0) return true;
  if (Array.isArray(data.reportInsertedBlocks) && data.reportInsertedBlocks.length > 0) return true;
  if (Array.isArray(data.reportHiddenAnchorIds) && data.reportHiddenAnchorIds.length > 0) return true;
  if (Array.isArray(data.customFields) && data.customFields.length > 0) return true;
  if (Array.isArray(data.customSections) && data.customSections.length > 0) return true;
  return false;
}

function sanitizeReportData(raw: unknown): MvProjectReportData {
  const data = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  return {
    reportDataModelId: sanitizeOptionalText(data.reportDataModelId, 120),
    ...(() => {
      const snapshot = sanitizeReportDataModelSnapshot(data.reportDataModelSnapshot);
      return snapshot ? { reportDataModelSnapshot: snapshot } : {};
    })(),
    reportSectionModelId: sanitizeOptionalText(data.reportSectionModelId, 120),
    reportReference: sanitizeOptionalText(data.reportReference, 120),
    reportTitle: sanitizeOptionalText(data.reportTitle, 220),
    valuationMethod: sanitizeOptionalText(data.valuationMethod, 120),
    valuationPurpose: sanitizeValuationPurpose(data.valuationPurpose),
    assetSingularPlural:
      sanitizeOptionalText(data.assetSingularPlural, 120) ||
      MV_REPORT_DEFAULT_ASSET_SINGULAR_PLURAL,
    valuePremise: sanitizeOptionalText(data.valuePremise, 120),
    valuePremiseDefinition:
      sanitizeOptionalText(data.valuePremiseDefinition, 4000) ||
      MV_REPORT_DEFAULT_VALUE_PREMISE_DEFINITION,
    valuationBasis: sanitizeOptionalText(data.valuationBasis, 220),
    valuationBasisDefinition:
      sanitizeOptionalText(data.valuationBasisDefinition, 4000) ||
      MV_REPORT_DEFAULT_VALUATION_BASIS_DEFINITION,
    includeAssetImages: data.includeAssetImages !== false,
    includeValuationAccountImages: data.includeValuationAccountImages !== false,
    reportIssueDate: sanitizeIsoDateOnly(data.reportIssueDate),
    agreementDate: sanitizeIsoDateOnly(data.agreementDate),
    inspectionDate: sanitizeIsoDateOnly(data.inspectionDate),
    valuationDate: sanitizeIsoDateOnly(data.valuationDate),
    clientId: sanitizeOptionalText(data.clientId, 80),
    clientName: sanitizeOptionalText(data.clientName, 180),
    clientEmail: sanitizeOptionalText(data.clientEmail, 180),
    clientPhone: sanitizeOptionalText(data.clientPhone, 60),
    clientLegalType: sanitizeOptionalText(data.clientLegalType, 180),
    clientActivity: sanitizeOptionalText(data.clientActivity, 240),
    clientRepresentativeName: sanitizeOptionalText(data.clientRepresentativeName, 180),
    clientRepresentativeRole: sanitizeOptionalText(data.clientRepresentativeRole, 180),
    intendedUsers: sanitizeOptionalText(data.intendedUsers, 500),
    intendedUse: sanitizeOptionalText(data.intendedUse, 1000),
    valuationFirmName: sanitizeOptionalText(data.valuationFirmName, 220),
    valuationFirmLicense: sanitizeOptionalText(data.valuationFirmLicense, 120),
    valuationFirmAddress: sanitizeOptionalText(data.valuationFirmAddress, 600),
    leadValuerName: sanitizeOptionalText(data.leadValuerName, 180),
    leadValuerTitle: sanitizeOptionalText(data.leadValuerTitle, 180),
    leadValuerMembershipNo: sanitizeOptionalText(data.leadValuerMembershipNo, 80),
    reportTypeLabel: sanitizeOptionalText(data.reportTypeLabel, 120),
    standardsVersion: sanitizeOptionalText(data.standardsVersion, 220),
    scopeOfWorkDetails: sanitizeOptionalText(data.scopeOfWorkDetails, 6000),
    useRestriction: sanitizeOptionalText(data.useRestriction, 3000),
    externalSpecialistUse: sanitizeOptionalText(data.externalSpecialistUse, 2000),
    esgConsiderations: sanitizeOptionalText(data.esgConsiderations, 2000),
    informationSources: sanitizeOptionalText(data.informationSources, 6000),
    assetSubjectDescription:
      sanitizeOptionalText(data.assetSubjectDescription, 4000) ||
      MV_REPORT_DEFAULT_ASSET_SUBJECT_DESCRIPTION,
    assetDetailedDescription: sanitizeOptionalText(data.assetDetailedDescription, 6000),
    inspectionLocation: sanitizeOptionalText(data.inspectionLocation, 500),
    inspectionMapUrl: sanitizeOptionalText(data.inspectionMapUrl, 800),
    currencyLabel: sanitizeOptionalText(data.currencyLabel, 120),
    methodologyRationale: sanitizeOptionalText(data.methodologyRationale, 6000),
    costApproachDetails: sanitizeOptionalText(data.costApproachDetails, 6000),
    valuationTeam: sanitizeReportTeamMembers(data.valuationTeam),
    importantAssumptions: sanitizeOptionalText(data.importantAssumptions, 4000),
    generalAssumptions: sanitizeOptionalText(data.generalAssumptions, 6000),
    specialAssumptions: sanitizeOptionalText(data.specialAssumptions, 4000),
    finalValue: sanitizeFinalValue(data.finalValue),
    finalValueWords: sanitizeOptionalText(data.finalValueWords, 500),
    reportTemplateId: sanitizeOptionalText(data.reportTemplateId, 120),
    wordTemplateId: sanitizeOptionalText(data.wordTemplateId, 120),
    pptxTemplateId: sanitizeOptionalText(data.pptxTemplateId, 120),
    reportPresentationDraft: data.reportPresentationDraft !== false,
    receivedClientDocumentsHtml: sanitizeReportHtml(sanitizeOptionalText(data.receivedClientDocumentsHtml, 50_000)),
    clientDocumentsImagesPerRow: (() => {
      const n = Math.trunc(Number(data.clientDocumentsImagesPerRow));
      return n === 1 || n === 2 || n === 3 ? n : 2;
    })(),
    wordAssetImagesPerRow: (() => {
      const n = Math.trunc(Number(data.wordAssetImagesPerRow));
      return Number.isFinite(n) ? Math.max(1, Math.min(6, n)) : 4;
    })(),
    wordValuationImagesPerPage: (() => {
      const n = Math.trunc(Number(data.wordValuationImagesPerPage));
      return Number.isFinite(n) ? Math.max(0, Math.min(8, n)) : 0;
    })(),
    wordImageQuality: (() => {
      const n = Math.trunc(Number(data.wordImageQuality));
      return Number.isFinite(n) ? Math.max(60, Math.min(100, n)) : 90;
    })(),
    pptxAssetImagesPerRow: (() => {
      const n = Math.trunc(Number(data.pptxAssetImagesPerRow));
      return Number.isFinite(n) ? Math.max(1, Math.min(6, n)) : 3;
    })(),
    pptxValuationImagesPerSlide: (() => {
      const n = Math.trunc(Number(data.pptxValuationImagesPerSlide));
      return Number.isFinite(n) ? Math.max(0, Math.min(6, n)) : 0;
    })(),
    pptxClientImagesPerRow: (() => {
      const n = Math.trunc(Number(data.pptxClientImagesPerRow));
      return Number.isFinite(n) ? Math.max(1, Math.min(6, n)) : 3;
    })(),
    sceRegistrationCertificateHtml: sanitizeReportHtml(sanitizeOptionalText(data.sceRegistrationCertificateHtml, 50_000)),
    reportTextOverrides: sanitizeReportTextOverrides(data.reportTextOverrides),
    reportIntroExtraHtml: sanitizeReportHtml(sanitizeOptionalText(data.reportIntroExtraHtml, 50_000)),
    reportNarrativeB1: sanitizeOptionalText(data.reportNarrativeB1, 50_000),
    reportNarrativeB2: sanitizeOptionalText(data.reportNarrativeB2, 50_000),
    reportNarrativeB3: sanitizeOptionalText(data.reportNarrativeB3, 50_000),
    reportNarrativeB4: sanitizeOptionalText(data.reportNarrativeB4, 50_000),
    reportEditableSections: sanitizeReportEditableSections(data.reportEditableSections),
    reportInsertedBlocks: sanitizeReportInsertedBlocks(data.reportInsertedBlocks),
    reportHiddenAnchorIds: sanitizeReportAnchorIds(data.reportHiddenAnchorIds),
    reportPageOrientations: sanitizeReportPageOrientations(data.reportPageOrientations),
    customFields: sanitizeReportCustomFields(data.customFields),
    customSections: sanitizeReportCustomSections(data.customSections),
  };
}

function reportDataWithSerialReference(
  reportData: unknown,
  referenceNumber?: string | null,
): MvProjectReportData {
  const sanitized = sanitizeReportData(reportData);
  if (trimReferenceNumber(sanitized.reportReference)) return sanitized;
  const serial = trimReferenceNumber(referenceNumber);
  if (serial) sanitized.reportReference = serial;
  return sanitized;
}

/** حقول مختصرة من reportData لحساب تقدّم المشروع في قائمة المشاريع دون نقل HTML الكامل. */
function pickReportDataProgressSummary(raw: unknown): MvProjectReportData | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const data = raw as Record<string, unknown>;
  const pickText = (key: keyof MvProjectReportData, maxLength = 500) => {
    const value = sanitizeOptionalText(data[key as string], maxLength);
    return value || undefined;
  };

  const summary: MvProjectReportData = {
    reportDataModelId: pickText("reportDataModelId", 120),
    reportSectionModelId: pickText("reportSectionModelId", 120),
    valuationMethod: pickText("valuationMethod", 120),
    reportReference: pickText("reportReference", 120),
    reportTitle: pickText("reportTitle", 220),
    valuationPurpose: pickText("valuationPurpose", 120),
    valuePremise: pickText("valuePremise", 120),
    valuationBasis: pickText("valuationBasis", 220),
    reportIssueDate: sanitizeIsoDateOnly(data.reportIssueDate) || undefined,
    agreementDate: sanitizeIsoDateOnly(data.agreementDate) || undefined,
    inspectionDate: sanitizeIsoDateOnly(data.inspectionDate) || undefined,
    valuationDate: sanitizeIsoDateOnly(data.valuationDate) || undefined,
    clientName: pickText("clientName", 180),
    clientEmail: pickText("clientEmail", 180),
    clientPhone: pickText("clientPhone", 60),
    clientLegalType: pickText("clientLegalType", 180),
    clientActivity: pickText("clientActivity", 240),
    clientRepresentativeName: pickText("clientRepresentativeName", 180),
    intendedUsers: pickText("intendedUsers", 500),
    intendedUse: pickText("intendedUse", 1000),
    inspectionLocation: pickText("inspectionLocation", 500),
    inspectionMapUrl: pickText("inspectionMapUrl", 800),
  };

  const finalValue = sanitizeFinalValue(data.finalValue);
  if (finalValue != null) summary.finalValue = finalValue;

  const reportTemplateId = pickText("reportTemplateId", 120);
  if (reportTemplateId) summary.reportTemplateId = reportTemplateId;

  const cleaned = Object.fromEntries(
    Object.entries(summary).filter(([, value]) => value != null && value !== ""),
  ) as MvProjectReportData;

  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

const MV_VALUATION_WORKSPACE_MAX_JSON_CHARS = 9_500_000;

function jsonDeepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function cloneValuationAccountingWorkspaceObject(raw: Record<string, unknown>): Record<string, unknown> {
  if (typeof globalThis.structuredClone === "function") {
    try {
      return structuredClone(raw) as Record<string, unknown>;
    } catch {
      /* Embedded BSON / non-cloneable values fallback */
    }
  }
  return jsonDeepClone(raw);
}

function sanitizeValuationAccountingWorkspaceForPersist(raw: unknown): Record<string, unknown> {
  if (raw == null) {
    throw new BadRequestException("valuationAccountingWorkspace is required when provided");
  }
  let obj: Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw new BadRequestException("valuationAccountingWorkspace must be valid JSON");
    }
  } else if (typeof raw === "object") {
    obj = cloneValuationAccountingWorkspaceObject(raw as Record<string, unknown>);
  } else {
    throw new BadRequestException("valuationAccountingWorkspace must be an object");
  }
  if (!obj || typeof obj !== "object") {
    throw new BadRequestException("valuationAccountingWorkspace invalid");
  }
  if (obj.version !== 1) {
    throw new BadRequestException("valuationAccountingWorkspace version must be 1");
  }

  const sources = obj.sources;
  if (sources != null && !Array.isArray(sources)) {
    throw new BadRequestException("valuationAccountingWorkspace.sources invalid");
  }
  if (Array.isArray(sources)) {
    for (const s of sources) {
      if (s && typeof s === "object") {
        delete (s as Record<string, unknown>).dataUrl;
      }
    }
  }
  const images = obj.images;
  if (images != null && !Array.isArray(images)) {
    throw new BadRequestException("valuationAccountingWorkspace.images invalid");
  }
  if (Array.isArray(images)) {
    // لا نخزّن base64 في مستند المشروع — فقط صور لها fileId على GridFS/Spaces
    obj.images = images
      .filter((im) => {
        if (!im || typeof im !== "object") return false;
        const fid = typeof (im as Record<string, unknown>).fileId === "string"
          ? String((im as Record<string, unknown>).fileId).trim()
          : "";
        return Boolean(fid);
      })
      .map((im) => {
        const row = im as Record<string, unknown>;
        delete row.dataUrl;
        return row;
      });
  }
  obj.version = 1;
  if (typeof obj.includeInReport !== "boolean") {
    obj.includeInReport = true;
  }

  let serialized = JSON.stringify(obj);
  if (serialized.length > MV_VALUATION_WORKSPACE_MAX_JSON_CHARS) {
    if (Array.isArray(obj.sources)) {
      for (const s of obj.sources) {
        if (s && typeof s === "object") {
          delete (s as Record<string, unknown>).importResult;
        }
      }
    }
    serialized = JSON.stringify(obj);
  }
  if (serialized.length > MV_VALUATION_WORKSPACE_MAX_JSON_CHARS) {
    throw new BadRequestException("valuationAccountingWorkspace exceeds maximum allowed size");
  }
  return obj;
}

/** حد حجم حالة «تقييم الأصول» لأصل واحد (المقارنات وأسلوب التكلفة) */
const MV_ASSET_VALUATION_MAX_JSON_CHARS = 400_000;
/** حد حجم إعدادات «تقييم الأصول» على مستوى المشروع (الفئات والأعمدة والحالات) */
const MV_ASSET_VALUATION_SETTINGS_MAX_JSON_CHARS = 1_000_000;

/** ينسخ قيمة JSON مع حذف المفاتيح غير الآمنة في Mongo (تبدأ بـ ‎$‎ أو تحوي نقطة). */
export function cloneMongoSafeJson(value: unknown, depth = 0): unknown {
  if (depth > 40) throw new BadRequestException("JSON nesting is too deep");
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map((item) => cloneMongoSafeJson(item, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (!key || key.startsWith("$") || key.includes(".") || item === undefined) continue;
      out[key] = cloneMongoSafeJson(item, depth + 1);
    }
    return out;
  }
  return null;
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * عمليات ‎$set/$unset‎ بمسارات نقطية لما غيّرته الشاشة فقط: الفرق بين ‎base‎ (ما عرفته الشاشة) و‎next‎ (ما ترسله)،
 * مطبّقًا على المخزّن. ما لم تغيّره الشاشة يبقى كما في قاعدة البيانات ولو غيّره غيرها بعد فتحها.
 */
export function valuationMergeOps(
  stored: unknown,
  base: unknown,
  next: unknown,
  path = "valuation",
): { set: Record<string, unknown>; unset: string[] } {
  const ops = { set: {} as Record<string, unknown>, unset: [] as string[] };
  const walk = (storedAt: unknown, baseAt: unknown, nextAt: unknown, at: string) => {
    if (!isPlainJsonObject(storedAt) || !isPlainJsonObject(baseAt) || !isPlainJsonObject(nextAt)) {
      ops.set[at] = nextAt;
      return;
    }
    const keys = new Set([...Object.keys(baseAt), ...Object.keys(nextAt)]);
    // مفتاح لا يصلح جزءًا من مسار ‎Mongo‎ (فيه نقطة كرابط مقطع صوتي، أو يبدأ بـ ‎$‎، أو فارغ): يُحفظ الكائن الأب كاملًا.
    for (const key of keys) {
      if (!key || key.includes(".") || key.startsWith("$")) {
        ops.set[at] = nextAt;
        return;
      }
    }
    for (const key of keys) {
      const child = `${at}.${key}`;
      if (!(key in nextAt)) {
        if (key in storedAt) ops.unset.push(child);
      } else if (!(key in baseAt) || !(key in storedAt)) {
        ops.set[child] = nextAt[key];
      } else if (stableJson(baseAt[key]) !== stableJson(nextAt[key])) {
        walk(storedAt[key], baseAt[key], nextAt[key], child);
      }
    }
  };
  if (stableJson(base) === stableJson(next)) return ops;
  walk(stored, base, next, path);
  return ops;
}

/** يتحقق من كائن JSON معتم (حالة تقييم أصل أو إعدادات تقييم المشروع) قبل الحفظ. */
function sanitizeOpaqueJsonObjectForPersist(
  raw: unknown,
  label: string,
  maxChars: number,
): Record<string, unknown> | null {
  if (raw === null) return null;
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      throw new BadRequestException(`${label} must be valid JSON`);
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new BadRequestException(`${label} must be an object`);
  }
  const cleaned = cloneMongoSafeJson(value) as Record<string, unknown>;
  if (JSON.stringify(cleaned).length > maxChars) {
    throw new BadRequestException(`${label} exceeds maximum allowed size`);
  }
  return cleaned;
}

function sanitizeOpaqueJsonObjectForClient(raw: unknown): Record<string, unknown> | null {
  if (raw == null) return null;
  try {
    const value = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

function sanitizeValuationAccountingWorkspaceForClient(raw: unknown | undefined | null): unknown {
  if (raw == null) return undefined;
  try {
    if (typeof raw === "string") {
      return JSON.parse(raw);
    }
    if (typeof raw === "object" && raw !== null) {
      return cloneValuationAccountingWorkspaceObject(raw as Record<string, unknown>);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function sanitizeClientDocumentsWorkspaceForPersist(raw: unknown): Record<string, unknown> {
  if (raw == null) {
    throw new BadRequestException("clientDocumentsWorkspace is required when provided");
  }
  let obj: Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw new BadRequestException("clientDocumentsWorkspace must be valid JSON");
    }
  } else if (typeof raw === "object") {
    obj = cloneValuationAccountingWorkspaceObject(raw as Record<string, unknown>);
  } else {
    throw new BadRequestException("clientDocumentsWorkspace must be an object");
  }
  if (!obj || typeof obj !== "object") {
    throw new BadRequestException("clientDocumentsWorkspace invalid");
  }
  if (obj.version !== 1) {
    throw new BadRequestException("clientDocumentsWorkspace version must be 1");
  }
  const sources = obj.sources;
  if (sources != null && !Array.isArray(sources)) {
    throw new BadRequestException("clientDocumentsWorkspace.sources invalid");
  }
  if (Array.isArray(sources)) {
    for (const s of sources) {
      if (s && typeof s === "object") {
        const row = s as Record<string, unknown>;
        const fid = typeof row.fileId === "string" ? row.fileId.trim() : "";
        if (fid) delete row.dataUrl;
      }
    }
  }
  const images = obj.images;
  if (images != null && !Array.isArray(images)) {
    throw new BadRequestException("clientDocumentsWorkspace.images invalid");
  }
  if (Array.isArray(images)) {
    for (const im of images) {
      if (im && typeof im === "object") {
        const row = im as Record<string, unknown>;
        const fid = typeof row.fileId === "string" ? row.fileId.trim() : "";
        if (fid) delete row.dataUrl;
      }
    }
  }
  obj.version = 1;
  if (typeof obj.includeInReport !== "boolean") {
    obj.includeInReport = true;
  }
  const serialized = JSON.stringify(obj);
  if (serialized.length > MV_VALUATION_WORKSPACE_MAX_JSON_CHARS) {
    throw new BadRequestException("clientDocumentsWorkspace exceeds maximum allowed size");
  }
  return obj;
}

function sanitizeClientDocumentsWorkspaceForClient(raw: unknown | undefined | null): unknown {
  return sanitizeValuationAccountingWorkspaceForClient(raw);
}

/** The certificate has the same safe image/PDF workspace contract as client documents. */
function sanitizeSceCertificateWorkspaceForPersist(raw: unknown): Record<string, unknown> {
  return sanitizeClientDocumentsWorkspaceForPersist(raw);
}

function sanitizeSceCertificateWorkspaceForClient(raw: unknown | undefined | null): unknown {
  return sanitizeClientDocumentsWorkspaceForClient(raw);
}

function sanitizeValuationReadyExcelWorkspaceForPersist(raw: unknown): Record<string, unknown> {
  if (raw == null) {
    throw new BadRequestException("valuationReadyExcelWorkspace is required when provided");
  }
  let obj: Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw new BadRequestException("valuationReadyExcelWorkspace must be valid JSON");
    }
  } else if (typeof raw === "object") {
    obj = jsonDeepClone(raw as Record<string, unknown>);
  } else {
    throw new BadRequestException("valuationReadyExcelWorkspace must be an object");
  }
  if (obj.version !== 1) {
    throw new BadRequestException("valuationReadyExcelWorkspace version must be 1");
  }

  const accountImages = obj.accountImages;
  if (accountImages != null && !Array.isArray(accountImages)) {
    throw new BadRequestException("valuationReadyExcelWorkspace.accountImages invalid");
  }
  if (Array.isArray(accountImages)) {
    obj.accountImages = accountImages
      .map((im) => {
        if (!im || typeof im !== "object") return null;
        const row = { ...(im as Record<string, unknown>) };
        const fid = typeof row.fileId === "string" ? row.fileId.trim() : "";
        if (fid) delete row.dataUrl;
        return row;
      })
      .filter((x) => x != null);
  }

  let serialized = JSON.stringify(obj);
  if (serialized.length > MV_VALUATION_WORKSPACE_MAX_JSON_CHARS) {
    if ("importResult" in obj) {
      delete obj.importResult;
    }
    serialized = JSON.stringify(obj);
  }
  if (serialized.length > MV_VALUATION_WORKSPACE_MAX_JSON_CHARS) {
    throw new BadRequestException("valuationReadyExcelWorkspace exceeds maximum allowed size");
  }
  return obj;
}

function sanitizeValuationReadyExcelWorkspaceForClient(raw: unknown | undefined | null): unknown {
  if (raw == null) return undefined;
  try {
    if (typeof raw === "string") {
      return JSON.parse(raw);
    }
    return jsonDeepClone(raw);
  } catch {
    return undefined;
  }
}

/** تواريخ قد تُخزَّن كنص في BSON قديم — يتجنّب ‎toISOString‎ على غير ‎Date‎ */
function mvProjectDateToIso(value: unknown): string {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString();
  }
  if (typeof value === "string" || typeof value === "number") {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  return new Date(0).toISOString();
}

/** مخرجات ‎$group / $sum‎ قد تكون ‎Long‎ أو ‎Int32‎ — نحوّلها لأعداد عادية لتسلسل JSON بأمان */
function toSafeNonNegativeInt(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, Math.trunc(value));
  }
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return Math.max(0, Math.trunc(n));
  }
  if (value != null && typeof (value as { valueOf?: () => unknown }).valueOf === "function") {
    const v = Number((value as { valueOf: () => unknown }).valueOf());
    if (Number.isFinite(v)) return Math.max(0, Math.trunc(v));
  }
  return 0;
}

/**
 * ‎$size‎ يفشل إن كان الحقل object وليس array.
 * ‎$ifNull‎ لا يكفي لأنه يُرجع الكائن كما هو. نتحقق بـ ‎$isArray‎ أولاً.
 */
function mongoSafeArraySize(fieldPath: string): Record<string, unknown> {
  return {
    $cond: [{ $isArray: fieldPath }, { $size: fieldPath }, 0],
  };
}

/**
 * عدّ صور الأصل سواء كانت مصفوفة قديمة أو كائن مصنّف:
 * ‎{ plate: {...}|null, other: [...], … }‎
 */
function mongoPicAssetImagesCount(fieldPath: string = "$images"): Record<string, unknown> {
  return {
    $cond: [
      { $isArray: fieldPath },
      { $size: fieldPath },
      {
        $cond: [
          { $eq: [{ $type: fieldPath }, "object"] },
          {
            $reduce: {
              input: { $objectToArray: fieldPath },
              initialValue: 0,
              in: {
                $add: [
                  "$$value",
                  {
                    $switch: {
                      branches: [
                        {
                          case: { $isArray: "$$this.v" },
                          then: { $size: "$$this.v" },
                        },
                        {
                          case: {
                            $and: [
                              { $ne: ["$$this.v", null] },
                              { $eq: [{ $type: "$$this.v" }, "object"] },
                            ],
                          },
                          then: 1,
                        },
                      ],
                      default: 0,
                    },
                  },
                ],
              },
            },
          },
          0,
        ],
      },
    ],
  };
}

/** عدد صور الأصل التي اختارها المستخدم صراحةً للتقرير. */
function mongoPicAssetReportImagesCount(): Record<string, unknown> {
  return {
    $size: {
      $filter: {
        input: mongoAssetPhotos(),
        as: "image",
        cond: { $eq: ["$$image.includeInReport", true] },
      },
    },
  };
}

type AssetImageFileRow = {
  _id: ObjectId;
  filename?: string;
  length?: number;
  uploadDate?: Date;
  metadata?: MvStoredFileMetadata;
};

function assetImageMirrorKey(picAssetId: unknown, sourceUrl: string): string {
  return `${String(picAssetId ?? "")}::${stableAssetImageSourceUrl(sourceUrl)}`;
}

/**
 * نسخ المعاينة (‎mv_files‎ ذات ‎sourceUrl‎) التي اختفت صورتها الأصلية من ‎assets.images‎.
 * الصورة المحفوظة كرابط داخل الأصل هي المرجع، ونسختها تُنشأ للتصدير والتنزيل فقط: إن حُذفت
 * الصورة (من النظام أو من تطبيق المعاينة مباشرة) لا يجوز أن تبقى نسختها محسوبة أو معروضة
 * أو مُصدَّرة. الملفات المرفوعة مباشرة (بلا ‎sourceUrl‎) لا تتأثر.
 */
async function staleAssetImageMirrorIds(db: Db, projectId: ObjectId): Promise<ObjectId[]> {
  const mirrors = await db
    .collection<AssetImageFileRow>(MV_FILES_FILES_COLLECTION)
    .find({
      "metadata.projectId": projectId,
      "metadata.scope": "asset-images",
      "metadata.picAssetId": { $exists: true, $ne: null },
      "metadata.sourceUrl": { $type: "string", $ne: "" },
    } as never)
    .project<{ _id: ObjectId; metadata?: { picAssetId?: unknown; sourceUrl?: string } }>({
      "metadata.picAssetId": 1,
      "metadata.sourceUrl": 1,
    })
    .toArray();
  if (mirrors.length === 0) return [];
  const assetIds = new Map<string, ObjectId>();
  for (const mirror of mirrors) {
    const id = tryCoerceToObjectId(mirror.metadata?.picAssetId);
    if (id) assetIds.set(id.toString(), id);
  }
  const live = new Set<string>();
  const assets = db
    .collection<AssetDoc>(ASSETS_COLLECTION)
    .find({ projectId, _id: { $in: [...assetIds.values()] }, ...MV_PHOTO_FOLDER_FILTER })
    .project<{ _id: ObjectId; images?: unknown }>({ images: 1 });
  for await (const asset of assets) {
    for (const image of flattenPicAssetImagesRaw(asset.images)) {
      const external = picAssetExternalImageUrl(image);
      if (external) live.add(assetImageMirrorKey(asset._id, external.url));
    }
  }
  return mirrors
    .filter((mirror) => !live.has(assetImageMirrorKey(mirror.metadata?.picAssetId, mirror.metadata?.sourceUrl ?? "")))
    .map((mirror) => mirror._id);
}

/** مرشّح ملفات صور الأصول الحية في المشروع — يُستخدم في كل عدّ وسرد وتنزيل ودمج. */
async function liveAssetImageFilesFilter(db: Db, projectId: ObjectId): Promise<Record<string, unknown>> {
  const stale = await staleAssetImageMirrorIds(db, projectId);
  return {
    "metadata.projectId": projectId,
    "metadata.scope": "asset-images",
    ...(stale.length > 0 ? { _id: { $nin: stale } } : {}),
  };
}

function isPicAssetVideoRef(image: unknown): boolean {
  if (!image || typeof image !== "object" || image instanceof ObjectId) return false;
  const row = image as { mediaType?: unknown; mimeType?: unknown; url?: unknown };
  return (
    String(row.mediaType ?? "").toLowerCase() === "video" ||
    /^video\//i.test(String(row.mimeType ?? "")) ||
    /\.(mp4|webm|mov|m4v|ogv|mkv)(\?|#|$)/i.test(String(row.url ?? ""))
  );
}

export type ProjectAssetImagesSummary = { total: number; selected: number; stamp: string };

/**
 * صور أصول المشروع كما يعرضها التقرير تماماً: اتحاد ‎assets.images‎ وملفات ‎mv_files‎ الحية
 * بعد توحيد الصورة الواحدة (نفس الملف أو نفس الرابط)، والصورة محددة للتقرير إن حُددت في أي
 * من المصدرين. كان العدّ السابق يأخذ الأكبر بين المصدرين: فبعد حذف صورة يظل العدد القديم من
 * المصدر الآخر، وإن توزعت الصور بين المصدرين يظهر عدد أقل من الفعلي.
 * ‎`stamp`‎ بصمة القائمة (الصور وترتيبها وتحديدها) لمعرفة إن كانت معاينة محفوظة قد تقادمت.
 */
async function summarizeProjectAssetImages(db: Db, projectId: ObjectId): Promise<ProjectAssetImagesSummary> {
  const filter = await liveAssetImageFilesFilter(db, projectId);
  const [assets, fileRows] = await Promise.all([
    db
      .collection<AssetDoc>(ASSETS_COLLECTION)
      .find({ projectId, ...MV_PHOTO_FOLDER_FILTER, ...picAssetImagesExistFilter() })
      .project<{ _id: ObjectId; images?: unknown }>({ images: 1 })
      .sort({ _id: 1 })
      .toArray(),
    db
      .collection<AssetImageFileRow>(MV_FILES_FILES_COLLECTION)
      .find(filter as never)
      .project<AssetImageFileRow>({
        filename: 1,
        uploadDate: 1,
        "metadata.picAssetId": 1,
        "metadata.sourceUrl": 1,
        "metadata.relativePath": 1,
        "metadata.originalFileName": 1,
        "metadata.mimeType": 1,
        "metadata.includeInReport": 1,
        "metadata.displayOrder": 1,
      })
      .sort({ _id: 1 })
      .toArray(),
  ]);

  const included = new Map<string, boolean>();
  const add = (key: string, selected: boolean) => included.set(key, included.get(key) === true || selected);
  const hash = createHash("sha256");

  for (const file of dedupeAssetImageFileDocs(fileRows)) {
    const meta = file.metadata;
    if (String(meta?.mimeType ?? "").toLowerCase().startsWith("video/")) continue;
    const sourceUrl = typeof meta?.sourceUrl === "string" ? meta.sourceUrl.trim() : "";
    const key = sourceUrl ? `url:${stableAssetImageSourceUrl(sourceUrl)}` : `file:${file._id.toString()}`;
    add(key, meta?.includeInReport === true);
    hash.update(`${key}|${meta?.includeInReport === true}|${meta?.displayOrder ?? ""}\n`);
  }
  for (const asset of assets) {
    for (const image of flattenPicAssetImagesRaw(asset.images)) {
      if (isPicAssetVideoRef(image)) continue;
      const external = picAssetExternalImageUrl(image);
      const fileId = external ? null : picAssetImageFileObjectId(image);
      if (!external && !fileId) continue;
      const key = external ? `url:${stableAssetImageSourceUrl(external.url)}` : `file:${fileId!.toString()}`;
      add(key, picAssetImageIncludeInReport(image));
      hash.update(`${asset._id.toString()}|${key}|${picAssetImageIncludeInReport(image)}\n`);
    }
  }

  let selected = 0;
  for (const value of included.values()) if (value) selected += 1;
  return { total: included.size, selected, stamp: hash.digest("hex").slice(0, 32) };
}

function emptyPicAssetImagesObject(): Record<string, unknown> {
  return {
    plate: null,
    odometer: null,
    brand: null,
    details: null,
    other: [],
  };
}

/**
 * يسطّح ‎images‎ إلى قائمة وسائط واحدة سواء كانت:
 * - مصفوفة قديمة ‎[...]‎
 * - أو كائن مصنّف ‎{ plate: obj|null, other: [...], … }‎
 */
function flattenPicAssetImagesRaw(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (!raw || typeof raw !== "object") return [];
  const out: unknown[] = [];
  for (const value of Object.values(raw as Record<string, unknown>)) {
    if (value == null) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item != null) out.push(item);
      }
      continue;
    }
    if (typeof value === "object") out.push(value);
  }
  return out;
}

function assetImageImportLeaves(raw: unknown): unknown[] {
  if (raw == null) return [];
  if (Array.isArray(raw)) return raw.flatMap(assetImageImportLeaves);
  if (raw instanceof ObjectId || typeof raw === "string") return [raw];
  if (typeof raw !== "object") return [];
  if ("url" in raw || "fileId" in raw || "_id" in raw) return [raw];
  return Object.values(raw).flatMap(assetImageImportLeaves);
}

/** هل عنصر الوسائط هو أحد المفاتيح (‎_id‎ أو ‎fileId‎ أو ‎url‎)؟ */
function mediaMatchesKey(item: unknown, keys: ReadonlySet<string>): boolean {
  if (item instanceof ObjectId || typeof item === "string") return keys.has(String(item));
  if (!item || typeof item !== "object") return false;
  const { _id, fileId, url } = item as { _id?: unknown; fileId?: unknown; url?: unknown };
  return [_id, fileId, url].some((value) => value != null && value !== "" && keys.has(String(value)));
}

/** ‎$pull‎ للعناصر المطابقة في قائمة الصور (مصفوفة أو كائن مصنّف)، أو ‎null‎ إن احتاجت القائمة استبدالًا كاملًا. */
function pullImagesByKeys(raw: unknown, keys: ReadonlySet<string>): Record<string, unknown> | null {
  const strings = [...keys];
  const values: unknown[] = [...strings, ...strings.filter((key) => ObjectId.isValid(key) && /^[a-f\d]{24}$/i.test(key)).map((key) => new ObjectId(key))];
  const condition = { $or: [{ _id: { $in: values } }, { fileId: { $in: values } }, { url: { $in: strings } }] };
  const lists: Array<[string, unknown[]]> = Array.isArray(raw)
    ? [["images", raw]]
    : isPicAssetCategorizedImagesObject(raw)
      ? Object.entries(raw).flatMap(([key, value]): Array<[string, unknown[]]> => (Array.isArray(value) ? [[`images.${key}`, value]] : []))
      : [];
  const pull: Record<string, unknown> = {};
  for (const [path, list] of lists) {
    const hits = list.filter((item) => mediaMatchesKey(item, keys));
    if (!hits.length) continue;
    if (hits.some((item) => !item || typeof item !== "object" || item instanceof ObjectId)) return null;
    pull[path] = condition;
  }
  return pull;
}

/** نفس القائمة بلا العناصر المطابقة (بنفس الشكل: مصفوفة أو كائن مصنّف). */
function imagesWithoutKeys(raw: unknown, keys: ReadonlySet<string>): unknown {
  if (Array.isArray(raw)) return raw.filter((item) => !mediaMatchesKey(item, keys));
  if (isPicAssetCategorizedImagesObject(raw)) {
    return Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, imagesWithoutKeys(value, keys)]));
  }
  return raw;
}

/** مفاتيح ‎Spaces‎ (‎publicId‎) في قائمة وسائط أصل (مصفوفة أو كائن مصنّف). */
function mediaPublicIds(raw: unknown): string[] {
  return assetImageImportLeaves(raw).flatMap((leaf) => {
    const id = leaf && typeof leaf === "object" ? (leaf as { publicId?: unknown }).publicId : undefined;
    return typeof id === "string" && id.length > 0 ? [id] : [];
  });
}

const PROJECT_ARCHIVE_COMPANY_RESTORE_DAYS = 30;

function addArchiveDays(value: Date, days: number): Date {
  return new Date(value.getTime() + days * 24 * 60 * 60 * 1000);
}

function addArchiveYears(value: Date, years: number): Date {
  const result = new Date(value);
  result.setUTCFullYear(result.getUTCFullYear() + years);
  return result;
}

function isPicAssetCategorizedImagesObject(raw: unknown): raw is Record<string, unknown> {
  return !!raw && typeof raw === "object" && !Array.isArray(raw);
}

/** يطبّق دالة على كل عنصر وسائط مع الحفاظ على شكل المصفوفة أو الكائن المصنّف. */
function mapPicAssetImagesStructure(
  raw: unknown,
  mapper: (image: unknown) => unknown,
): unknown {
  if (Array.isArray(raw)) return raw.map(mapper);
  if (!isPicAssetCategorizedImagesObject(raw)) return raw;
  const next: Record<string, unknown> = { ...raw };
  for (const [key, value] of Object.entries(raw)) {
    if (value == null) {
      next[key] = value;
      continue;
    }
    if (Array.isArray(value)) {
      next[key] = value.map(mapper);
      continue;
    }
    if (typeof value === "object") {
      next[key] = mapper(value);
    }
  }
  return next;
}

/** هوية ثابتة للصورة، تُستخدم لتحديث اختيار التقرير من دون استبدال بنية ‎images‎. */
function picAssetImageSelectionKeys(raw: unknown): string[] {
  const keys = new Set<string>();
  const addObjectId = (prefix: "file" | "id", value: unknown) => {
    if (value instanceof ObjectId) {
      keys.add(`${prefix}:${value.toString()}`);
      return;
    }
    if (typeof value === "string" && ObjectId.isValid(value)) {
      keys.add(`${prefix}:${value}`);
    }
  };
  const addUrl = (value: unknown) => {
    if (typeof value !== "string") return;
    const url = value.trim();
    if (url) keys.add(`url:${url}`);
  };

  if (raw instanceof ObjectId) {
    addObjectId("file", raw);
    return Array.from(keys);
  }
  if (typeof raw === "string") {
    addObjectId("file", raw);
    return Array.from(keys);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];

  const row = raw as { fileId?: unknown; _id?: unknown; url?: unknown };
  addObjectId("file", row.fileId);
  addObjectId("id", row._id);
  addUrl(row.url);
  return Array.from(keys);
}

function picAssetImagePrimarySelectionKey(raw: unknown): string | null {
  const keys = picAssetImageSelectionKeys(raw);
  return keys.find((key) => key.startsWith("id:")) ??
    keys.find((key) => key.startsWith("file:")) ??
    keys.find((key) => key.startsWith("url:")) ??
    null;
}

/**
 * يحلل تحديثات اختيار التقرير فقط. لا نقبل تغيير الوسيط نفسه عبر هذا المسار؛
 * الهوية وحالة ‎includeInReport‎ هما الحقلان الوحيدان المسموح بهما.
 */
function parsePicAssetImageReportSelections(raw: unknown): Map<string, boolean> {
  if (!Array.isArray(raw)) {
    throw new BadRequestException("imageReportSelections must be an array");
  }
  const selections = new Map<string, boolean>();
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new BadRequestException("Invalid imageReportSelections entry");
    }
    const includeInReport = (item as { includeInReport?: unknown }).includeInReport;
    if (typeof includeInReport !== "boolean") {
      throw new BadRequestException("imageReportSelections.includeInReport must be a boolean");
    }
    const keys = picAssetImageSelectionKeys(item);
    if (keys.length === 0) {
      throw new BadRequestException("imageReportSelections entry requires a valid image identity");
    }
    for (const key of keys) selections.set(key, includeInReport);
  }
  if (selections.size === 0) {
    throw new BadRequestException("imageReportSelections cannot be empty");
  }
  return selections;
}

/** يحدّث ‎includeInReport‎ مع الاحتفاظ بالمصفوفة أو الكائن المصنّف كما هو. */
function applyPicAssetImageReportSelections(
  raw: unknown,
  selections: ReadonlyMap<string, boolean>,
): { next: unknown; changed: boolean; matched: number } {
  let changed = false;
  let matched = 0;
  const next = mapPicAssetImagesStructure(raw, (image) => {
    const includeInReport = picAssetImageSelectionKeys(image)
      .map((key) => selections.get(key))
      .find((value): value is boolean => typeof value === "boolean");
    if (includeInReport === undefined) return image;
    matched++;

    const current =
      image && typeof image === "object" && !(image instanceof ObjectId)
        ? (image as { includeInReport?: unknown }).includeInReport
        : undefined;
    if (current === includeInReport) return image;

    changed = true;
    if (image instanceof ObjectId) {
      return { fileId: image, includeInReport };
    }
    if (typeof image === "string" && ObjectId.isValid(image)) {
      return { fileId: image, includeInReport };
    }
    if (image && typeof image === "object") {
      return { ...(image as object), includeInReport };
    }
    return image;
  });
  return { next, changed, matched };
}

/**
 * Reconciles a legacy flattened `images` PATCH against a categorized source.
 * The public UI receives a flat list for display, but that list must never
 * replace the categorized source structure. A subset is treated as deletion;
 * `includeInReport` is applied in place; ordering remains owned by the source.
 */
function reconcileCategorizedPicAssetImagesPatch(
  current: unknown,
  incoming: unknown,
): { next: unknown; changed: boolean } | null {
  if (!isPicAssetCategorizedImagesObject(current) || !Array.isArray(incoming)) return null;

  const currentIds = new Set<string>();
  const keyToCurrentId = new Map<string, string>();
  for (const image of flattenPicAssetImagesRaw(current)) {
    const currentId = picAssetImagePrimarySelectionKey(image);
    if (!currentId || currentIds.has(currentId)) return null;
    currentIds.add(currentId);
    for (const key of picAssetImageSelectionKeys(image)) {
      const existingId = keyToCurrentId.get(key);
      if (existingId && existingId !== currentId) return null;
      keyToCurrentId.set(key, currentId);
    }
  }

  const keptIds = new Set<string>();
  const selectionRows: unknown[] = [];
  for (const image of incoming) {
    const keys = picAssetImageSelectionKeys(image);
    const currentId = keys.map((key) => keyToCurrentId.get(key)).find(Boolean);
    if (!currentId || keptIds.has(currentId)) return null;
    keptIds.add(currentId);
    if (
      image &&
      typeof image === "object" &&
      typeof (image as { includeInReport?: unknown }).includeInReport === "boolean"
    ) {
      selectionRows.push(image);
    }
  }

  const removedIds = new Set(Array.from(currentIds).filter((id) => !keptIds.has(id)));
  let next: unknown = current;
  let changed = false;
  if (removedIds.size > 0) {
    const removed = removePicAssetImagesBySelectionKeys(next, removedIds);
    next = removed.next;
    changed = removed.changed;
  }
  if (selectionRows.length > 0) {
    const applied = applyPicAssetImageReportSelections(
      next,
      parsePicAssetImageReportSelections(selectionRows),
    );
    next = applied.next;
    changed = changed || applied.changed;
  }
  return { next, changed };
}

function picAssetImagesExistFilter(): Record<string, unknown> {
  return {
    images: { $exists: true, $nin: [null, []] },
  };
}

function picAssetImageMatchesFileId(image: unknown, fileId: ObjectId): boolean {
  if (image instanceof ObjectId) return image.equals(fileId);
  if (typeof image === "string") return image === fileId.toString();
  const oid = picAssetImageFileObjectId(image);
  return !!oid && oid.equals(fileId);
}

/** يزيل الصور المطابقة مع الحفاظ على شكل المصفوفة أو الكائن المصنّف. */
function removePicAssetImagesWhere(
  raw: unknown,
  matches: (image: unknown) => boolean,
): { next: unknown; changed: boolean } {
  let changed = false;
  if (Array.isArray(raw)) {
    const next = raw.filter((image) => {
      const keep = !matches(image);
      if (!keep) changed = true;
      return keep;
    });
    return { next, changed };
  }
  if (!isPicAssetCategorizedImagesObject(raw)) {
    return { next: raw, changed: false };
  }
  const next: Record<string, unknown> = { ...raw };
  for (const [key, value] of Object.entries(raw)) {
    if (value == null) continue;
    if (Array.isArray(value)) {
      const filtered = value.filter((image) => {
        const keep = !matches(image);
        if (!keep) changed = true;
        return keep;
      });
      next[key] = filtered;
      continue;
    }
    if (typeof value === "object" && matches(value)) {
      next[key] = key === "other" ? [] : null;
      changed = true;
    }
  }
  return { next, changed };
}

/** Removes images by their stable external/GridFS identity without flattening categories. */
function removePicAssetImagesBySelectionKeys(
  raw: unknown,
  removeKeys: ReadonlySet<string>,
): { next: unknown; changed: boolean } {
  const shouldRemove = (image: unknown) => {
    const key = picAssetImagePrimarySelectionKey(image);
    return key != null && removeKeys.has(key);
  };
  let changed = false;
  if (Array.isArray(raw)) {
    const next = raw.filter((image) => {
      const keep = !shouldRemove(image);
      if (!keep) changed = true;
      return keep;
    });
    return { next, changed };
  }
  if (!isPicAssetCategorizedImagesObject(raw)) return { next: raw, changed: false };

  const next: Record<string, unknown> = { ...raw };
  for (const [key, value] of Object.entries(raw)) {
    if (value == null) continue;
    if (Array.isArray(value)) {
      next[key] = value.filter((image) => {
        const keep = !shouldRemove(image);
        if (!keep) changed = true;
        return keep;
      });
      continue;
    }
    if (typeof value === "object" && shouldRemove(value)) {
      next[key] = key === "other" ? [] : null;
      changed = true;
    }
  }
  return { next, changed };
}

/** موضع وسيط داخل ‎`images`‎/‎`voiceNotes`‎: خانة التصنيف (أو ‎null‎ للمصفوفة) وترتيبه فيها. */
type PicAssetMediaPlacement = { slot: string | null; index: number | null; image: unknown };

/** يحدد مواضع الوسائط المطابقة دون تغيير البنية (مصفوفة أو كائن مصنّف). */
function locatePicAssetMedia(raw: unknown, match: (image: unknown) => boolean): PicAssetMediaPlacement[] {
  const found: PicAssetMediaPlacement[] = [];
  if (Array.isArray(raw)) {
    raw.forEach((image, index) => { if (image != null && match(image)) found.push({ slot: null, index, image }); });
    return found;
  }
  if (!isPicAssetCategorizedImagesObject(raw)) return found;
  for (const [slot, value] of Object.entries(raw)) {
    if (value == null) continue;
    if (Array.isArray(value)) {
      value.forEach((image, index) => { if (image != null && match(image)) found.push({ slot, index, image }); });
    } else if (typeof value === "object" && match(value)) {
      found.push({ slot, index: null, image: value });
    }
  }
  return found;
}

/** الوسائط الموجودة في ‎`previous`‎ والغائبة عن ‎`next`‎ (بأي من هوياتها الثابتة). */
function removedPicAssetMedia(previous: unknown, next: unknown): PicAssetMediaPlacement[] {
  const kept = new Set<string>();
  for (const image of flattenPicAssetImagesRaw(next)) {
    for (const key of picAssetImageSelectionKeys(image)) kept.add(key);
  }
  return locatePicAssetMedia(previous, (image) => {
    const keys = picAssetImageSelectionKeys(image);
    return keys.length > 0 && !keys.some((key) => kept.has(key));
  });
}

/** يعيد وسيطاً إلى خانته وترتيبه الأصليين؛ إن شُغلت الخانة المفردة يُضاف إلى ‎`other`‎. */
function restorePicAssetMediaPlacement(
  raw: unknown,
  placement: PicAssetMediaPlacement,
): { next: unknown; changed: boolean } {
  const keys = picAssetImageSelectionKeys(placement.image);
  const exists = flattenPicAssetImagesRaw(raw).some((image) =>
    picAssetImageSelectionKeys(image).some((key) => keys.includes(key)));
  if (exists) return { next: raw, changed: false };
  const insert = (list: unknown[], index: number | null) => {
    const copy = [...list];
    copy.splice(index == null ? copy.length : Math.max(0, Math.min(index, copy.length)), 0, placement.image);
    return copy;
  };
  if (Array.isArray(raw) || (raw == null && placement.slot == null)) {
    return { next: insert(Array.isArray(raw) ? raw : [], placement.slot == null ? placement.index : null), changed: true };
  }
  const next: Record<string, unknown> = isPicAssetCategorizedImagesObject(raw)
    ? { ...raw }
    : { plate: null, odometer: null, brand: null, details: null, other: [] };
  const slot = placement.slot ?? "other";
  const current = next[slot];
  if (Array.isArray(current)) {
    next[slot] = insert(current, placement.index);
  } else if (current == null) {
    next[slot] = placement.index != null || slot === "other" ? [placement.image] : placement.image;
  } else {
    next.other = insert(Array.isArray(next.other) ? next.other : [], null);
  }
  return { next, changed: true };
}

function picAssetMediaLabel(image: unknown, fallback: string): string {
  if (image && typeof image === "object" && !(image instanceof ObjectId)) {
    const row = image as { name?: unknown; fileName?: unknown; filename?: unknown; url?: unknown };
    for (const value of [row.name, row.fileName, row.filename]) {
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    if (typeof row.url === "string" && row.url.trim()) {
      const tail = row.url.split(/[?#]/)[0]!.split("/").pop() ?? "";
      try { return decodeURIComponent(tail) || fallback; } catch { return tail || fallback; }
    }
  }
  return fallback;
}

/**
 * إضافة صورة جديدة بأمان ذري (aggregation pipeline):
 * - مصفوفة قديمة ← concat إلى images
 * - كائن مصنّف (حتى لو other=null) ← يضمن other كمصفوفة ثم يضيف إليها
 * يتجنّب فشل ‎$push‎ عندما يكون ‎images.other‎ من نوع null.
 */
function buildAppendPicAssetImageUpdate(
  _existingImages: unknown,
  imageDoc: Record<string, unknown>,
  now: Date,
): Record<string, unknown>[] {
  const emptyCats = {
    plate: null,
    odometer: null,
    brand: null,
    details: null,
    other: [] as unknown[],
  };
  return [
    {
      $set: {
        updatedAt: now,
        images: {
          $cond: [
            { $isArray: "$images" },
            { $concatArrays: ["$images", [imageDoc]] },
            {
              $let: {
                vars: {
                  base: {
                    $mergeObjects: [
                      emptyCats,
                      {
                        $cond: [
                          { $eq: [{ $type: "$images" }, "object"] },
                          "$images",
                          {},
                        ],
                      },
                    ],
                  },
                },
                in: {
                  $mergeObjects: [
                    "$$base",
                    {
                      other: {
                        $concatArrays: [
                          {
                            $cond: [
                              { $isArray: "$$base.other" },
                              "$$base.other",
                              [],
                            ],
                          },
                          [imageDoc],
                        ],
                      },
                    },
                  ],
                },
              },
            },
          ],
        },
      },
    },
  ];
}

function mvProjectIdString(project: { _id?: unknown }): string | null {
  const id = project?._id;
  if (id == null) return null;
  if (id instanceof ObjectId) return id.toString();
  if (typeof id === "string" || typeof id === "number") return String(id);
  if (typeof (id as { toString?: () => string }).toString === "function") {
    return (id as { toString: () => string }).toString();
  }
  return null;
}

const DEFAULT_PROJECT_SUBFOLDERS = [
  "1.ملفات العميل",
  "2.صور المعاينة",
  "3.اعداد مسودة التقرير و حسابات القيمة",
  "4.التقرير بالتوقيع",
  "5.ملفات التسليم النهائية",
] as const;

const DEFAULT_PHOTOS_SUBFOLDER_NAME = "2.صور المعاينة";

const ASSET_TYPE_VALUES: readonly AssetType[] = [
  "vehicles",
  "machinery",
  "electronics",
  "furniture",
  "other",
] as const;
const ASSET_TYPE_SET = new Set<string>(ASSET_TYPE_VALUES);

const DEFAULT_COLUMN_WIDTH = 160;
const MIN_COLUMN_WIDTH = 84;
const MAX_COLUMN_WIDTH = 480;
const ALLOWED_FONT_FAMILIES = new Set([
  "default",
  "sans",
  "display",
  "serif",
  "mono",
]);
const ALLOWED_FONT_WEIGHTS = new Set(["normal", "bold"]);
const ALLOWED_TEXT_ALIGN = new Set(["start", "center", "end"]);
const ALLOWED_COLUMN_FORMATS = new Set([
  "general",
  "number",
  "currency",
  "percent",
  "date",
]);

/** دعم الترحيل: حقل ‎`parent`‎ والقديم ‎`parentSubProjectId`‎ */
function getParentIdFromDoc(
  sub: Pick<MvSubProjectDoc, "parent"> & { parentSubProjectId?: ObjectId },
): ObjectId | null | undefined {
  if (sub.parent !== undefined && sub.parent !== null) {
    return sub.parent;
  }
  if (sub.parent === null) return null;
  const legacy = (sub as { parentSubProjectId?: ObjectId }).parentSubProjectId;
  return legacy;
}

function isRootSubProject(
  sub: Pick<MvSubProjectDoc, "parent"> & { parentSubProjectId?: ObjectId },
): boolean {
  const p = getParentIdFromDoc(sub);
  return p === undefined || p === null;
}

/** الهوية الأصلية بعد التوليد: ‎lable‎ ثابت. ‎name‎ احتياط للوثائق القديمة بلا ‎lable‎. */
function picAssetLabel(pic: { lable?: unknown; name?: unknown }): string {
  const label = typeof pic.lable === "string" ? pic.lable.trim() : "";
  if (label) return label;
  return typeof pic.name === "string" ? pic.name.trim() : "";
}

/** اسم الأصل للعرض والتحديث: ‎assets.name‎ فقط، مع احتياط ‎lable‎ للوثائق القديمة. */
function picAssetDisplayName(pic: { name?: unknown; lable?: unknown }): string {
  const name = typeof pic.name === "string" ? pic.name.trim() : "";
  if (name) return name;
  return typeof pic.lable === "string" ? pic.lable.trim() : "";
}

/** لا يُستبدل ‎lable‎ بعد التوليد. إن كان فارغاً يُثبَّت مرة واحدة من الاسم الحالي. */
function picAssetLableFreezePatch(pic: { lable?: unknown; name?: unknown }): { lable: string } | Record<string, never> {
  const existing = typeof pic.lable === "string" ? pic.lable.trim() : "";
  if (existing) return {};
  const frozen = typeof pic.name === "string" ? pic.name.trim() : "";
  return frozen ? { lable: frozen } : {};
}

/** إعادة التوليد تملأ ‎name‎/‎lable‎ فقط إن كانا فارغين — لا تُستبدل القيم الموجودة. */
function generatedAssetIdentityPatch(
  doc: { name?: unknown; lable?: unknown },
  folder: string,
): { name?: string; lable?: string } {
  const existingLable = typeof doc.lable === "string" ? doc.lable.trim() : "";
  const existingName = typeof doc.name === "string" ? doc.name.trim() : "";
  const patch: { name?: string; lable?: string } = {};
  if (!existingLable) patch.lable = folder;
  if (!existingName) patch.name = folder;
  return patch;
}

function picAssetLabelFilter(label: string): Filter<AssetDoc> {
  return {
    $or: [
      { lable: label },
      { lable: null, name: label },
      { lable: { $exists: false }, name: label },
    ],
  } as Filter<AssetDoc>;
}

/** مطابقة صف ‎mv‎ مع مجلد الصور في ‎assets‎ عبر ‎(parent, lable)‎. */
function picMatchKeyForMvSub(sub: MvSubProjectMongoDoc): string | null {
  const p = getParentIdFromDoc(sub);
  if (p == null) return null;
  return `${p.toString()}\u001f${normalizeSubProjectName(sub.name)}`;
}

function picMatchKeyForPicDoc(pic: { parent?: ObjectId | null; lable?: string | null; name?: string | null }): string {
  const par = pic.parent;
  const nm = picAssetLabel(pic);
  if (par == null) {
    return `__\u001f${normalizeSubProjectName(nm)}`;
  }
  return `${par.toString()}\u001f${normalizeSubProjectName(nm)}`;
}

async function buildPicAssetDocument(
  db: Db,
  projectId: ObjectId,
  parentFolderId: ObjectId,
  lable: string,
  now: Date,
  createdBy: ObjectId | null,
): Promise<AssetDoc> {
  const id = new ObjectId();
  const [valTechId] = await reserveValTechIds(db, 1);
  return {
    _id: id,
    assetId: id.toString(),
    projectId,
    assetType: "other",
    rawData: {},
    normalizedData: {},
    importedAt: now,
    updatedAt: now,
    status: "pending_review",
    parent: parentFolderId,
    name: lable,
    lable,
    client_code: null,
    employer: null,
    val_tech_id: valTechId!,
    isAssetFolder: true,
    writtenDescription: null,
    condition: null,
    subAssetType: null,
    quantity: null,
    brand: null,
    code: null,
    model: null,
    manufactureYear: null,
    kilometersDriven: null,
    isPresent: false,
    createdBy,
    images: emptyPicAssetImagesObject(),
    voiceNotes: [],
    isDone: false,
    createdAt: now,
    assetDescription: null,
    category: null,
    type: null,
    asset_location: null,
    asset_source: resolveAssetSource({ sheetName: null, rawData: {} }),
  };
}

/**
 * لكل مجلد ‎mv‎ تحت ‎parentFolderId‎: إن لم يوجد سجل مجلد صور مطابق في ‎assets‎ يُنشأ السجل.
 */
async function backfillMissingPicAssets(
  db: Awaited<ReturnType<typeof getMongoDb>>,
  projectId: ObjectId,
  parentFolderId: ObjectId,
  names: string[],
  createdBy: ObjectId | null,
) {
  if (names.length === 0) return;
  const now = new Date();
  const sp = db.collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION);
  const pa = db.collection<AssetDoc>(ASSETS_COLLECTION);
  const queryNames = Array.from(
    new Set(names.map((n) => normalizeSubProjectName(n)).filter(Boolean)),
  );
  if (queryNames.length === 0) return;
  const subs = await sp
    .find({
      projectId,
      $or: [
        { parent: parentFolderId },
        { parentSubProjectId: parentFolderId } as Record<string, unknown>,
      ],
      name: { $in: queryNames },
    })
    .toArray();
  for (const sub of subs) {
    const parentRef = getParentIdFromDoc(sub) ?? parentFolderId;
    const has = await pa.findOne({
      projectId,
      parent: parentRef,
      ...MV_PHOTO_FOLDER_FILTER,
      ...picAssetLabelFilter(sub.name),
    });
    if (has) continue;
    await pa.insertOne(
      await buildPicAssetDocument(db, projectId, parentRef, sub.name, now, createdBy),
    );
  }
}

function filterSubProjectsForInspector(
  subs: MvSubProjectMongoDoc[],
  photosName: string,
): MvSubProjectMongoDoc[] {
  if (subs.length === 0) return subs;
  const byId = new Map(subs.map((s) => [s._id.toString(), s]));
  const photosRoot = subs.find((s) => isRootSubProject(s) && s.name === photosName);
  if (!photosRoot) return subs;
  const photosId = photosRoot._id;
  return subs.filter((s) => isUnderOrIsPhotos(s, photosId, byId));
}

function isUnderOrIsPhotos(
  s: MvSubProjectMongoDoc,
  photosId: ObjectId,
  byId: Map<string, MvSubProjectMongoDoc>,
): boolean {
  if (s._id.equals(photosId)) return true;
  const seen = new Set<string>();
  let cur: MvSubProjectMongoDoc | undefined = s;
  while (cur) {
    const p = getParentIdFromDoc(cur);
    if (p === undefined || p === null) {
      return false;
    }
    if (p.equals(photosId)) return true;
    if (seen.has(cur._id.toString())) return false;
    seen.add(cur._id.toString());
    cur = byId.get(p.toString());
  }
  return false;
}

type FolderTreeEntry = { _id: string; name: string; parent: string | null };

function filterFolderEntriesForInspector(
  entries: FolderTreeEntry[],
  photosName: string,
): FolderTreeEntry[] {
  if (entries.length === 0) return entries;
  const byId = new Map(entries.map((e) => [e._id, e]));
  const photosRoot = entries.find((e) => e.parent == null && e.name === photosName);
  if (!photosRoot) return entries;
  const photosId = photosRoot._id;
  return entries.filter((e) => isEntryUnderOrIsPhotos(e, photosId, byId));
}

function isEntryUnderOrIsPhotos(
  e: FolderTreeEntry,
  photosId: string,
  byId: Map<string, FolderTreeEntry>,
): boolean {
  if (e._id === photosId) return true;
  const seen = new Set<string>();
  let cur: FolderTreeEntry | undefined = e;
  while (cur) {
    if (cur.parent == null) {
      return false;
    }
    if (cur.parent === photosId) return true;
    if (seen.has(cur._id)) return false;
    seen.add(cur._id);
    cur = byId.get(cur.parent);
  }
  return false;
}

function toObjectIdListFromStringIds(
  fieldLabel: "images" | "voiceNotes",
  ids: string[] | undefined,
): ObjectId[] | undefined {
  if (ids === undefined) return undefined;
  const out: ObjectId[] = [];
  for (const raw of ids) {
    if (typeof raw !== "string" || !ObjectId.isValid(raw)) {
      throw new BadRequestException(`Invalid id in ${fieldLabel}`);
    }
    out.push(new ObjectId(raw));
  }
  return out;
}

function gridFsIdArrayToStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (item instanceof ObjectId) out.push(item.toString());
    else if (typeof item === "string" && ObjectId.isValid(item)) out.push(item);
  }
  return out;
}

/** تطبيع ‎assetType‎ من أنظمة خارجية (‎"vehicle"‎) إلى قيم ‎AssetType‎ في التطبيق */
function normalizeAssetTypeForApi(raw: unknown): AssetType {
  if (raw === undefined || raw === null) return "other";
  const s = String(raw).toLowerCase().trim();
  if (s === "vehicle" || s === "vehicles" || s === "car" || s === "cars") return "vehicles";
  if (s === "machine" || s === "machinery" || s === "industrial") return "machinery";
  if (s === "electronic" || s === "electronics" || s === "it") return "electronics";
  if (s === "furniture" || s === "furnitures") return "furniture";
  if (typeof raw === "string" && ASSET_TYPE_SET.has(raw)) return raw as AssetType;
  if (s === "other" || s === "") return "other";
  return "other";
}

function coerceNumberishField(v: unknown): number | string | null {
  if (v == null) return null;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const t = v.trim();
    if (t === "") return null;
    const n = Number(t);
    if (Number.isFinite(n)) return n;
    return t;
  }
  return null;
}

/**
 * ‎images‎ في ‎DB‎:
 * - مصفوفة قديمة ‎ObjectId[]‎ / كائنات وسائط
 * - أو كائن مصنّف ‎{ plate, odometer, brand, details, other }‎ (قيمة واحدة أو مصفوفة لكل فئة)
 */
function assetImageOriginalFilename(rawUrl: string): string | null {
  try {
    const path = new URL(rawUrl).pathname;
    const name = path.split("/").filter(Boolean).at(-1)?.trim().toLowerCase() ?? "";
    return name || null;
  } catch {
    const name = rawUrl.split(/[?#]/, 1)[0]?.split("/").at(-1)?.trim().toLowerCase() ?? "";
    return name || null;
  }
}

function isDigitalOceanAssetImage(raw: unknown): boolean {
  const url = raw && typeof raw === "object" ? (raw as { url?: unknown }).url : null;
  return typeof url === "string" && /(^|[/.])digitaloceanspaces\.com(?:[/:]|$)/i.test(url);
}

/**
 * أثناء ترحيل الصور من Cloudinary إلى Spaces أُضيفت أحياناً نسخة Spaces إلى
 * ‎assets.images‎ بدلاً من استبدال نسخة Cloudinary. كلا الرابطين يحملان اسم
 * الملف الأصلي نفسه، أي أنهما صورة واحدة وليستا صورتين للمستخدم. نقرأ نسخة
 * DigitalOcean فقط (والأقدم عند وجود نسخ DO متعددة) حتى لا يصل التكرار للواجهة.
 */
function dedupePicAssetImageMirrors(raw: unknown): unknown[] {
  const list = flattenPicAssetImagesRaw(raw);
  if (list.length === 0) return [];
  const byFilename = new Map<string, number[]>();
  list.forEach((item, index) => {
    const url = item && typeof item === "object" ? (item as { url?: unknown }).url : null;
    if (typeof url !== "string") return;
    const filename = assetImageOriginalFilename(url);
    if (!filename) return;
    const indexes = byFilename.get(filename);
    if (indexes) indexes.push(index);
    else byFilename.set(filename, [index]);
  });

  const keep = new Set(list.map((_, index) => index));
  for (const indexes of byFilename.values()) {
    if (indexes.length < 2) continue;
    const preferred =
      indexes.find((index) => isDigitalOceanAssetImage(list[index])) ??
      indexes[0];
    // لا ندمج ملفات متشابهة الاسم من نفس المصدر؛ الحذف خاص بنسخ الترحيل حيث
    // توجد نسخة DigitalOcean مؤكدة للصورة.
    if (!isDigitalOceanAssetImage(list[preferred])) continue;
    for (const index of indexes) {
      if (index !== preferred) keep.delete(index);
    }
  }
  return list.filter((_, index) => keep.has(index));
}

function serializePicAssetImages(raw: unknown): Array<
  | { fileId: string; url?: undefined; publicId?: string; _id?: string; createdAt?: string; includeInReport?: boolean }
  | {
      url: string;
      fileId?: undefined;
      publicId?: string;
      _id?: string;
      createdAt?: string;
      mediaType?: string;
      mimeType?: string;
      duration?: number | null;
      thumbnailUrl?: string | null;
      includeInReport?: boolean;
    }
> {
  // يقبل المصفوفة القديمة والكائن المصنّف؛ الواجهة تبقى مصفوفة مسطّحة.
  if (!Array.isArray(raw) && !isPicAssetCategorizedImagesObject(raw)) return [];
  const out: Array<
    | { fileId: string; url?: undefined; publicId?: string; _id?: string; createdAt?: string; includeInReport?: boolean }
    | {
        url: string;
        fileId?: undefined;
        publicId?: string;
        _id?: string;
        createdAt?: string;
        mediaType?: string;
        mimeType?: string;
        duration?: number | null;
        thumbnailUrl?: string | null;
        includeInReport?: boolean;
      }
  > = [];
  for (const item of dedupePicAssetImageMirrors(raw)) {
    if (item instanceof ObjectId) {
      out.push({ fileId: item.toString() });
      continue;
    }
    if (typeof item === "string" && ObjectId.isValid(item)) {
      out.push({ fileId: item });
      continue;
    }
    if (item && typeof item === "object" && "fileId" in (item as object) && !("url" in (item as object))) {
      const fid = (item as { fileId?: unknown }).fileId;
      const fileId =
        fid instanceof ObjectId
          ? fid.toString()
          : typeof fid === "string" && ObjectId.isValid(fid)
            ? fid
            : "";
      if (!fileId) continue;
      const row: (typeof out)[number] = { fileId };
      if (typeof (item as { includeInReport?: unknown }).includeInReport === "boolean") {
        (row as { includeInReport?: boolean }).includeInReport = (
          item as { includeInReport: boolean }
        ).includeInReport;
      }
      out.push(row);
      continue;
    }
    if (item && typeof item === "object" && "url" in (item as object)) {
      const u = (item as { url?: unknown }).url;
      if (typeof u === "string" && u.length > 0) {
        const o = item as {
          url: string;
          publicId?: unknown;
          _id?: unknown;
          createdAt?: unknown;
          mediaType?: unknown;
          mimeType?: unknown;
          duration?: unknown;
          thumbnailUrl?: unknown;
          includeInReport?: unknown;
        };
        const row: (typeof out)[number] = {
          url: o.url,
          publicId: typeof o.publicId === "string" ? o.publicId : undefined,
          _id:
            o._id instanceof ObjectId
              ? o._id.toString()
              : typeof o._id === "string"
                ? o._id
                : undefined,
          createdAt:
            o.createdAt instanceof Date
              ? o.createdAt.toISOString()
              : typeof o.createdAt === "string"
                ? o.createdAt
                : undefined,
        };
        if (typeof o.mediaType === "string" && o.mediaType.length > 0) {
          (row as { mediaType?: string }).mediaType = o.mediaType;
        }
        if (typeof o.mimeType === "string" && o.mimeType.length > 0) {
          (row as { mimeType?: string }).mimeType = o.mimeType;
        }
        if (o.duration === null) {
          (row as { duration?: number | null }).duration = null;
        } else if (typeof o.duration === "number" && Number.isFinite(o.duration)) {
          (row as { duration?: number | null }).duration = o.duration;
        } else if (typeof o.duration === "string" && o.duration.trim() !== "" && Number.isFinite(Number(o.duration))) {
          (row as { duration?: number | null }).duration = Number(o.duration);
        }
        if (o.thumbnailUrl === null) {
          (row as { thumbnailUrl?: string | null }).thumbnailUrl = null;
        } else if (typeof o.thumbnailUrl === "string" && o.thumbnailUrl.length > 0) {
          (row as { thumbnailUrl?: string | null }).thumbnailUrl = o.thumbnailUrl;
        }
        if (typeof o.includeInReport === "boolean") {
          (row as { includeInReport?: boolean }).includeInReport = o.includeInReport;
        }
        out.push(row);
      }
    }
  }
  return out;
}

/**
 * ‎voiceNotes‎: ‎ObjectId[]‎ (GridFS) أو كائنات ‎{ url, publicId, duration?, … }‎
 */
function serializePicAssetVoiceNotes(raw: unknown): Array<
  | { fileId: string; url?: undefined; publicId?: string; _id?: string; createdAt?: string; duration?: number }
  | {
      url: string;
      fileId?: undefined;
      publicId?: string;
      _id?: string;
      createdAt?: string;
      duration?: number;
    }
> {
  if (!Array.isArray(raw)) return [];
  const out: Array<
    | { fileId: string; url?: undefined; publicId?: string; _id?: string; createdAt?: string; duration?: number }
    | {
        url: string;
        fileId?: undefined;
        publicId?: string;
        _id?: string;
        createdAt?: string;
        duration?: number;
      }
  > = [];
  for (const item of raw) {
    if (item instanceof ObjectId) {
      out.push({ fileId: item.toString() });
      continue;
    }
    if (typeof item === "string" && ObjectId.isValid(item)) {
      out.push({ fileId: item });
      continue;
    }
    if (item && typeof item === "object" && "url" in (item as object)) {
      const u = (item as { url?: unknown }).url;
      if (typeof u === "string" && u.length > 0) {
        const o = item as {
          url: string;
          publicId?: unknown;
          _id?: unknown;
          createdAt?: unknown;
          duration?: unknown;
        };
        const dur = o.duration;
        out.push({
          url: o.url,
          publicId: typeof o.publicId === "string" ? o.publicId : undefined,
          _id:
            o._id instanceof ObjectId
              ? o._id.toString()
              : typeof o._id === "string"
                ? o._id
                : undefined,
          createdAt:
            o.createdAt instanceof Date
              ? o.createdAt.toISOString()
              : typeof o.createdAt === "string"
                ? o.createdAt
                : undefined,
          duration:
            typeof dur === "number" && Number.isFinite(dur)
              ? dur
              : typeof dur === "string" && /^\d+(\.\d+)?$/.test(dur)
                ? Number(dur)
                : undefined,
        });
      }
    }
  }
  return out;
}

/**
 * تخزين ‎DB‎: ‎ObjectId‎ أو كائن وسائط خارجي يحتوي ‎url‎.
 * يقبل مصفوفة قديمة أو كائن مصنّف ‎{ plate, other, … }‎.
 */
function normalizePicAssetMediaArrayForPatch(
  raw: unknown,
  field: "images" | "voiceNotes",
): (ObjectId | Record<string, unknown>)[] | Record<string, unknown> {
  if (field === "images" && isPicAssetCategorizedImagesObject(raw)) {
    const out: Record<string, unknown> = { ...emptyPicAssetImagesObject() };
    for (const [key, value] of Object.entries(raw)) {
      if (value == null) {
        out[key] = null;
        continue;
      }
      if (Array.isArray(value)) {
        out[key] = normalizePicAssetMediaArrayForPatch(value, field);
        continue;
      }
      if (typeof value === "object") {
        const one = normalizePicAssetMediaArrayForPatch([value], field);
        out[key] = Array.isArray(one) && one.length > 0 ? one[0] : null;
        continue;
      }
      out[key] = null;
    }
    // احتفظ بأي مفاتيح فئات إضافية غير القياسية
    for (const key of Object.keys(raw)) {
      if (!(key in out)) {
        const value = raw[key];
        if (value == null) out[key] = null;
        else if (Array.isArray(value)) out[key] = normalizePicAssetMediaArrayForPatch(value, field);
        else if (typeof value === "object") {
          const one = normalizePicAssetMediaArrayForPatch([value], field);
          out[key] = Array.isArray(one) && one.length > 0 ? one[0] : null;
        }
      }
    }
    return out;
  }
  if (!Array.isArray(raw)) {
    throw new BadRequestException(`${field} must be an array`);
  }
  const out: (ObjectId | Record<string, unknown>)[] = [];
  for (const item of raw) {
    if (typeof item === "string" && ObjectId.isValid(item)) {
      out.push(new ObjectId(item));
      continue;
    }
    if (item && typeof item === "object" && "fileId" in (item as object)) {
      const fid = (item as { fileId?: unknown }).fileId;
      const includeInReport = (item as { includeInReport?: unknown }).includeInReport;
      if (typeof fid === "string" && ObjectId.isValid(fid)) {
        if (field === "images" && typeof includeInReport === "boolean") {
          out.push({ fileId: new ObjectId(fid), includeInReport });
        } else {
          out.push(new ObjectId(fid));
        }
        continue;
      }
      if (fid instanceof ObjectId) {
        if (field === "images" && typeof includeInReport === "boolean") {
          out.push({ fileId: fid, includeInReport });
        } else {
          out.push(fid);
        }
        continue;
      }
    }
    if (item && typeof item === "object" && "url" in (item as object)) {
      const o = item as {
        url?: unknown;
        publicId?: unknown;
        _id?: unknown;
        createdAt?: unknown;
        duration?: unknown;
        mediaType?: unknown;
        mimeType?: unknown;
        thumbnailUrl?: unknown;
        includeInReport?: unknown;
      };
      if (typeof o.url !== "string" || o.url.length === 0) {
        throw new BadRequestException(`Invalid ${field} entry: missing url`);
      }
      let oid: ObjectId;
      if (o._id != null) {
        if (o._id instanceof ObjectId) {
          oid = o._id;
        } else if (typeof o._id === "string" && ObjectId.isValid(o._id)) {
          oid = new ObjectId(o._id);
        } else {
          throw new BadRequestException(`Invalid ${field} _id`);
        }
      } else {
        oid = new ObjectId();
      }
      let createdAt: Date;
      if (o.createdAt instanceof Date) {
        createdAt = o.createdAt;
      } else if (typeof o.createdAt === "string" || typeof o.createdAt === "number") {
        const d = new Date(o.createdAt);
        createdAt = Number.isNaN(d.getTime()) ? new Date() : d;
      } else {
        createdAt = new Date();
      }
      const sub: Record<string, unknown> = {
        url: o.url,
        _id: oid,
        createdAt,
      };
      if (typeof o.publicId === "string" && o.publicId.length > 0) {
        sub.publicId = o.publicId;
      }
      if (field === "images") {
        if (typeof o.mediaType === "string" && o.mediaType.length > 0) {
          sub.mediaType = o.mediaType;
        }
        if (typeof o.mimeType === "string" && o.mimeType.length > 0) {
          sub.mimeType = o.mimeType;
        }
        if (o.thumbnailUrl === null) {
          sub.thumbnailUrl = null;
        } else if (typeof o.thumbnailUrl === "string") {
          sub.thumbnailUrl = o.thumbnailUrl;
        }
        if (typeof o.includeInReport === "boolean") {
          sub.includeInReport = o.includeInReport;
        }
        if (o.duration === null) {
          sub.duration = null;
        } else if (typeof o.duration === "number" && Number.isFinite(o.duration)) {
          sub.duration = o.duration;
        } else if (typeof o.duration === "string" && o.duration.trim() !== "" && Number.isFinite(Number(o.duration))) {
          sub.duration = Number(o.duration);
        }
      }
      if (field === "voiceNotes" && o.duration != null) {
        const d = o.duration;
        if (typeof d === "number" && Number.isFinite(d)) {
          sub.duration = d;
        } else if (typeof d === "string" && d.trim() !== "" && Number.isFinite(Number(d))) {
          sub.duration = Number(d);
        }
      }
      out.push(sub);
      continue;
    }
    throw new BadRequestException(`Invalid ${field} entry`);
  }
  return out;
}

function serializeMvSubProject(
  sub: MvSubProjectMongoDoc,
  idFallback?: { _id: ObjectId; projectId: ObjectId },
) {
  const oid = (sub as { _id?: ObjectId | null })._id ?? idFallback?._id;
  const proj = (sub as { projectId?: ObjectId | null }).projectId ?? idFallback?.projectId;
  if (oid == null || proj == null) {
    throw new BadRequestException("Sub-project record is missing _id or projectId");
  }
  const p = getParentIdFromDoc(sub);
  return {
    _id: oid.toString(),
    projectId: proj.toString(),
    parent: p != null ? p.toString() : null,
    name: sub.name,
    createdAt: mvProjectDateToIso(sub.createdAt),
    updatedAt: mvProjectDateToIso(sub.updatedAt),
  };
}

/**
 * شكل الوثيقة عند قراءة الملاحظات: تحديثات المستخدم تُكتب في الحقل العلوي
 * ‎`notes`‎ فقط. ‎`rawData`‎ تبقى لقطة إكسل العميل ولا تُعدَّل بعد الاستيراد.
 * عند الوثائق القديمة يُقرأ المحتوى من ‎normalizedData.notes‎ ثم ‎rawData.notes‎
 * إن كان الحقل العلوي فارغاً. ‎`hasNotes`‎ مؤشّر وجود ملاحظة عند الإمكان.
 */
type PicAssetNotesSource = {
  notes?: unknown;
  hasNotes?: unknown;
  rawData?: Record<string, unknown> | null;
  normalizedData?: Record<string, unknown> | null;
};

/**
 * استخراج محتوى الملاحظات من وثيقة الأصل بنفس منطق ‎resolveAssetFieldValue‎:
 *   1) الحقل العلوي ‎doc.notes‎ إذا كان نصاً غير فارغ.
 *   2) ‎doc.normalizedData.notes‎ إذا كان نصاً غير فارغ.
 *   3) ‎doc.rawData.notes‎ إذا كان نصاً غير فارغ (قد يكون رقماً أو منطقياً
 *      مُمرَّرَين من الاستيراد — يُحوّل إلى ‎string‎ ثم تُتشذّب المسافات).
 * عند انعدام المحتوى تُعاد ‎null‎ بصرف النظر عن قيمة ‎hasNotes‎.
 */
function resolvePicAssetNotes(doc: PicAssetNotesSource | null | undefined): string | null {
  if (!doc) return null;
  const pick = (value: unknown): string | null => {
    if (value === null || value === undefined) return null;
    if (typeof value === "string") {
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
    if (typeof value === "number" || typeof value === "boolean") {
      const asText = String(value).trim();
      return asText.length > 0 ? asText : null;
    }
    return null;
  };

  const direct = pick(doc.notes);
  if (direct != null) return direct;
  const normalized = pick(doc.normalizedData?.notes);
  if (normalized != null) return normalized;
  const raw = pick(doc.rawData?.notes);
  if (raw != null) return raw;
  return null;
}

function resolvePicAssetSubAssetType(doc: {
  subAssetType?: unknown;
  rawData?: Record<string, unknown> | null;
  normalizedData?: Record<string, unknown> | null;
} | null | undefined): string | null {
  if (!doc) return null;
  const pick = (v: unknown): string | null => {
    if (typeof v === "string") {
      const t = v.trim();
      return t ? t : null;
    }
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
    return null;
  };
  const top = pick(doc.subAssetType);
  if (top) return top;
  const norm = pick(doc.normalizedData?.subAssetType);
  if (norm) return norm;
  return pick(doc.rawData?.subAssetType);
}

function resolvePicAssetQuantity(doc: {
  quantity?: unknown;
  rawData?: Record<string, unknown> | null;
  normalizedData?: Record<string, unknown> | null;
} | null | undefined): number | string | null {
  if (!doc) return null;
  const pick = (v: unknown): number | string | null => {
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string") {
      const t = v.trim();
      if (!t) return null;
      const n = Number(t);
      return Number.isFinite(n) ? n : t;
    }
    return null;
  };
  const top = pick(doc.quantity);
  if (top != null) return top;
  const norm = pick(doc.normalizedData?.quantity);
  if (norm != null) return norm;
  return pick(doc.rawData?.quantity);
}

function serializePicAssetDescription(value: unknown): {
  id: string;
  category: string;
  type: string;
  name: string;
} | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const o = value as Record<string, unknown>;
  const category = typeof o.category === "string" ? o.category.trim() : "";
  const type = typeof o.type === "string" ? o.type.trim() : "";
  const name = typeof o.name === "string" ? o.name.trim() : "";
  if (!category && !type && !name) return null;
  return {
    id: typeof o.id === "string" ? o.id.trim() : "",
    category,
    type,
    name,
  };
}

function sanitizePicAssetDescriptionPatch(value: unknown): {
  id: string;
  category: string;
  type: string;
  name: string;
} | null {
  if (value === null) return null;
  const parsed = serializePicAssetDescription(value);
  if (!parsed || !parsed.category || !parsed.type || !parsed.name) {
    throw new BadRequestException("assetDescription must include category, type, and name");
  }
  return parsed;
}

function readPicAssetDescription(pic: PicAssetMongoDoc) {
  const raw = Object.prototype.hasOwnProperty.call(pic, "asset_description")
    ? (pic as { asset_description?: unknown }).asset_description
    : (pic as { assetDescription?: unknown }).assetDescription;
  return serializePicAssetDescription(raw);
}

/**
 * يكتب ‎asset_description‎ ككائن كامل حتى لا يفشل MongoDB
 * عندما يكون الحقل ‎null‎ ولا يقبل مسار ‎asset_description.category‎.
 */
function mergePicAssetDescriptionFields(
  pic: PicAssetMongoDoc,
  patch: { category?: string | null; type?: string | null },
): {
  category: string | null;
  type: string | null;
  asset_description: { id: string; category: string; type: string; name: string } | null;
} {
  const existing = readPicAssetDescription(pic);
  const category =
    patch.category !== undefined
      ? patch.category
      : serializePicAssetPlainText((pic as { category?: unknown }).category) ?? existing?.category ?? null;
  const type =
    patch.type !== undefined
      ? patch.type
      : serializePicAssetPlainText((pic as { type?: unknown }).type) ?? existing?.type ?? null;
  const name = existing?.name ?? "";
  const id = existing?.id ?? "";
  if (!category && !type && !name && !id) {
    return { category, type, asset_description: null };
  }
  return {
    category,
    type,
    asset_description: {
      id,
      category: category ?? "",
      type: type ?? "",
      name,
    },
  };
}

function sanitizePicAssetLocationPatch(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string") {
    throw new BadRequestException("asset_location must be a string or null");
  }
  const location = value.replace(/\u0000/g, "").replace(/\s+/g, " ").trim().slice(0, 160);
  return location || null;
}

function sanitizeClientCodeValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text =
    typeof value === "string"
      ? value
      : typeof value === "number" && Number.isFinite(value)
        ? String(value)
        : typeof value === "boolean"
          ? String(value)
          : "";
  const code = text.replace(/\u0000/g, "").replace(/\s+/g, " ").trim().slice(0, 240);
  return code || null;
}

function sanitizeEmployerValue(value: unknown): string | null {
  return sanitizeClientCodeValue(value);
}

/**
 * تُبقي الصورة الرئيسة ‎images.main‎ منفصلة عند إرسال الأصل للواجهة. تحتاج شاشة
 * تصدير Excel هذه الصورة تحديداً حتى لا تضطر لتحميل كامل مصفوفة الوسائط.
 */
function serializePicAssetMainImage(imagesRaw: unknown, summaryMainImageRaw?: unknown) {
  const mainImageRaw =
    isPicAssetCategorizedImagesObject(imagesRaw) && imagesRaw.main != null
      ? imagesRaw.main
      : summaryMainImageRaw;
  if (mainImageRaw == null) return null;
  return serializePicAssetImages({ main: mainImageRaw })[0] ?? null;
}

function serializePicAssetLocation(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const location = value.replace(/\u0000/g, "").replace(/\s+/g, " ").trim().slice(0, 160);
  return location || null;
}

function serializePicAssetPlainText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\u0000/g, "").replace(/\s+/g, " ").trim().slice(0, 240);
  return text || null;
}

/** أصول التطبيق تُترك كما كُتبت عند الإنشاء — لا يُعاد حساب ‎asset_source‎. */
function assetSourceWritePatch(doc: { sheetName?: unknown; rawData?: unknown; asset_source?: unknown }) {
  if (isAppAssetSource(doc.asset_source)) return {};
  return { asset_source: resolveAssetSource(doc) };
}

/**
 * حقول النظام المستخرجة من أعمدة إكسل تُكتب في جذر الوثيقة فقط.
 * ‎assets.rawData‎ تبقى لقطة صف العميل ولا تُحدَّث بعد الاستيراد.
 */
function importedExcelMappedRootFields(fields: {
  assetLocation: string | null;
  clientCode: string | null;
  employer: string | null;
}) {
  return {
    asset_location: fields.assetLocation,
    client_code: fields.clientCode,
    code: null as null,
    employer: fields.employer,
  };
}

function serializePicAssetRawData(value: unknown): Record<string, string | number | boolean | null> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, cell] of Object.entries(value as Record<string, unknown>)) {
    const field = key.replace(/\u0000/g, "").trim();
    if (!field) continue;
    if (cell == null) {
      out[field] = null;
      continue;
    }
    if (typeof cell === "string") {
      out[field] = cell.replace(/\u0000/g, "");
      continue;
    }
    if (typeof cell === "number" && Number.isFinite(cell)) {
      out[field] = cell;
      continue;
    }
    if (typeof cell === "boolean") {
      out[field] = cell;
      continue;
    }
    out[field] = String(cell);
  }
  return out;
}

/** ترسل القيمة كسلسلة كي لا تفقد الواجهة دقة BSON Int64. */
function serializeValTechId(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : null;
  if (
    typeof value === "object" &&
    "toString" in value &&
    typeof (value as { toString?: unknown }).toString === "function"
  ) {
    const text = String(value).trim();
    return /^-?\d+$/.test(text) ? text : null;
  }
  return null;
}

function serializePicAsset(pic: PicAssetMongoDoc, idFallback?: { _id: ObjectId; projectId: ObjectId }) {
  const parentRaw = (pic as { parent?: ObjectId | null }).parent;
  const imagesRaw = (pic as { images?: unknown }).images;
  const summaryMainImageRaw = (pic as { mainImage?: unknown }).mainImage;
  const assetDescriptionRaw = Object.prototype.hasOwnProperty.call(pic, "asset_description")
    ? (pic as { asset_description?: unknown }).asset_description
    : (pic as { assetDescription?: unknown }).assetDescription;
  const assetDescription = serializePicAssetDescription(assetDescriptionRaw);
  const createdSrc =
    (pic as { createdAt?: unknown }).createdAt ?? pic.importedAt ?? pic.updatedAt;
  const oid = (pic as { _id?: ObjectId | null })._id ?? idFallback?._id;
  const proj = (pic as { projectId?: ObjectId | null }).projectId ?? idFallback?.projectId;
  if (oid == null || proj == null) {
    throw new BadRequestException("Asset record is missing _id or projectId");
  }
  return {
    _id: oid.toString(),
    projectId: proj.toString(),
    parent: parentRaw != null ? parentRaw.toString() : "",
    name: serializePicAssetPlainText(picAssetDisplayName(pic)),
    lable: serializePicAssetPlainText((pic as { lable?: unknown }).lable),
    client_code: typeof pic.client_code === "string" ? pic.client_code : null,
    employer:
      sanitizeEmployerValue((pic as { employer?: unknown }).employer) ??
      sanitizeEmployerValue(
        (pic as { normalizedData?: Record<string, unknown> }).normalizedData?.employer,
      ),
    val_tech_id: serializeValTechId(pic.val_tech_id),
    importId: pic.importId instanceof ObjectId ? pic.importId.toString() : null,
    sheetName: typeof pic.sheetName === "string" && pic.sheetName.trim() ? pic.sheetName : null,
    createdAt: mvProjectDateToIso(createdSrc),
    updatedAt: mvProjectDateToIso(pic.updatedAt),
    isAssetFolder: true as const,
    writtenDescription: pic.writtenDescription,
    condition: pic.condition,
    /*
     * يُحلّ ‎`notes`‎ من الحقل العلوي أولاً. الوثائق القديمة قد تحتفظ بالمحتوى
     * في ‎normalizedData.notes‎ أو ‎rawData.notes‎ — للقراءة فقط، بلا كتابة.
     */
    notes: resolvePicAssetNotes(pic as PicAssetNotesSource),
    assetType: normalizeAssetTypeForApi((pic as { assetType?: unknown }).assetType),
    subAssetType: resolvePicAssetSubAssetType(pic),
    quantity: coerceNumberishField(resolvePicAssetQuantity(pic)),
    brand: pic.brand,
    code: pic.code ?? null,
    model: pic.model,
    manufactureYear: coerceNumberishField((pic as { manufactureYear?: unknown }).manufactureYear),
    kilometersDriven: coerceNumberishField((pic as { kilometersDriven?: unknown }).kilometersDriven),
    isPresent: pic.isPresent,
    createdBy:
      pic.createdBy instanceof ObjectId
        ? pic.createdBy.toString()
        : pic.createdBy != null
          ? String(pic.createdBy)
          : null,
    images: serializePicAssetImages(imagesRaw),
    mainImage: serializePicAssetMainImage(imagesRaw, summaryMainImageRaw),
    voiceNotes: serializePicAssetVoiceNotes((pic as { voiceNotes?: unknown }).voiceNotes),
    isDone: pic.isDone === true,
    // الوصف المعروض في مودال بيانات الأصول مصدره الحالي هو ‎assets.asset_description‎.
    assetDescription,
    category:
      serializePicAssetPlainText((pic as { category?: unknown }).category) ??
      assetDescription?.category ??
      null,
    type:
      serializePicAssetPlainText((pic as { type?: unknown }).type) ??
      assetDescription?.type ??
      null,
    // مكان الأصل من الحقل العلوي ‎asset_location‎. الوثائق القديمة قد تحتفظ به في ‎normalizedData‎ فقط.
    asset_location: serializePicAssetLocation(
      (pic as { asset_location?: unknown }).asset_location ??
        (pic as { normalizedData?: Record<string, unknown> }).normalizedData?.asset_location ??
        null,
    ),
    newAssetLocation: serializePicAssetLocation((pic as { newAssetLocation?: unknown }).newAssetLocation),
    asset_source: resolveAssetSource(pic),
    rawData: serializePicAssetRawData((pic as { rawData?: unknown }).rawData),
    valuation: sanitizeOpaqueJsonObjectForClient((pic as { valuation?: unknown }).valuation),
  };
}

type PicAssetWithMediaCounts = PicAssetMongoDoc & {
  imageCount?: number;
  photoCount?: number;
  reportImageCount?: number;
  voiceNoteCount?: number;
};

/**
 * نفس حقول ‎serializePicAsset‎ لكن بدون مصفوفات الصور/الصوت (تُستبعد في ‎Mongo‎) مع أعداد للواجهة.
 * يُستخدم مع ‎getProject?picAssetMode=summary‎ لتفادي نقل آلاف المعرفات في شجرة المجلدات.
 */
function serializePicAssetSummary(pic: PicAssetWithMediaCounts) {
  const full = serializePicAsset(pic);
  const imgN =
    typeof pic.imageCount === "number" && Number.isFinite(pic.imageCount)
      ? Math.max(0, Math.floor(pic.imageCount))
      : full.images.length;
  const vnN =
    typeof pic.voiceNoteCount === "number" && Number.isFinite(pic.voiceNoteCount)
      ? Math.max(0, Math.floor(pic.voiceNoteCount))
      : full.voiceNotes.length;
  return {
    ...full,
    images: full.images.slice(0, 1),
    voiceNotes: [] as typeof full.voiceNotes,
    imageCount: imgN,
    photoCount: pic.photoCount ?? imgN,
    reportImageCount: toSafeNonNegativeInt(pic.reportImageCount),
    voiceNoteCount: vnN,
  };
}

function sanitizeColor(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!/^#([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(trimmed)) return undefined;
  return trimmed.toUpperCase();
}

function sanitizeSpreadsheetMeta(
  meta: unknown,
  rowCount: number,
  colCount: number,
): MvSpreadsheetMeta | undefined {
  if (!meta || typeof meta !== "object") return undefined;
  const raw = meta as MvSpreadsheetMeta;
  const next: MvSpreadsheetMeta = {};

  if (Array.isArray(raw.columnFormats) && raw.columnFormats.length > 0) {
    next.columnFormats = Array.from({ length: colCount }, (_, idx) => {
      const val = raw.columnFormats?.[idx];
      return ALLOWED_COLUMN_FORMATS.has(val ?? "")
        ? (val as NonNullable<MvSpreadsheetMeta["columnFormats"]>[number])
        : "general";
    });
  }

  if (Array.isArray(raw.columnWidths) && raw.columnWidths.length > 0) {
    next.columnWidths = Array.from({ length: colCount }, (_, idx) => {
      const val = raw.columnWidths?.[idx];
      if (typeof val !== "number" || !Number.isFinite(val)) return DEFAULT_COLUMN_WIDTH;
      return Math.max(MIN_COLUMN_WIDTH, Math.min(MAX_COLUMN_WIDTH, Math.round(val)));
    });
  }

  if (typeof raw.frozenCols === "number" && Number.isFinite(raw.frozenCols)) {
    next.frozenCols = Math.max(0, Math.min(colCount, Math.round(raw.frozenCols)));
  }

  if (Array.isArray(raw.cellStyles) && raw.cellStyles.length > 0) {
    next.cellStyles = Array.from({ length: rowCount }, (_, rowIndex) =>
      Array.from({ length: colCount }, (_, colIndex) => {
        const style = raw.cellStyles?.[rowIndex]?.[colIndex];
        if (!style || typeof style !== "object") return null;
        const normalized = {
          backgroundColor: sanitizeColor(style.backgroundColor),
          textColor: sanitizeColor(style.textColor),
          fontSize:
            typeof style.fontSize === "number" && Number.isFinite(style.fontSize)
              ? Math.max(10, Math.min(28, Math.round(style.fontSize)))
              : undefined,
          fontFamily: ALLOWED_FONT_FAMILIES.has(style.fontFamily ?? "")
            ? style.fontFamily
            : undefined,
          fontWeight: ALLOWED_FONT_WEIGHTS.has(style.fontWeight ?? "")
            ? style.fontWeight
            : undefined,
          textAlign: ALLOWED_TEXT_ALIGN.has(style.textAlign ?? "")
            ? style.textAlign
            : undefined,
        };
        if (
          !normalized.backgroundColor &&
          !normalized.textColor &&
          !normalized.fontSize &&
          !normalized.fontFamily &&
          !normalized.fontWeight &&
          !normalized.textAlign
        ) {
          return null;
        }
        return normalized;
      }),
    );
  }

  if (
    !next.columnFormats &&
    !next.columnWidths &&
    next.frozenCols === undefined &&
    !next.cellStyles
  ) {
    return undefined;
  }

  return next;
}

function normalizeSubProjectName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/\s+/g, " ");
}

function sanitizeGeneratedFolderName(raw: unknown): string | null {
  const normalized = normalizeSubProjectName(String(raw ?? ""));
  if (!normalized) return null;
  const cleaned = normalized.replace(/[\\/:*?"<>|]+/g, "-").trim();
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * مفاتيح أعمدة Excel قد تصل من الواجهة باسم العرض أو بصيغة rawData.<key>.
 * نطبّعها قبل القراءة لضمان مطابقة الأعمدة العربية حتى مع اختلاف الهمزات/المسافات.
 */
function normalizeImportedColumnKey(raw: unknown): string {
  return sanitizeTextInput(String(raw ?? ""))
    .normalize("NFKC")
    .toLocaleLowerCase("ar")
    .replace(/^rawdata\./, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/[ة]/g, "ه")
    .replace(/[ى]/g, "ي")
    .replace(/[\s_.-]+/g, "");
}

function readImportedAssetCell(doc: AssetDoc, requestedKey: string): unknown {
  const directKey = sanitizeTextInput(requestedKey).replace(/^rawData\./i, "");
  const sources = [doc.rawData, doc.normalizedData];
  let emptyValue: unknown = undefined;
  for (const source of sources) {
    if (!source) continue;
    if (Object.prototype.hasOwnProperty.call(source, directKey)) {
      const value = source[directKey];
      if (value !== null && value !== "") return value;
      emptyValue = value;
      continue;
    }
    const wanted = normalizeImportedColumnKey(directKey);
    for (const [key, value] of Object.entries(source)) {
      if (normalizeImportedColumnKey(key) !== wanted) continue;
      if (value !== null && value !== "") return value;
      emptyValue = value;
      break;
    }
  }
  return emptyValue;
}

function sanitizeUploadedFileName(raw: unknown): string {
  const base = String(raw ?? "")
    .split(/[\\/]/)
    .pop()
    ?.trim() ?? "";
  const cleaned = base.replace(/[\u0000-\u001f<>:"/\\|?*]+/g, "-").trim();
  return cleaned || "file";
}

function sanitizeUploadedPathPart(raw: unknown): string {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/[\u0000-\u001f<>:"\\|?*]+/g, "-")
    .replace(/\s+/g, " ")
    .replace(/^\.+$/, "")
    .trim();
  return cleaned.slice(0, 120);
}

function sanitizeUploadedRelativePath(raw: unknown, fallbackFileName: string): string {
  const parts = String(raw ?? "")
    .replace(/\\/g, "/")
    .split("/")
    .map(sanitizeUploadedPathPart)
    .filter(Boolean);

  if (parts.length === 0) return fallbackFileName;
  parts[parts.length - 1] = sanitizeUploadedFileName(parts[parts.length - 1]);
  return parts.join("/").slice(0, 900) || fallbackFileName;
}

function folderPathFromRelativePath(relativePath: string): string {
  const parts = relativePath.split("/").filter(Boolean);
  if (parts.length <= 1) return "";
  return parts.slice(0, -1).join("/");
}

/** يطابق تطبيع المسار المستخدم لواجهات صور الأصول (مجلدات نسبية). */
function normalizeMvAssetFolderPath(raw: string): string {
  return String(raw ?? "")
    .trim()
    .replace(/\\/g, "/")
    .split("/")
    .map(sanitizeUploadedPathPart)
    .filter(Boolean)
    .join("/");
}

function extractFileExtension(fileName: string): string | undefined {
  const lastDot = fileName.lastIndexOf(".");
  if (lastDot <= 0 || lastDot === fileName.length - 1) return undefined;
  return fileName.slice(lastDot + 1).trim().toLowerCase() || undefined;
}

function isLikelyImageUpload(fileName: string, mimeType: string | undefined): boolean {
  if (mimeType?.toLowerCase().startsWith("image/")) return true;
  return /\.(jpe?g|png|gif|webp|bmp|heic|heif|svg|tif|tiff)$/i.test(fileName);
}

function sanitizeZipPathPart(raw: unknown, fallback = "مجلد"): string {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/[\u0000-\u001f<>:"\\|?*]+/g, "-")
    .replace(/\//g, "-")
    .replace(/\s+/g, " ")
    .replace(/^\.+$/, "")
    .trim();
  return (cleaned || fallback).slice(0, 160);
}

function sanitizeZipFileName(raw: unknown, fallback = "file"): string {
  const cleaned = sanitizeUploadedFileName(raw).replace(/^\.+$/, "").trim();
  return (cleaned || fallback).slice(0, 180);
}

function uniqueZipChildName(baseName: string, usedNames: Set<string>) {
  const base = baseName.trim() || "مجلد";
  if (!usedNames.has(base)) {
    usedNames.add(base);
    return base;
  }
  for (let index = 1; index < 10_000; index += 1) {
    const candidate = `${base} (${index})`;
    if (!usedNames.has(candidate)) {
      usedNames.add(candidate);
      return candidate;
    }
  }
  const fallback = `${base}-${randomUUID()}`;
  usedNames.add(fallback);
  return fallback;
}

function joinZipPath(parts: string[]) {
  return parts
    .map((part) => String(part ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, ""))
    .filter(Boolean)
    .join("/");
}

function uniqueZipPath(path: string, used: Set<string>) {
  const normalized = path.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!used.has(normalized)) {
    used.add(normalized);
    return normalized;
  }

  const slash = normalized.lastIndexOf("/");
  const folder = slash >= 0 ? normalized.slice(0, slash + 1) : "";
  const name = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let index = 2; index < 10_000; index += 1) {
    const candidate = `${folder}${stem} (${index})${ext}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  const fallback = `${folder}${stem}-${randomUUID()}${ext}`;
  used.add(fallback);
  return fallback;
}

function addZipStreamEntry(
  archive: ZipStream,
  source: NodeJS.ReadableStream | Buffer | null,
  options: { name: string; type?: "file" | "directory"; date?: Date },
) {
  return new Promise<void>((resolve, reject) => {
    archive.entry(source, { ...options, store: true }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function imageExtensionFromMimeType(mimeType: string): string | undefined {
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (normalized === "image/jpeg" || normalized === "image/jpg") return "jpg";
  if (normalized === "image/png") return "png";
  if (normalized === "image/gif") return "gif";
  if (normalized === "image/webp") return "webp";
  if (normalized === "image/bmp") return "bmp";
  if (normalized === "image/heic") return "heic";
  if (normalized === "image/heif") return "heif";
  if (normalized === "image/svg+xml") return "svg";
  if (normalized === "image/tiff") return "tif";
  return undefined;
}

function fileNameFromExternalAssetImageUrl(
  url: string,
  folderName: string,
  imageIndex: number,
  mimeType: string,
): string {
  let lastPathPart = "";
  try {
    lastPathPart = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() ?? "");
  } catch {
    lastPathPart = "";
  }

  const fromUrl = sanitizeUploadedFileName(lastPathPart);
  if (fromUrl !== "file" && isLikelyImageUpload(fromUrl, mimeType)) return fromUrl;

  const extension = imageExtensionFromMimeType(mimeType) ?? "jpg";
  const folderBase = sanitizeUploadedPathPart(folderName) || "asset";
  return sanitizeUploadedFileName(`${folderBase}-${imageIndex + 1}.${extension}`);
}

function picAssetExternalImageUrl(raw: unknown): { url: string; rawUrl: string } | null {
  if (!raw || typeof raw !== "object" || raw instanceof ObjectId || !("url" in raw)) return null;
  const rawUrl = (raw as { url?: unknown }).url;
  if (typeof rawUrl !== "string") return null;
  const url = rawUrl.trim();
  if (!/^https?:\/\//i.test(url)) return null;
  return { url, rawUrl };
}

function picAssetImageIncludeInReport(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || raw instanceof ObjectId) return false;
  return (raw as { includeInReport?: unknown }).includeInReport === true;
}

/** يزامن اختيار التقرير من GridFS إلى assets.images المرتبطة بنفس fileId. */
async function syncPicImagesIncludeInReportFromGridFsIds(
  db: Awaited<ReturnType<typeof getMongoDb>>,
  projectId: ObjectId,
  fileIds: ObjectId[],
  includeInReport: boolean,
): Promise<void> {
  if (fileIds.length === 0) return;
  const idSet = new Set(fileIds.map((id) => id.toString()));
  const pa = db.collection<AssetDoc>(ASSETS_COLLECTION);
  const folders = await pa
    .find({
      projectId,
      ...MV_PHOTO_FOLDER_FILTER,
      ...picAssetImagesExistFilter(),
    })
    .project({ images: 1 })
    .toArray();
  if (folders.length === 0) return;

  const now = new Date();
  const ops: AnyBulkWriteOperation<AssetDoc>[] = [];
  for (const folder of folders) {
    const imagesRaw = folder.images;
    const flat = flattenPicAssetImagesRaw(imagesRaw);
    if (flat.length === 0) continue;
    let changed = false;
    const nextImages = mapPicAssetImagesStructure(imagesRaw, (image) => {
      const fileId = picAssetImageFileObjectId(image);
      if (!fileId || !idSet.has(fileId.toString())) return image;
      const current =
        image && typeof image === "object"
          ? (image as { includeInReport?: unknown }).includeInReport === true
          : false;
      if (
        image &&
        typeof image === "object" &&
        typeof (image as { includeInReport?: unknown }).includeInReport === "boolean" &&
        current === includeInReport
      ) {
        return image;
      }
      changed = true;
      if (typeof image === "string" && image.trim()) {
        return { fileId: image.trim(), includeInReport };
      }
      if (image && typeof image === "object") {
        return { ...(image as object), includeInReport };
      }
      return image;
    });
    if (!changed) continue;
    ops.push({
      updateOne: {
        filter: { _id: folder._id, projectId },
        update: { $set: { images: nextImages as never, updatedAt: now } },
      },
    });
  }
  if (ops.length > 0) {
    await pa.bulkWrite(ops, { ordered: false });
  }
}

/** يزامن اختيار التقرير من assets.images إلى سجلات GridFS المرتبطة (fileId أو sourceUrl). */
async function syncGridFsIncludeInReportFromPicImages(
  db: Awaited<ReturnType<typeof getMongoDb>>,
  projectId: ObjectId,
  picAssetId: ObjectId,
  images: unknown,
): Promise<void> {
  const list = flattenPicAssetImagesRaw(images);
  if (list.length === 0) return;
  const col = db.collection<{ _id: ObjectId; metadata?: MvStoredFileMetadata }>(MV_FILES_FILES_COLLECTION);
  const now = new Date();
  const ops: AnyBulkWriteOperation<{ _id: ObjectId; metadata?: MvStoredFileMetadata }>[] = [];

  for (const image of list) {
    const includeInReport = picAssetImageIncludeInReport(image);
    const fileId = picAssetImageFileObjectId(image);
    if (fileId) {
      ops.push({
        updateOne: {
          filter: {
            _id: fileId,
            "metadata.projectId": projectId,
            "metadata.scope": "asset-images",
          },
          update: {
            $set: {
              "metadata.includeInReport": includeInReport,
              "metadata.updatedAt": now,
            },
          },
        },
      });
      continue;
    }
    const external = picAssetExternalImageUrl(image);
    if (!external) continue;
    ops.push({
      updateMany: {
        filter: {
          "metadata.projectId": projectId,
          "metadata.scope": "asset-images",
          "metadata.picAssetId": picAssetId,
          "metadata.sourceUrl": external.url,
        },
        update: {
          $set: {
            "metadata.includeInReport": includeInReport,
            "metadata.updatedAt": now,
          },
        },
      },
    });
  }

  if (ops.length === 0) return;
  try {
    await col.bulkWrite(ops, { ordered: false });
  } catch {
    /* لا نُفشل حفظ الأصل بسبب فشل مزامنة المرآة */
  }
}

function picAssetImageDisplayOrder(raw: unknown, fallback: number): number {
  if (!raw || typeof raw !== "object" || raw instanceof ObjectId) return fallback;
  const displayOrder = (raw as { displayOrder?: unknown }).displayOrder;
  if (typeof displayOrder === "number" && Number.isFinite(displayOrder)) return displayOrder;
  return fallback;
}

async function fetchExternalAssetImageBuffer(
  url: string,
): Promise<{ data: Buffer; mimeType: string } | null> {
  const ac = new AbortController();
  const timeout = setTimeout(() => ac.abort(), EXTERNAL_ASSET_IMAGE_FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: ac.signal, redirect: "follow" });
    if (!response.ok) return null;

    const contentLength = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(contentLength) && contentLength > ASSET_IMPORT_MAX_FILE_BYTES) return null;

    const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
    if (contentType && !contentType.startsWith("image/") && !isLikelyImageUpload(url, contentType)) {
      return null;
    }

    const arrayBuffer = await response.arrayBuffer();
    if (arrayBuffer.byteLength === 0 || arrayBuffer.byteLength > ASSET_IMPORT_MAX_FILE_BYTES) return null;

    const mimeType = contentType || "image/jpeg";
    if (!isLikelyImageUpload(url, mimeType)) return null;

    return { data: Buffer.from(arrayBuffer), mimeType };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

interface MvUploadProjectFilesOptions {
  scope?: string;
  relativePaths?: string[];
  uploadKeys?: string[];
  imageOnly?: boolean;
  /**
   * عند true وتهيئة DigitalOcean Spaces: رفع المحتوى إلى Spaces وتسجيل ‎spacesKey‎ في ‎fs.files‎ (بدون أجزاء GridFS).
   * يُستخدم لإجراءات التقييم (Excel / PDF / صور) لمطابقة منطق ملفات المعاينة.
   */
  preferDigitalOcean?: boolean;
}

/** تدفقات GridFS المتزامنة لكل طلب رفع؛ تقليل التسلسل يحسّن زمن الطلب الكبير. */
const MV_GRIDFS_PARALLEL_UPLOAD_LIMIT = 24;
const MV_ASSET_DOWNLOAD_JOB_TTL_MS = 60 * 60 * 1000;

export type MvAssetImagesDownloadProgress = {
  id: string;
  projectId: string;
  phase: "preparing" | "folders" | "images" | "finalizing" | "completed" | "failed";
  folderTotal: number;
  foldersCompleted: number;
  imageTotal: number;
  imagesCompleted: number;
  bytesTotal: number;
  bytesProcessed: number;
  percent: number;
  currentFileName: string | null;
  error: string | null;
  updatedAt: number;
};

async function runWithConcurrency<T>(
  tasks: ReadonlyArray<() => Promise<T>>,
  limit: number,
): Promise<T[]> {
  if (tasks.length === 0) return [];
  const capped = Math.min(Math.max(1, limit), tasks.length);
  const results = new Array<T>(tasks.length);
  let nextIndex = 0;

  async function worker(): Promise<void> {
    for (;;) {
      const i = nextIndex++;
      if (i >= tasks.length) return;
      results[i] = await tasks[i]!();
    }
  }

  await Promise.all(Array.from({ length: capped }, () => worker()));
  return results;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function missingAssetImageFolderPathClause(): Record<string, unknown> {
  return {
    $or: [
      { "metadata.folderPath": { $exists: false } },
      { "metadata.folderPath": null },
    ],
  };
}

function assetImageFolderMongoFilter(folderPathNormalized: string): Record<string, unknown> {
  if (folderPathNormalized === "") {
    return {
      $or: [
        { "metadata.folderPath": "" },
        {
          $and: [
            missingAssetImageFolderPathClause(),
            {
              $or: [
                { "metadata.relativePath": { $exists: false } },
                { "metadata.relativePath": /^[^/]+$/ },
              ],
            },
          ],
        },
      ],
    };
  }
  return {
    $or: [
      { "metadata.folderPath": folderPathNormalized },
      {
        $and: [
          missingAssetImageFolderPathClause(),
          { "metadata.relativePath": new RegExp(`^${escapeRegExp(folderPathNormalized)}/[^/]+$`) },
        ],
      },
    ],
  };
}

function compareAssetImageGridDocs(
  a: { metadata?: MvStoredFileMetadata; uploadDate?: Date },
  b: { metadata?: MvStoredFileMetadata; uploadDate?: Date },
): number {
  const oa = a.metadata?.displayOrder;
  const ob = b.metadata?.displayOrder;
  if (typeof oa === "number" && typeof ob === "number" && oa !== ob) return oa - ob;
  if (typeof oa === "number" && typeof ob !== "number") return -1;
  if (typeof oa !== "number" && typeof ob === "number") return 1;
  const pa = String(a.metadata?.relativePath || "").replace(/\\/g, "/");
  const pb = String(b.metadata?.relativePath || "").replace(/\\/g, "/");
  const cmp = pa.localeCompare(pb, "ar", { sensitivity: "base", numeric: true });
  if (cmp !== 0) return cmp;
  const da = a.uploadDate instanceof Date ? a.uploadDate.getTime() : 0;
  const dbt = b.uploadDate instanceof Date ? b.uploadDate.getTime() : 0;
  return da - dbt;
}

/**
 * مفتاح تفرّد صورة أصل واحدة داخل ‎mv_files.files‎ (نطاق ‎asset-images‎). نسخ المعاينة
 * المُنشأة من صورة خارجية واحدة (‎uploadExternalPicAssetImageToGridFs‎) تتشارك نفس
 * ‎metadata.sourceUrl‎ دوماً بصرف النظر عن عدد مرات إعادة توليدها — فهذا المصدر هو الهوية
 * الحقيقية المستقرة للصورة، لا الترتيب/الفهرس الذي يتغيّر مع كل صورة تُضاف لاحقاً. الصور
 * المرفوعة مباشرة (بلا ‎sourceUrl‎) تُميَّز بمسارها النسبي داخل مجلدها.
 */
/**
 * روابط التخزين قد تصل موقّعة في طلب، وعامة أو موقّعة بمعاملات مختلفة في طلب آخر.
 * المعاملات لا تمثل ملفاً جديداً، لذا لا تدخل في هوية الصورة.
 */
function stableAssetImageSourceUrl(sourceUrl: string): string {
  const raw = sourceUrl.trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return `${parsed.origin.toLowerCase()}${parsed.pathname}`.toLowerCase();
    }
  } catch {
    // نحتفظ بالقيمة الخام للروابط غير القياسية بدلاً من منع السرد.
  }
  return raw.toLowerCase();
}

function assetImageFileDedupeKey(doc: { metadata?: MvStoredFileMetadata }): string {
  const picAssetId = doc.metadata?.picAssetId?.toString?.() ?? "";
  const sourceUrl =
    typeof doc.metadata?.sourceUrl === "string" ? stableAssetImageSourceUrl(doc.metadata.sourceUrl) : "";
  if (sourceUrl) return `${picAssetId}::url::${sourceUrl.toLowerCase()}`;
  const relativePath = String(doc.metadata?.relativePath || doc.metadata?.originalFileName || "")
    .replace(/\\/g, "/")
    .trim()
    .toLowerCase();
  return `${picAssetId}::path::${relativePath}`;
}

/**
 * يُزيل نسخ الصور المكرَّرة لأصل واحد (نفس الصورة الخارجية أُعيد نسخها لـ GridFS أكثر من
 * مرة عبر استدعاءات متكررة لعملية «backfill» غير متكافئة سابقاً) — يُحتفَظ بأقدم نسخة
 * (الأصلية) فقط. يُستخدم قبل كل عدّ/سرد/تنزيل لصور الأصول حتى يتطابق العدد المعروض في
 * النظام تماماً مع عدد الصور داخل ملف التنزيل، بصرف النظر عن أي تكرار قديم متراكم في
 * قاعدة البيانات.
 */
/**
 * نفس منطق `assetImageFileDedupeKey` أعلاه لكن كتعبير Mongo aggregation — يُستخدم في
 * مسار الترقيم (pagination) لصور الأصول حتى يتطابق العدّ/الترتيب مع منطق إزالة التكرار
 * نفسه دون تحميل كل الوثائق إلى الذاكرة.
 */
function assetImageDedupeKeyMongoExpr(): Record<string, unknown> {
  return {
    $let: {
      vars: {
        picAssetId: { $toString: { $ifNull: ["$metadata.picAssetId", ""] } },
        // نطابق ‎stableAssetImageSourceUrl‎: نتجاهل معاملات/fragment روابط HTTP(S)
        // لأنها تتغير في الروابط الموقعة ولا تعني صورة مختلفة.
        sourceUrl: {
          $toLower: {
            $arrayElemAt: [
              { $split: [{ $arrayElemAt: [{ $split: [{ $ifNull: ["$metadata.sourceUrl", ""] }, "#"] }, 0] }, "?"] },
              0,
            ],
          },
        },
        path: {
          $toLower: { $ifNull: ["$metadata.relativePath", { $ifNull: ["$filename", ""] }] },
        },
      },
      in: {
        $cond: [
          { $gt: [{ $strLenCP: "$$sourceUrl" }, 0] },
          { $concat: ["$$picAssetId", "::url::", "$$sourceUrl"] },
          { $concat: ["$$picAssetId", "::path::", "$$path"] },
        ],
      },
    },
  };
}

function dedupeAssetImageFileDocs<
  T extends { _id: ObjectId; uploadDate?: Date; metadata?: MvStoredFileMetadata },
>(docs: T[]): T[] {
  const byKey = new Map<string, T>();
  for (const doc of docs) {
    const key = assetImageFileDedupeKey(doc);
    const current = byKey.get(key);
    if (!current) {
      byKey.set(key, doc);
      continue;
    }
    const currentTime = current.uploadDate instanceof Date ? current.uploadDate.getTime() : 0;
    const nextTime = doc.uploadDate instanceof Date ? doc.uploadDate.getTime() : 0;
    const keepNext =
      nextTime < currentTime || (nextTime === currentTime && doc._id.toString() < current._id.toString());
    if (keepNext) byKey.set(key, doc);
  }
  return Array.from(byKey.values());
}

function mapStoredFileDoc(
  doc: {
    _id: ObjectId;
    filename?: string;
    length?: number;
    uploadDate?: Date;
    metadata?: MvStoredFileMetadata;
  },
) {
  const uploadDate = doc.uploadDate instanceof Date ? doc.uploadDate : new Date();
  const updatedAt =
    doc.metadata?.updatedAt instanceof Date ? doc.metadata.updatedAt : uploadDate;
  const rawName = doc.metadata?.originalFileName || doc.filename || "file";
  const rawRelativePath = doc.metadata?.relativePath || rawName;
  const rawFolderPath = doc.metadata?.folderPath ?? folderPathFromRelativePath(rawRelativePath);
  const name = decodeUploadFilename(rawName);
  const relativePath = decodeUploadFilename(rawRelativePath);
  const folderPath = decodeUploadFilename(rawFolderPath);

  return {
    _id: doc._id.toString(),
    projectId: doc.metadata?.projectId?.toString?.() ?? "",
    subProjectId: doc.metadata?.subProjectId?.toString?.(),
    picAssetId: doc.metadata?.picAssetId?.toString?.(),
    name,
    scope: doc.metadata?.scope,
    relativePath,
    folderPath,
    mimeType: doc.metadata?.mimeType || "application/octet-stream",
    extension:
      doc.metadata?.extension ||
      extractFileExtension(name),
    sizeBytes: typeof doc.length === "number" ? doc.length : 0,
    uploadedAt: uploadDate.toISOString(),
    updatedAt: updatedAt.toISOString(),
    displayOrder:
      typeof doc.metadata?.displayOrder === "number" ? doc.metadata.displayOrder : undefined,
    includeInReport: doc.metadata?.includeInReport === true,
    ...(typeof doc.metadata?.sourceUrl === "string" && doc.metadata.sourceUrl.length > 0
      ? { sourceUrl: doc.metadata.sourceUrl }
      : {}),
  };
}

function picAssetImageFileObjectId(raw: unknown): ObjectId | null {
  if (raw instanceof ObjectId) return raw;
  if (typeof raw === "string") return tryParseObjectId(raw);
  if (raw && typeof raw === "object" && "fileId" in raw) {
    const fileId = (raw as { fileId?: unknown }).fileId;
    if (fileId instanceof ObjectId) return fileId;
    return typeof fileId === "string" ? tryParseObjectId(fileId) : null;
  }
  return null;
}

type ExternalPicAssetImageRef = {
  picAssetId: ObjectId;
  folderName: string;
  imageIndex: number;
  url: string;
  rawUrl: string;
  includeInReport: boolean;
  displayOrder: number;
};

async function uploadExternalPicAssetImageToGridFs(
  db: Awaited<ReturnType<typeof getMongoDb>>,
  projectId: ObjectId,
  ref: ExternalPicAssetImageRef,
): Promise<ObjectId | null> {
  const col = db.collection<{
    _id: ObjectId;
    filename?: string;
    metadata?: MvStoredFileMetadata;
  }>(MV_FILES_FILES_COLLECTION);

  /**
   * كانت هذه المطابقة تتضمن `metadata.displayOrder` أيضاً — وهو غير مستقر إطلاقاً: يُحتسَب
   * من فهرس الصورة داخل `assets.images` وقت الاستدعاء (`picAssetImageDisplayOrder`)، ويتغيّر
   * مع كل صورة إضافية تُضاف لاحقاً لنفس المجلد. أي استدعاء لاحق (كل ضغطة تنزيل تُشغّل
   * `runAssetImageBackfill` بـ `force: true`) كان يفوّت هذه المطابقة فيُعيد رفع نسخة GridFS
   * جديدة لنفس الصورة الخارجية — وهذا هو السبب الجذري لتراكم نسخ مكرَّرة من كل صورة بمرور
   * الوقت. `sourceUrl` وحده (مع `picAssetId`) هوية مستقرة كافية؛ لا حاجة لأي حقل آخر.
   */
  const existing = await col.findOne({
    "metadata.projectId": projectId,
    "metadata.scope": "asset-images",
    "metadata.picAssetId": ref.picAssetId,
    "metadata.sourceUrl": ref.url,
  });
  if (existing) return existing._id;

  const fetched = await fetchExternalAssetImageBuffer(ref.url);
  if (!fetched) return null;

  const fileName = fileNameFromExternalAssetImageUrl(
    ref.url,
    ref.folderName,
    ref.imageIndex,
    fetched.mimeType,
  );
  const folderPath = normalizeMvAssetFolderPath(ref.folderName || "asset");
  const relativePath = sanitizeUploadedRelativePath(
    folderPath ? `${folderPath}/${fileName}` : fileName,
    fileName,
  );
  const now = new Date();
  const metadata: MvStoredFileMetadata = {
    projectId,
    picAssetId: ref.picAssetId,
    scope: "asset-images",
    relativePath,
    folderPath,
    mimeType: fetched.mimeType,
    extension: extractFileExtension(fileName) ?? imageExtensionFromMimeType(fetched.mimeType),
    originalFileName: fileName,
    updatedAt: now,
    includeInReport: ref.includeInReport,
    displayOrder: ref.displayOrder,
    sourceUrl: ref.url,
  };

  const bucket = new GridFSBucket(db, { bucketName: MV_FILES_BUCKET });
  return new Promise<ObjectId>((resolve, reject) => {
    const uploadStream = bucket.openUploadStream(fileName, { metadata });
    uploadStream.on("error", reject);
    uploadStream.on("finish", () => resolve(uploadStream.id as ObjectId));
    uploadStream.end(fetched.data);
  });
}

/** عدد جلبات الصور الخارجية المتوازية أثناء الـ backfill — يقابل بطء صفحة الصور/تنزيل Word. */
const MV_ASSET_IMAGE_EXTERNAL_FETCH_CONCURRENCY = 12;

/**
 * يُصالِح نسخ GridFS («asset-images») مع الحالة الحالية لـ ‎assets.images‎ لكل أصل شاركَته
 * `externalRefs` — يحذف صنفين من التكرار لا يُغطّيهما ‎assetImageFileDedupeKey‎ وقت
 * العرض/التنزيل لأنهما ليسا مجرد تكرار عرض بل نسخ GridFS حقيقية متراكمة في القاعدة:
 *
 * 1. نسخ «يتيمة»: أُنشئت من رابط خارجي (Cloudinary مثلاً) كان صالحاً وقتها، ثم تغيّر رابط
 *    نفس الصورة في ‎assets.images‎ (نقلها لـ DigitalOcean Spaces) — تبقى النسخة القديمة
 *    للأبد ما لم تُحذف، فتظهر الصورة مكرَّرة (نسخة قديمة + نسخة جديدة) في كل مكان.
 * 2. نسخ متسابقة (race): استدعاءان متزامنان لعملية الـ backfill (من نسختين مختلفتين من
 *    الخادم مثلاً) قد يُنشئان معاً نسخة GridFS لنفس ‎sourceUrl‎ قبل أن يرى أحدهما نسخة
 *    الآخر — يُحتفَظ بالأقدم فقط.
 */
async function reconcileExternalAssetImageGridFsDocs(
  db: Awaited<ReturnType<typeof getMongoDb>>,
  projectId: ObjectId,
  externalRefs: ExternalPicAssetImageRef[],
): Promise<void> {
  const validSourceUrlsByPicAsset = new Map<string, Set<string>>();
  for (const ref of externalRefs) {
    const key = ref.picAssetId.toString();
    let set = validSourceUrlsByPicAsset.get(key);
    if (!set) {
      set = new Set();
      validSourceUrlsByPicAsset.set(key, set);
    }
    set.add(ref.url);
  }
  const picAssetIds = Array.from(validSourceUrlsByPicAsset.keys()).map((id) => new ObjectId(id));
  if (picAssetIds.length === 0) return;

  const col = db.collection<{
    _id: ObjectId;
    uploadDate?: Date;
    metadata?: MvStoredFileMetadata;
  }>(MV_FILES_FILES_COLLECTION);
  const docs = await col
    .find({
      "metadata.projectId": projectId,
      "metadata.scope": "asset-images",
      "metadata.picAssetId": { $in: picAssetIds },
      "metadata.sourceUrl": { $exists: true },
    })
    .project<{ _id: ObjectId; uploadDate?: Date; metadata?: MvStoredFileMetadata }>({
      _id: 1,
      uploadDate: 1,
      "metadata.picAssetId": 1,
      "metadata.sourceUrl": 1,
    })
    .toArray();
  if (docs.length === 0) return;

  const groups = new Map<string, typeof docs>();
  for (const doc of docs) {
    const picAssetId = doc.metadata?.picAssetId?.toString?.() ?? "";
    const sourceUrl = String(doc.metadata?.sourceUrl ?? "");
    const key = `${picAssetId}::${sourceUrl}`;
    const group = groups.get(key);
    if (group) group.push(doc);
    else groups.set(key, [doc]);
  }

  const idsToDelete: ObjectId[] = [];
  for (const [key, group] of groups) {
    const [picAssetId, sourceUrl] = key.split("::");
    const isStale = !validSourceUrlsByPicAsset.get(picAssetId!)?.has(sourceUrl!);
    if (isStale) {
      idsToDelete.push(...group.map((d) => d._id));
      continue;
    }
    if (group.length > 1) {
      const sorted = [...group].sort((a, b) => {
        const ta = a.uploadDate instanceof Date ? a.uploadDate.getTime() : 0;
        const tb = b.uploadDate instanceof Date ? b.uploadDate.getTime() : 0;
        if (ta !== tb) return ta - tb;
        return a._id.toString().localeCompare(b._id.toString());
      });
      idsToDelete.push(...sorted.slice(1).map((d) => d._id));
    }
  }
  if (idsToDelete.length === 0) return;

  const bucket = new GridFSBucket(db, { bucketName: MV_FILES_BUCKET });
  await runWithConcurrency(
    idsToDelete.map((id) => async () => {
      try {
        await bucket.delete(id);
      } catch {
        /* حُذفت مسبقاً أو غير موجودة — تجاهل */
      }
    }),
    MV_GRIDFS_PARALLEL_UPLOAD_LIMIT,
  );
}

async function backfillPicAssetGridFsImagesAsAssetFiles(
  db: Awaited<ReturnType<typeof getMongoDb>>,
  projectId: ObjectId,
): Promise<void> {
  const picFolders = await db
    .collection<AssetDoc>(ASSETS_COLLECTION)
    .find({
      projectId,
      ...MV_PHOTO_FOLDER_FILTER,
      ...picAssetImagesExistFilter(),
    })
    .project<{ _id: ObjectId; name?: string | null; images?: unknown }>({
      _id: 1,
      name: 1,
      images: 1,
    })
    .toArray();

  const refsByFileId = new Map<
    string,
    {
      fileId: ObjectId;
      picAssetId: ObjectId;
      folderName: string;
      imageIndex: number;
      includeInReport: boolean;
    }
  >();
  const externalRefs: ExternalPicAssetImageRef[] = [];

  for (const folder of picFolders) {
    const images = flattenPicAssetImagesRaw(folder.images);
    images.forEach((image, imageIndex) => {
      // الفيديو لا يدخل التقرير ولا ملف الصور؛ لا ننزّله لصنع نسخة منه.
      if (isPicAssetVideoRef(image)) return;
      const fileId = picAssetImageFileObjectId(image);
      const folderName = sanitizeUploadedPathPart(folder.name || "asset");
      if (fileId) {
        const key = fileId.toString();
        if (refsByFileId.has(key)) return;
        refsByFileId.set(key, {
          fileId,
          picAssetId: folder._id,
          folderName,
          imageIndex,
          includeInReport: picAssetImageIncludeInReport(image),
        });
        return;
      }

      const external = picAssetExternalImageUrl(image);
      if (!external) return;
      externalRefs.push({
        picAssetId: folder._id,
        folderName,
        imageIndex,
        url: external.url,
        rawUrl: external.rawUrl,
        includeInReport: picAssetImageIncludeInReport(image),
        displayOrder: picAssetImageDisplayOrder(image, imageIndex),
      });
    });
  }

  /**
   * نرفع نسخة ‎GridFS‎ للمعاينة/التقرير فقط — **دون** تعديل ‎assets.images‎.
   * استبدال عنصر ‎{ url, publicId, … }‎ بـ ‎ObjectId‎ كان يفسد هيكل التطبيق الجوال.
   * الرفع يتم بتوازٍ محدود (لا تسلسلياً) — مع مئات الصور الخارجية كان الانتظار على كل صورة
   * دورها (fetch شبكي) هو السبب الرئيسي لبطء صفحة الصور وتنزيل ملف Word.
   */
  await runWithConcurrency(
    externalRefs.map((ref) => async () => {
      try {
        await uploadExternalPicAssetImageToGridFs(db, projectId, ref);
      } catch {
        /* تجاهل فشل الجلب/الرفع لعنصر واحد */
      }
    }),
    MV_ASSET_IMAGE_EXTERNAL_FETCH_CONCURRENCY,
  );

  if (externalRefs.length > 0) {
    await reconcileExternalAssetImageGridFsDocs(db, projectId, externalRefs);
  }

  if (refsByFileId.size === 0) return;

  const fileIds = Array.from(refsByFileId.values()).map((ref) => ref.fileId);
  const col = db.collection<{
    _id: ObjectId;
    filename?: string;
    metadata?: MvStoredFileMetadata;
  }>(MV_FILES_FILES_COLLECTION);
  const docs = await col
    .find({
      _id: { $in: fileIds },
      $or: [
        { "metadata.projectId": projectId },
        { "metadata.projectId": projectId.toString() },
        { "metadata.projectId": { $exists: false } },
        { "metadata.projectId": null },
      ],
    })
    .toArray();

  const now = new Date();
  const ops: AnyBulkWriteOperation<{
    _id: ObjectId;
    filename?: string;
    metadata?: MvStoredFileMetadata;
  }>[] = [];

  for (const doc of docs) {
    const ref = refsByFileId.get(doc._id.toString());
    if (!ref) continue;

    const existingPicAssetId = doc.metadata?.picAssetId?.toString?.() ?? "";
    const needsPathBackfill =
      doc.metadata?.scope !== "asset-images" ||
      existingPicAssetId !== ref.picAssetId.toString() ||
      typeof doc.metadata?.relativePath !== "string" ||
      typeof doc.metadata?.folderPath !== "string";
    const needsDisplayOrderBackfill = typeof doc.metadata?.displayOrder !== "number";
    const needsMetadataBackfill =
      doc.metadata?.projectId?.toString?.() !== projectId.toString() ||
      doc.metadata?.scope !== "asset-images" ||
      existingPicAssetId !== ref.picAssetId.toString() ||
      needsPathBackfill ||
      typeof doc.metadata?.originalFileName !== "string" ||
      doc.metadata?.includeInReport === undefined ||
      doc.metadata?.includeInReport !== ref.includeInReport ||
      needsDisplayOrderBackfill;
    if (!needsMetadataBackfill) continue;

    const folderPath = needsPathBackfill
      ? normalizeMvAssetFolderPath(ref.folderName || "asset")
      : normalizeMvAssetFolderPath(doc.metadata?.folderPath ?? "");
    const fileName = sanitizeUploadedFileName(
      doc.metadata?.originalFileName || doc.filename || `image-${ref.imageIndex + 1}.jpg`,
    );
    const relativePath = needsPathBackfill
      ? sanitizeUploadedRelativePath(folderPath ? `${folderPath}/${fileName}` : fileName, fileName)
      : doc.metadata?.relativePath;

    const setMeta: Record<string, unknown> = {
      "metadata.projectId": projectId,
      "metadata.picAssetId": ref.picAssetId,
      "metadata.scope": "asset-images",
      "metadata.folderPath": folderPath,
      "metadata.relativePath": relativePath,
      "metadata.originalFileName": doc.metadata?.originalFileName || fileName,
      "metadata.updatedAt": now,
      "metadata.includeInReport": ref.includeInReport === true,
    };

    if (needsDisplayOrderBackfill) {
      setMeta["metadata.displayOrder"] = ref.imageIndex;
    }

    ops.push({
      updateOne: {
        filter: { _id: doc._id },
        update: { $set: setMeta },
      },
    });
  }

  if (ops.length > 0) {
    await col.bulkWrite(ops, { ordered: false });
  }
}

const assetImageBackfillJobs = new Map<string, Promise<void>>();
const assetImageBackfillCompleted = new Map<string, { at: number; revision: string }>();
const ASSET_IMAGE_BACKFILL_COOLDOWN_MS = 5 * 60_000;

/**
 * المهلة توفّر إعادة العمل على صور لم تتغير فقط: بعد أي إضافة أو حذف أو تغيير تحديد (بصمة
 * الوسائط تغيّرت) يُعاد التجهيز فوراً، وإلا خرج ملف Word/PowerPoint بصور قديمة حتى تنتهي المهلة.
 */
function runAssetImageBackfill(
  db: Awaited<ReturnType<typeof getMongoDb>>,
  projectId: ObjectId,
  options: { force?: boolean } = {},
): Promise<void> {
  const key = projectId.toString();
  const current = assetImageBackfillJobs.get(key);
  if (current) {
    // مهمة بدأت قبل تغيير لاحق قد لا تراه: ننتظرها ثم نتحقق من البصمة من جديد.
    return current.catch(() => undefined).then(() => runAssetImageBackfill(db, projectId));
  }
  let job: Promise<void>;
  job = (async () => {
    const revision = await assetMediaRevision(db, projectId);
    const last = assetImageBackfillCompleted.get(key);
    if (
      !options.force &&
      last?.revision === revision &&
      Date.now() - last.at < ASSET_IMAGE_BACKFILL_COOLDOWN_MS
    ) {
      return;
    }
    await backfillPicAssetGridFsImagesAsAssetFiles(db, projectId);
    assetImageBackfillCompleted.set(key, { at: Date.now(), revision });
  })()
    .catch((error) => {
      console.warn(
        `[machine-valuation] asset image backfill failed for ${key}: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw error;
    })
    .finally(() => {
      if (assetImageBackfillJobs.get(key) === job) assetImageBackfillJobs.delete(key);
    });
  assetImageBackfillJobs.set(key, job);
  return job;
}

@Injectable()
export class MachineValuationService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MachineValuationService.name);
  private archivePurgeTimer?: ReturnType<typeof setInterval>;
  private readonly assetImagesDownloadJobs = new Map<string, MvAssetImagesDownloadProgress>();
  private readonly assetImageImportJobs = new Map<string, {
    id: string; sourceProjectId: string; targetProjectId: string; userId: string;
    mode: "copy" | "move"; state: "running" | "completed" | "failed";
    foldersTotal: number; foldersDone: number; imagesTotal: number; imagesDone: number;
    error?: string; updatedAt: number;
  }>();

  constructor(private readonly inspectorSpaces: DigitalOceanSpacesService) {
    configureMvTrash({ deleteSpacesObject: (key) => this.inspectorSpaces.deleteObject(key) });
    this.registerTrashKinds();
  }

  onModuleDestroy() {
    if (this.archivePurgeTimer) clearInterval(this.archivePurgeTimer);
  }

  async assertAttachmentAccess(projectId: string, ctx: MvAccessContext, readOnly = false) {
    if (!ctx.userId || (!readOnly && ctx.userRole === "inspector")) throw new ForbiddenException("لا تملك صلاحية تعديل مرفقات التقرير.");
    await this.loadProjectLightForAccess(await getMongoDb(), toId(projectId), ctx);
  }

  async getAttachmentWorkspaces(projectId: string, ctx: MvAccessContext) {
    const project = await this.loadProjectForAccess(await getMongoDb(), toId(projectId), ctx);
    // No asset tree, image backfill or report rendering is needed to show attachments.
    return { project: {
      _id: project._id.toString(), name: project.name, updatedAt: project.updatedAt, reportData: project.reportData,
      valuationAccountingWorkspace: sanitizeValuationAccountingWorkspaceForClient(project.valuationAccountingWorkspace) ?? { version: 1, sources: [], images: [] },
      clientDocumentsWorkspace: sanitizeClientDocumentsWorkspaceForClient(project.clientDocumentsWorkspace) ?? { version: 1, sources: [], images: [] },
      sceCertificateWorkspace: sanitizeSceCertificateWorkspaceForClient(project.sceCertificateWorkspace) ?? { version: 1, sources: [], images: [] },
    } };
  }

  private readonly assetRevisionCache = new Map<string, { expires: number; value: Promise<string> }>();
  async getAssetMediaRevision(projectId: string, ctx: MvAccessContext) {
    const db = await getMongoDb(), pid = toId(projectId);
    await this.loadProjectLightForAccess(db, pid, ctx);
    let row = this.assetRevisionCache.get(projectId);
    if (!row || row.expires < Date.now()) {
      if (this.assetRevisionCache.size > 128) this.assetRevisionCache.clear();
      row = { expires: Number.POSITIVE_INFINITY, value: assetMediaRevision(db, pid) };
      this.assetRevisionCache.set(projectId, row);
      const current = row;
      void current.value.then(() => { current.expires = Date.now() + 2000; }, () => {
        if (this.assetRevisionCache.get(projectId) === current) this.assetRevisionCache.delete(projectId);
      });
    }
    return { revision: await row.value };
  }

  private updateAssetImagesDownloadJob(
    id: string | undefined,
    patch: Partial<MvAssetImagesDownloadProgress>,
  ) {
    if (!id) return;
    const current = this.assetImagesDownloadJobs.get(id);
    if (!current) return;
    const next = { ...current, ...patch, updatedAt: Date.now() };
    this.assetImagesDownloadJobs.set(id, next);
  }

  private trimAssetImagesDownloadJobs() {
    const cutoff = Date.now() - MV_ASSET_DOWNLOAD_JOB_TTL_MS;
    for (const [id, job] of this.assetImagesDownloadJobs) {
      if (job.updatedAt < cutoff) this.assetImagesDownloadJobs.delete(id);
    }
  }

  async getAssetImagesDownloadProgress(
    projectId: string,
    downloadId: string,
    ctx: MvAccessContext,
  ) {
    const db = await getMongoDb();
    const pid = toId(projectId);
    await this.loadProjectLightForAccess(db, pid, ctx);
    this.trimAssetImagesDownloadJobs();
    const job = this.assetImagesDownloadJobs.get(downloadId);
    if (!job || job.projectId !== pid.toString()) {
      throw new NotFoundException("Download progress not found");
    }
    return { ...job };
  }

  /**
   * إزالة الحقل/الفهارس القديمة ‎subProjectId‎ من وثائق مجلدات الصور في ‎assets‎ (لم يعد مستخدماً).
   */
  private async migratePhotoFolderAssetsRemoveSubProjectIdField(
    db: Awaited<ReturnType<typeof getMongoDb>>,
  ) {
    const col = db.collection(ASSETS_COLLECTION);
    try {
      const picIdx = await col.listIndexes().toArray();
      for (const spec of picIdx) {
        if (spec.name === "_id_") continue;
        const key = spec.key as Record<string, number>;
        if (key && Object.prototype.hasOwnProperty.call(key, "subProjectId") && spec.name) {
          await col.dropIndex(spec.name);
        }
      }
    } catch {
      // تجاهل
    }
    await col
      .updateMany(
        { ...MV_PHOTO_FOLDER_FILTER, subProjectId: { $exists: true } },
        { $unset: { subProjectId: "" } } as never,
      )
      .catch(() => undefined);
  }

  /**
   * حذف أي مجموعة تخزين قديمة مُهجورة من المخطط الحالي (كل البيانات في ‎assets‎ فقط).
   * لا يُنشَأ هذا الاسم في التطبيق؛ يُزال من الخادم إن بقي من إصدارات سابقة.
   */
  private async dropAbandonedLegacyPhotoStorageCollection(
    db: Awaited<ReturnType<typeof getMongoDb>>,
  ) {
    /** اسم مجموعة قديمة من مخطط سابق — التطبيق لا يستخدمه؛ يُزال من الخادم فقط إن وُجد */
    const legacyName = "pic_assets";
    try {
      const listed = await db.listCollections({ name: legacyName }).toArray();
      if (listed.length === 0) return;
      const coll = db.collection(legacyName);
      const n = await coll.estimatedDocumentCount().catch(() => 0);
      if (n > 0) {
        this.logger.warn(
          `Removing legacy DB collection (${n} doc(s)). Application storage is assets only; migrate data beforehand if needed.`,
        );
      }
      await coll.drop();
      this.logger.log("Unified storage: assets collection only.");
    } catch (e) {
      this.logger.warn(
        `Legacy storage cleanup: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  private photosTreeParentKey(projectId: ObjectId, parentId: ObjectId): string {
    return `${projectId.toString()}\u001f${parentId.toString()}`;
  }

  private photosTreeLocationKey(
    projectId: ObjectId,
    parentId: ObjectId | null,
    name: string,
  ): string {
    return `${projectId.toString()}\u001f${parentId?.toString() ?? "__root__"}\u001f${normalizeSubProjectName(name)}`;
  }

  private async redirectPhotosFolderReferences(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    projectId: ObjectId,
    fromId: ObjectId,
    toId: ObjectId,
  ) {
    if (fromId.equals(toId)) return;
    const now = new Date();
    await db
      .collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION)
      .updateMany({ projectId, parent: fromId }, { $set: { parent: toId, updatedAt: now } });
    await db
      .collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION)
      .updateMany(
        { projectId, parentSubProjectId: fromId } as Filter<Record<string, unknown>>,
        { $set: { parent: toId, updatedAt: now }, $unset: { parentSubProjectId: "" } } as never,
      );
    await db
      .collection<MvItemDoc>(MV_ITEMS_COLLECTION)
      .updateMany({ projectId, parent: fromId }, { $set: { parent: toId, updatedAt: now } });
    await db
      .collection<MvItemDoc>(MV_ITEMS_COLLECTION)
      .updateMany(
        { projectId, parentSubProjectId: fromId } as Filter<Record<string, unknown>>,
        { $set: { parent: toId, updatedAt: now }, $unset: { parentSubProjectId: "" } } as never,
      );
    await db
      .collection<AssetDoc>(ASSETS_COLLECTION)
      .updateMany({ projectId, parent: fromId }, { $set: { parent: toId, updatedAt: now } });
    await db.collection(MV_FILES_FILES_COLLECTION).updateMany(
      { "metadata.projectId": projectId, "metadata.subProjectId": fromId },
      { $set: { "metadata.subProjectId": toId, "metadata.updatedAt": now } },
    );
    await db.collection(MV_FILES_FILES_COLLECTION).updateMany(
      { "metadata.projectId": projectId, "metadata.picAssetId": fromId },
      { $set: { "metadata.picAssetId": toId, "metadata.updatedAt": now } },
    );
  }

  private async retargetLegacyAssetMirrorFiles(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    projectId: ObjectId,
    legacySubProjectId: ObjectId,
    picAssetId: ObjectId,
  ) {
    if (legacySubProjectId.equals(picAssetId)) return;
    const now = new Date();
    await db.collection(MV_FILES_FILES_COLLECTION).updateMany(
      {
        "metadata.projectId": projectId,
        "metadata.scope": "asset-images",
        "metadata.subProjectId": legacySubProjectId,
      },
      {
        $set: { "metadata.picAssetId": picAssetId, "metadata.updatedAt": now },
        $unset: { "metadata.subProjectId": "" },
      },
    );
    await db.collection(MV_FILES_FILES_COLLECTION).updateMany(
      {
        "metadata.projectId": projectId,
        "metadata.scope": "asset-images",
        "metadata.picAssetId": legacySubProjectId,
      },
      { $set: { "metadata.picAssetId": picAssetId, "metadata.updatedAt": now } },
    );
  }

  private async migratePhotosTreeSubProjectsToItems(
    db: Awaited<ReturnType<typeof getMongoDb>>,
  ) {
    const subProjects = db.collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION);
    const items = db.collection<MvItemDoc>(MV_ITEMS_COLLECTION);
    const photoAssets = db.collection<AssetDoc>(ASSETS_COLLECTION);
    const roots = (await items
      .find({
        name: DEFAULT_PHOTOS_SUBFOLDER_NAME,
        $or: [
          { parent: null },
          {
            $and: [
              { parent: { $exists: false } },
              { parentSubProjectId: { $exists: false } },
            ],
          },
        ],
      } as Filter<MvItemDoc>)
      .toArray()) as MvSubProjectMongoDoc[];

    if (roots.length === 0) return;

    const projectIds = Array.from(
      new Map(roots.map((root) => [root.projectId.toString(), root.projectId])).values(),
    );
    const legacyRows = (await subProjects
      .find({ projectId: { $in: projectIds } })
      .toArray()) as MvSubProjectMongoDoc[];
    if (legacyRows.length === 0) return;

    const legacyChildrenByParent = new Map<string, MvSubProjectMongoDoc[]>();
    for (const row of legacyRows) {
      const parent = getParentIdFromDoc(row);
      if (parent == null) continue;
      const key = this.photosTreeParentKey(row.projectId, parent);
      const bucket = legacyChildrenByParent.get(key);
      if (bucket) bucket.push(row);
      else legacyChildrenByParent.set(key, [row]);
    }

    const orderedLegacyPhotosRows: MvSubProjectMongoDoc[] = [];
    const visited = new Set<string>();
    const queue = roots.map((root) => ({
      projectId: root.projectId,
      folderId: root._id,
    }));
    while (queue.length > 0) {
      const current = queue.shift()!;
      const children =
        legacyChildrenByParent.get(this.photosTreeParentKey(current.projectId, current.folderId)) ??
        [];
      for (const child of children) {
        const idKey = child._id.toString();
        if (visited.has(idKey)) continue;
        visited.add(idKey);
        orderedLegacyPhotosRows.push(child);
        queue.push({ projectId: child.projectId, folderId: child._id });
      }
    }

    if (orderedLegacyPhotosRows.length === 0) return;

    const existingItems = (await items
      .find({ projectId: { $in: projectIds } })
      .toArray()) as MvSubProjectMongoDoc[];
    const itemIdByLocation = new Map<string, ObjectId>();
    for (const item of existingItems) {
      itemIdByLocation.set(
        this.photosTreeLocationKey(
          item.projectId,
          getParentIdFromDoc(item) ?? null,
          item.name,
        ),
        item._id,
      );
    }

    const parentRedirects = new Map<string, ObjectId>();
    let movedFolders = 0;
    let mergedFolders = 0;
    let removedAssetMirrors = 0;

    for (const legacy of orderedLegacyPhotosRows) {
      const originalParent = getParentIdFromDoc(legacy) ?? null;
      const redirectedParent =
        originalParent != null
          ? parentRedirects.get(originalParent.toString()) ?? originalParent
          : null;
      const locationKey = this.photosTreeLocationKey(
        legacy.projectId,
        redirectedParent,
        legacy.name,
      );
      const existingItemId = itemIdByLocation.get(locationKey);

      if (existingItemId && !existingItemId.equals(legacy._id)) {
        await this.redirectPhotosFolderReferences(db, legacy.projectId, legacy._id, existingItemId);
        await subProjects.deleteOne({ _id: legacy._id, projectId: legacy.projectId });
        parentRedirects.set(legacy._id.toString(), existingItemId);
        mergedFolders += 1;
        continue;
      }

      const legacyHasChildren =
        legacyChildrenByParent.get(this.photosTreeParentKey(legacy.projectId, legacy._id))?.length ??
        0;
      const matchingPicAsset =
        redirectedParent != null
          ? await photoAssets.findOne({
              projectId: legacy.projectId,
              parent: redirectedParent,
              name: legacy.name,
              ...MV_PHOTO_FOLDER_FILTER,
            })
          : null;
      if (matchingPicAsset && legacyHasChildren === 0) {
        await this.retargetLegacyAssetMirrorFiles(
          db,
          legacy.projectId,
          legacy._id,
          matchingPicAsset._id,
        );
        await subProjects.deleteOne({ _id: legacy._id, projectId: legacy.projectId });
        removedAssetMirrors += 1;
        continue;
      }

      const now = new Date();
      await items.updateOne(
        { _id: legacy._id, projectId: legacy.projectId } as Filter<MvItemDoc>,
        {
          $setOnInsert: {
            _id: legacy._id,
            projectId: legacy.projectId,
            createdAt: legacy.createdAt ?? now,
          },
          $set: {
            parent: redirectedParent,
            name: legacy.name,
            updatedAt: legacy.updatedAt ?? now,
          },
        } as never,
        { upsert: true },
      );
      await subProjects.deleteOne({ _id: legacy._id, projectId: legacy.projectId });
      itemIdByLocation.set(locationKey, legacy._id);
      movedFolders += 1;
    }

    if (movedFolders > 0 || mergedFolders > 0 || removedAssetMirrors > 0) {
      this.logger.log(
        `Migrated asset-images tree from mv_subprojects: moved=${movedFolders}, merged=${mergedFolders}, removedAssetMirrors=${removedAssetMirrors}`,
      );
    }
  }

  async onModuleInit() {
    if (skipStartupMaintenance()) {
      // الترحيلات والفهارس وحذف المجلدات المهجورة وتنظيف الأرشيف كل ساعة: كلها كتابة على القاعدة كلها
      this.logger.log("startup maintenance skipped (MV_SKIP_STARTUP_MAINTENANCE=1): migrations, indexes, archive purge");
      return;
    }
    const db = await getMongoDb();
    await this.dropAbandonedLegacyPhotoStorageCollection(db);
    const mvCol = db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION);
    await mvCol.createIndex({ companyId: 1 }).catch(() => undefined);
    await mvCol.createIndex({ companyId: 1, createdAt: -1 }).catch(() => undefined);
    await mvCol.createIndex({ userId: 1 }).catch(() => undefined);
    await mvCol.createIndex({ deletedAt: 1, purgeAt: 1 }).catch(() => undefined);
    await mvCol.updateMany(
      { deletedAt: { $type: "date" } } as Filter<MvProjectDoc>,
      [{ $set: { purgeAt: { $dateAdd: { startDate: "$deletedAt", unit: "year", amount: 1 } } } }] as never,
    ).catch((error) => this.logger.warn(`archive retention migration: ${String(error)}`));
    await mvCol
      .updateMany(
        { $or: [{ locations: { $exists: false } }, { locations: null }] } as Filter<MvProjectDoc>,
        { $set: { locations: [] } },
      )
      .catch(() => undefined);
    await mvCol
      .updateMany(
        { $or: [{ contacts: { $exists: false } }, { contacts: null }] } as Filter<MvProjectDoc>,
        { $set: { contacts: [] } },
      )
      .catch(() => undefined);

    const { userCompanyMemberships } = getAuthCollections(db);
    const missingCompanyFilter = {
      $or: [
        { companyId: { $exists: false } },
        { companyId: null },
        { companyId: "" },
      ],
    } as Filter<MvProjectDoc>;
    const orphans = await mvCol
      .find(missingCompanyFilter)
      .project({ _id: 1, userId: 1 })
      .toArray();
    const now = new Date();
    for (const p of orphans) {
      const uid = tryCoerceToObjectId(p.userId);
      if (!uid) continue;
      /** عضوية واحدة حتمية حتى لا يُنسَخ نفس المشروع لعدة شركات عند وجود المستخدم في أكثر من شركة. */
      const mems = await userCompanyMemberships
        .find({ userId: uid })
        .sort({ createdAt: 1 })
        .toArray();
      if (mems.length === 0) continue;
      const chosenCompanyId = mems[0]!.companyId;
      await mvCol.updateOne(
        { _id: p._id },
        { $set: { companyId: chosenCompanyId, updatedAt: now } },
      );
    }

    const sp = db.collection(MV_SUBPROJECTS_COLLECTION);
    const photoAssets = db.collection<AssetDoc>(ASSETS_COLLECTION);
    const itCol = db.collection<MvItemDoc>(MV_ITEMS_COLLECTION);
    await db
      .collection(MV_FILES_FILES_COLLECTION)
      .createIndex({
        "metadata.projectId": 1,
        "metadata.scope": 1,
        "metadata.displayOrder": 1,
        "metadata.relativePath": 1,
        uploadDate: 1,
      })
      .catch(() => undefined);
    await db
      .collection(MV_FILES_FILES_COLLECTION)
      .createIndex({ "metadata.projectId": 1, "metadata.scope": 1, _id: 1 })
      .catch(() => undefined);
    await db
      .collection(MV_FILES_FILES_COLLECTION)
      .createIndex({
        "metadata.projectId": 1,
        "metadata.scope": 1,
        "metadata.picAssetId": 1,
        "metadata.displayOrder": 1,
      })
      .catch(() => undefined);
    await db
      .collection(MV_FILES_FILES_COLLECTION)
      .createIndex({
        "metadata.projectId": 1,
        "metadata.scope": 1,
        "metadata.folderPath": 1,
        "metadata.displayOrder": 1,
      })
      .catch(() => undefined);
    await this.migratePhotoFolderAssetsRemoveSubProjectIdField(db);
    await photoAssets.createIndex({ projectId: 1, parent: 1 }).catch(() => undefined);
    await photoAssets.createIndex({ projectId: 1, isAssetFolder: 1 }).catch(() => undefined);
    await sp.createIndex({ projectId: 1 }).catch(() => undefined);
    await db.collection(MV_SHEETS_COLLECTION).createIndex({ projectId: 1 }).catch(() => undefined);
    await itCol.createIndex({ projectId: 1 }).catch(() => undefined);
    const toRename = await sp
      .find({ parentSubProjectId: { $exists: true } } as Filter<Record<string, unknown>>)
      .toArray();
    for (const row of toRename) {
      const pse = (row as { parentSubProjectId?: ObjectId }).parentSubProjectId;
      if (!pse) continue;
      await sp.updateOne(
        { _id: row._id },
        { $set: { parent: pse }, $unset: { parentSubProjectId: "" } },
      );
    }
    await sp
      .updateMany(
        {
          $and: [
            { parent: { $exists: false } },
            { parentSubProjectId: { $exists: false } },
          ],
        },
        { $set: { parent: null, updatedAt: new Date() } },
      )
      .catch(() => undefined);

    const photosRootMvFilter: Filter<Record<string, unknown>> = {
      name: DEFAULT_PHOTOS_SUBFOLDER_NAME,
      $or: [
        { parent: null },
        {
          $and: [
            { parent: { $exists: false } },
            { parentSubProjectId: { $exists: false } },
          ],
        },
      ],
    };
    const legacyPhotosInMv = await sp.find(photosRootMvFilter as never).toArray();
    for (const leg of legacyPhotosInMv) {
      const d = leg as unknown as MvSubProjectMongoDoc;
      const existsInItems = await itCol.findOne({ _id: d._id, projectId: d.projectId });
      if (existsInItems) {
        await sp.deleteOne({ _id: d._id, projectId: d.projectId }).catch(() => undefined);
        continue;
      }
      try {
        await itCol.insertOne({
          _id: d._id,
          projectId: d.projectId,
          parent: getParentIdFromDoc(d) ?? null,
          name: d.name,
          createdAt: d.createdAt,
          updatedAt: d.updatedAt,
        } as never);
        await sp.deleteOne({ _id: d._id, projectId: d.projectId });
      } catch (e) {
        this.logger.warn(
          `migrate 2.صور المعاينة to items: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }

    try {
      const picIdByProject = await photoAssets
        .aggregate<{ _id: ObjectId; picIds: ObjectId[] }>([
          { $match: MV_PHOTO_FOLDER_FILTER },
          { $group: { _id: "$projectId", picIds: { $addToSet: "$_id" } } },
        ])
        .toArray();
      for (const row of picIdByProject) {
        if (row._id == null || !row.picIds?.length) continue;
        await sp.deleteMany({ projectId: row._id, _id: { $in: row.picIds } });
      }
    } catch (e) {
      this.logger.warn(
        `Remove mv_subprojects rows duplicated with photo-folder asset _id: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }

    const legacyWithAssets = await sp
      .find({
        $or: [
          { isAssetFolder: { $exists: true } },
          { images: { $exists: true } },
          { writtenDescription: { $exists: true } },
        ],
      })
      .toArray();
    const nowM = new Date();
    for (const doc of legacyWithAssets) {
      const d = doc as MvSubProjectMongoDoc & { parentSubProjectId?: ObjectId };
      if (!getParentIdFromDoc(d)) continue;
      const p0 = getParentIdFromDoc(d) as ObjectId;
      const hasPic = await photoAssets.findOne({
        projectId: d.projectId,
        parent: p0,
        ...MV_PHOTO_FOLDER_FILTER,
        ...picAssetLabelFilter(d.name),
      });
      if (hasPic) {
        await sp.updateOne(
          { _id: d._id },
          {
            $unset: {
              isAssetFolder: "",
              writtenDescription: "",
              condition: "",
              assetType: "",
              brand: "",
              code: "",
              model: "",
              manufactureYear: "",
              kilometersDriven: "",
              isPresent: "",
              createdBy: "",
              images: "",
              voiceNotes: "",
              isDone: "",
            },
          },
        );
        continue;
      }
      const p = getParentIdFromDoc(d) as ObjectId;
      const pad: PicAssetDoc = {
        projectId: d.projectId,
        parent: p,
        name: d.name,
        createdAt: d.createdAt,
        updatedAt: nowM,
        isAssetFolder: true,
        writtenDescription: (d as { writtenDescription?: string | null }).writtenDescription ?? null,
        condition: (d as { condition?: string | null }).condition ?? null,
        assetType: ((d as { assetType?: AssetType }).assetType ?? "other") as AssetType,
        subAssetType: (d as { subAssetType?: string | null }).subAssetType ?? null,
        quantity: (d as { quantity?: number | string | null }).quantity ?? null,
        brand: (d as { brand?: string | null }).brand ?? null,
        code: (d as { code?: string | null }).code ?? null,
        model: (d as { model?: string | null }).model ?? null,
        manufactureYear: (d as { manufactureYear?: number | null }).manufactureYear ?? null,
        kilometersDriven: (d as { kilometersDriven?: number | null }).kilometersDriven ?? null,
        isPresent: (d as { isPresent?: boolean }).isPresent === true,
        createdBy: tryCoerceToObjectId((d as { createdBy?: unknown }).createdBy) ?? null,
        images: (d as { images?: ObjectId[] }).images ?? [],
        voiceNotes: (d as { voiceNotes?: ObjectId[] }).voiceNotes ?? [],
        isDone: (d as { isDone?: boolean }).isDone === true,
        asset_location: serializePicAssetLocation(
          (d as { asset_location?: unknown }).asset_location,
        ),
      };
      const shell = await buildPicAssetDocument(
        db,
        pad.projectId,
        pad.parent,
        pad.name,
        nowM,
        pad.createdBy,
      );
      await photoAssets.insertOne({
        ...shell,
        writtenDescription: pad.writtenDescription,
        condition: pad.condition,
        assetType: pad.assetType,
        subAssetType: pad.subAssetType,
        quantity: pad.quantity,
        brand: pad.brand,
        code: pad.code,
        model: pad.model,
        manufactureYear: pad.manufactureYear,
        kilometersDriven: pad.kilometersDriven,
        isPresent: pad.isPresent,
        images: pad.images,
        voiceNotes: pad.voiceNotes,
        isDone: pad.isDone,
        asset_location: pad.asset_location,
        createdAt: pad.createdAt,
        importedAt: pad.createdAt,
        updatedAt: pad.updatedAt,
      });
      await sp.updateOne(
        { _id: d._id },
        {
          $unset: {
            isAssetFolder: "",
            writtenDescription: "",
            condition: "",
            assetType: "",
            brand: "",
            code: "",
            model: "",
            manufactureYear: "",
            kilometersDriven: "",
            isPresent: "",
            createdBy: "",
            images: "",
            voiceNotes: "",
            isDone: "",
          },
        },
      );
    }

    await this.migratePhotosTreeSubProjectsToItems(db);
    void this.purgeExpiredProjects().catch(error => this.logger.error(`archive purge: ${String(error)}`));
    this.archivePurgeTimer = setInterval(() => {
      void this.purgeExpiredProjects().catch(error => this.logger.error(`archive purge: ${String(error)}`));
    }, 60 * 60 * 1000);
    this.archivePurgeTimer.unref?.();
  }

  /**
   * عرض المشاريع حسب الشركة فقط: `companyId` يطابق الشركة النشطة.
   * لا يُستخدم `userId` في التصفية (كان يسبب ظهور مشروع واحد لعدة شركات إذا كان المنشئ عضوًا فيها).
   */
  private buildProjectsVisibleToCompanyFilter(companyIdStr: string): Filter<MvProjectDoc> {
    const coId = tryParseObjectId(companyIdStr);
    if (!coId) return { _id: { $in: [] } };

    return {
      $or: [
        { companyId: coId },
        { companyId: coId.toString() },
      ],
    } as Filter<MvProjectDoc>;
  }

  private assertProjectInScope(project: MvProjectDoc, ctx: MvAccessContext): void {
    if (ctx.isSuperAdmin) return;
    if (!ctx.companyId) {
      throw new NotFoundException("Project not found");
    }
    const ctxCo = tryParseObjectId(ctx.companyId);
    if (!ctxCo) {
      throw new NotFoundException("Project not found");
    }
    if (mvProjectSharesCompany(project, ctxCo)) {
      return;
    }
    throw new NotFoundException("Project not found");
  }

  private inspectorAllowedFolderIds(
    mvList: MvSubProjectMongoDoc[],
    itemList: MvSubProjectMongoDoc[],
    picList: AssetDoc[],
  ): Set<string> {
    const fromMv: FolderTreeEntry[] = mvList.map((m) => {
      const p = getParentIdFromDoc(m);
      return {
        _id: m._id.toString(),
        name: m.name,
        parent: p != null ? p.toString() : null,
      };
    });
    const fromItems: FolderTreeEntry[] = itemList.map((m) => {
      const p = getParentIdFromDoc(m);
      return {
        _id: m._id.toString(),
        name: m.name,
        parent: p != null ? p.toString() : null,
      };
    });
    const mvKeySet = new Set<string>();
    for (const m of mvList) {
      const k = picMatchKeyForMvSub(m as MvSubProjectMongoDoc);
      if (k) mvKeySet.add(k);
    }
    for (const m of itemList) {
      const k = picMatchKeyForMvSub(m as MvSubProjectMongoDoc);
      if (k) mvKeySet.add(k);
    }
    const standalonePics = (picList as PicAssetMongoDoc[]).filter(
      (p) => !mvKeySet.has(picMatchKeyForPicDoc(p)),
    );
    const fromPics: FolderTreeEntry[] = standalonePics
      .filter((p) => p.parent != null)
      .map((p) => ({
        _id: p._id.toString(),
        name: picAssetDisplayName(p),
        parent: p.parent!.toString(),
      }));
    const combined = [...fromMv, ...fromItems, ...fromPics];
    return new Set(
      filterFolderEntriesForInspector(
        combined,
        DEFAULT_PHOTOS_SUBFOLDER_NAME,
      ).map((e) => e._id),
    );
  }

  private async assertInspectorAccessToFolderId(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    projectId: ObjectId,
    folderId: ObjectId,
    ctx: MvAccessContext,
  ) {
    if (ctx.userRole !== "inspector") return;
    const [mvList, itemList, picList] = await Promise.all([
      db
        .collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION)
        .find({ projectId })
        .toArray(),
      db
        .collection<MvItemDoc>(MV_ITEMS_COLLECTION)
        .find({ projectId })
        .toArray(),
      db
        .collection<AssetDoc>(ASSETS_COLLECTION)
        .find({ projectId, ...MV_PHOTO_FOLDER_FILTER })
        .toArray(),
    ]);
    const allowed = this.inspectorAllowedFolderIds(mvList, itemList, picList);
    if (!allowed.has(folderId.toString())) {
      throw new NotFoundException("Sub-project not found");
    }
  }

  /**
   * Same access check as `loadProjectForAccess`, reading only the fields the
   * caller needs (inspection sites / inspector files) instead of the whole
   * project document with its heavy workspaces — uploads, downloads and
   * site autosaves stay fast on large projects.
   */
  private async loadProjectLightForAccess(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    projectId: ObjectId,
    ctx: MvAccessContext,
    projection: Record<string, unknown> = {},
  ): Promise<MvProjectMongoDoc> {
    const project = await db
      .collection<MvProjectDoc>(MV_PROJECTS_COLLECTION)
      .findOne({ _id: projectId }, { projection: { companyId: 1, deletedAt: 1, ...projection } });
    if (!project || project.deletedAt) throw new NotFoundException("Project not found");
    this.assertProjectInScope(project, ctx);
    return project;
  }

  private async loadProjectForAccess(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    projectId: ObjectId,
    ctx: MvAccessContext,
  ): Promise<MvProjectMongoDoc> {
    const project = await db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION).findOne({ _id: projectId });
    if (!project || project.deletedAt) throw new NotFoundException("Project not found");
    this.assertProjectInScope(project, ctx);
    return project;
  }

  /**
   * مجلدات أصول الصور فقط — وثائق ‎`assets`‎ ذات ‎`isAssetFolder`‎ دون ‎`mv_subprojects`‎.
   */
  private async upsertPicAssetFoldersOnly(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    projectId: ObjectId,
    photosParentId: ObjectId,
    names: string[],
    createdBy: ObjectId | null,
  ): Promise<{
    created: PicAssetMongoDoc[];
    existing: PicAssetMongoDoc[];
  }> {
    const uniqueNames = Array.from(
      new Set(names.map((n) => normalizeSubProjectName(n)).filter(Boolean)),
    );
    if (uniqueNames.length === 0) {
      return { created: [], existing: [] };
    }
    const pa = db.collection<AssetDoc>(ASSETS_COLLECTION);
    const existing = await pa
      .find({
        projectId,
        parent: photosParentId,
        ...MV_PHOTO_FOLDER_FILTER,
        $or: [
          { lable: { $in: uniqueNames } },
          { lable: null, name: { $in: uniqueNames } },
          { lable: { $exists: false }, name: { $in: uniqueNames } },
        ],
      })
      .toArray();
    const existingNames = new Set(existing.map((d) => normalizeSubProjectName(picAssetLabel(d))));
    const toCreate = uniqueNames.filter((n) => !existingNames.has(n));
    const now = new Date();
    const created: PicAssetMongoDoc[] = [];
    for (const name of toCreate) {
      const ins = await buildPicAssetDocument(
        db,
        projectId,
        photosParentId,
        name,
        now,
        createdBy,
      );
      const r = await pa.insertOne(ins);
      const row = await pa.findOne({ _id: r.insertedId });
      if (row) created.push(row as PicAssetMongoDoc);
    }
    return { created, existing: existing as PicAssetMongoDoc[] };
  }

  private async upsertSubProjects(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    projectId: ObjectId,
    names: string[],
    parentId?: ObjectId,
    newDocExtras?: Partial<MvSubProjectDoc>,
  ) {
    const uniqueNames = Array.from(
      new Set(names.map((name) => normalizeSubProjectName(name)).filter(Boolean)),
    );
    if (uniqueNames.length === 0) {
      return { created: [] as MvSubProjectMongoDoc[], existing: [] as MvSubProjectMongoDoc[] };
    }

    const filter: Record<string, unknown> = {
      projectId,
      name: { $in: uniqueNames },
    };
    if (parentId) {
      filter.$or = [
        { parent: parentId },
        { parentSubProjectId: parentId } as Record<string, unknown>,
      ];
    } else {
      filter.$or = [
        { parent: null },
        {
          $and: [
            { parent: { $exists: false } },
            { parentSubProjectId: { $exists: false } },
          ],
        },
      ];
    }

    const existing = await db
      .collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION)
      .find(filter)
      .toArray();
    const existingNames = new Set(existing.map((doc) => normalizeSubProjectName(doc.name)));
    const toCreate = uniqueNames.filter((name) => !existingNames.has(name));

    const now = new Date();
    const extras = newDocExtras ?? {};
    const docs: MvSubProjectDoc[] = toCreate.map((name) => ({
      ...extras,
      projectId,
      parent: parentId === undefined ? null : parentId,
      name,
      createdAt: now,
      updatedAt: now,
    }));

    const created: MvSubProjectMongoDoc[] = [];
    if (toCreate.length > 0) {
      const result = await db
        .collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION)
        .insertMany(docs);

      toCreate.forEach((_, index) => {
        const doc = docs[index]!;
        const _id = result.insertedIds[index]!;
        created.push({ _id, ...doc });
      });
    }

    return { created, existing };
  }

  private async upsertItemsFolders(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    projectId: ObjectId,
    names: string[],
    parentId?: ObjectId,
    newDocExtras?: Partial<MvItemDoc>,
  ) {
    const uniqueNames = Array.from(
      new Set(names.map((name) => normalizeSubProjectName(name)).filter(Boolean)),
    );
    if (uniqueNames.length === 0) {
      return { created: [] as MvSubProjectMongoDoc[], existing: [] as MvSubProjectMongoDoc[] };
    }

    const filter: Record<string, unknown> = {
      projectId,
      name: { $in: uniqueNames },
    };
    if (parentId) {
      filter.$or = [
        { parent: parentId },
        { parentSubProjectId: parentId } as Record<string, unknown>,
      ];
    } else {
      filter.$or = [
        { parent: null },
        {
          $and: [
            { parent: { $exists: false } },
            { parentSubProjectId: { $exists: false } },
          ],
        },
      ];
    }

    const items = db.collection<MvItemDoc>(MV_ITEMS_COLLECTION);
    const subProjects = db.collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION);
    const existingItems = (await items.find(filter).toArray()) as MvSubProjectMongoDoc[];

    const existingNames = new Set(existingItems.map((doc) => normalizeSubProjectName(doc.name)));
    const legacySubProjects = (await subProjects.find(filter).toArray()) as MvSubProjectMongoDoc[];
    const movedLegacy: MvSubProjectMongoDoc[] = [];
    for (const legacy of legacySubProjects) {
      const normalized = normalizeSubProjectName(legacy.name);
      if (!normalized || existingNames.has(normalized)) continue;
      const parent = getParentIdFromDoc(legacy);
      const docForItems: MvItemDoc & { _id: ObjectId } = {
        _id: legacy._id,
        projectId: legacy.projectId,
        parent: parent ?? null,
        name: legacy.name,
        createdAt: legacy.createdAt,
        updatedAt: legacy.updatedAt,
        ...(newDocExtras ?? {}),
      };
      await items.updateOne(
        { _id: legacy._id, projectId },
        { $setOnInsert: docForItems },
        { upsert: true },
      );
      await subProjects.deleteOne({ _id: legacy._id, projectId });
      movedLegacy.push(docForItems as MvSubProjectMongoDoc);
      existingNames.add(normalized);
    }

    const toCreate = uniqueNames.filter((name) => !existingNames.has(name));
    const now = new Date();
    const extras = newDocExtras ?? {};
    const docs: MvItemDoc[] = toCreate.map((name) => ({
      ...extras,
      projectId,
      parent: parentId === undefined ? null : parentId,
      name,
      createdAt: now,
      updatedAt: now,
    }));

    const created: MvSubProjectMongoDoc[] = [];
    if (toCreate.length > 0) {
      const result = await items.insertMany(docs);
      toCreate.forEach((_, index) => {
        const doc = docs[index]!;
        const _id = result.insertedIds[index]!;
        created.push({ _id, ...doc });
      });
    }

    return { created, existing: [...existingItems, ...movedLegacy] };
  }

  private async collectDescendantSubProjectIds(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    projectId: ObjectId,
    rootId: ObjectId,
  ) {
    const subs = await db
      .collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION)
      .find({ projectId })
      .project({ _id: 1, parent: 1, parentSubProjectId: 1 })
      .toArray();
    const items = await db
      .collection<MvItemDoc>(MV_ITEMS_COLLECTION)
      .find({ projectId })
      .project({ _id: 1, parent: 1, parentSubProjectId: 1 })
      .toArray();

    const childrenByParent = new Map<string, ObjectId[]>();
    for (const sub of [...subs, ...items]) {
      const par = getParentIdFromDoc(sub);
      if (par == null) continue;
      const key = par.toString();
      const bucket = childrenByParent.get(key);
      if (bucket) bucket.push(sub._id);
      else childrenByParent.set(key, [sub._id]);
    }

    const ids: ObjectId[] = [];
    const queue: ObjectId[] = [rootId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      ids.push(current);
      const children = childrenByParent.get(current.toString()) ?? [];
      queue.push(...children);
    }
    return ids;
  }

  /** شجرة مجلدات الصور في ‎assets‎ ابتداءً من ‎rootPicId‎ (يشمل الجذر). */
  private async collectDescendantPicAssetIds(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    projectId: ObjectId,
    rootPicId: ObjectId,
  ) {
    const pics = await db
      .collection<AssetDoc>(ASSETS_COLLECTION)
      .find({ projectId, ...MV_PHOTO_FOLDER_FILTER })
      .project({ _id: 1, parent: 1 })
      .toArray();
    const childrenByParent = new Map<string, ObjectId[]>();
    for (const p of pics) {
      if (p.parent == null) continue;
      const key = p.parent.toString();
      const bucket = childrenByParent.get(key);
      if (bucket) bucket.push(p._id);
      else childrenByParent.set(key, [p._id]);
    }
    const out: ObjectId[] = [];
    const queue: ObjectId[] = [rootPicId];
    while (queue.length > 0) {
      const current = queue.shift()!;
      out.push(current);
      const children = childrenByParent.get(current.toString()) ?? [];
      queue.push(...children);
    }
    return out;
  }

  /**
   * عند حذف مجلدات ‎mv‎: حذف وثائق مجلد الصور في ‎assets‎ المطابقة بـ ‎(parent, name)‎
   * وأيضاً المجلدات التي ‎parent‎ يشير إلى ‎mv‎ أو ‎pic‎ يُحذف.
   */
  private async collectAllPicForMvDeletion(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    projectId: ObjectId,
    mvIds: ObjectId[],
  ) {
    const sp = db.collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION);
    const it = db.collection<MvItemDoc>(MV_ITEMS_COLLECTION);
    const all = (await db
      .collection<AssetDoc>(ASSETS_COLLECTION)
      .find({ projectId, ...MV_PHOTO_FOLDER_FILTER })
      .toArray()) as PicAssetMongoDoc[];
    const mvIdSet = new Set(mvIds.map((id) => id.toString()));
    const toDel = new Set<string>();
    for (const mid of mvIds) {
      const m =
        (await sp.findOne({ _id: mid, projectId })) ?? (await it.findOne({ _id: mid, projectId }));
      if (!m) continue;
      const pFolder = getParentIdFromDoc(m);
      if (pFolder == null) continue;
      for (const pRow of all) {
        if (pRow.parent == null) continue;
        if (
          pRow.parent.equals(pFolder) &&
          normalizeSubProjectName(pRow.name ?? "") === normalizeSubProjectName(m.name)
        ) {
          toDel.add(pRow._id.toString());
        }
      }
    }
    for (const p of all) {
      if (p.parent == null) continue;
      if (mvIdSet.has(p.parent.toString())) {
        toDel.add(p._id.toString());
      }
    }
    let added = true;
    while (added) {
      added = false;
      for (const p of all) {
        if (toDel.has(p._id.toString())) continue;
        if (p.parent == null) continue;
        if (toDel.has(p.parent.toString())) {
          toDel.add(p._id.toString());
          added = true;
        }
      }
    }
    const candidate = [...toDel].map((s) => new ObjectId(s));
    const existing = await db
      .collection<AssetDoc>(ASSETS_COLLECTION)
      .find({ projectId, _id: { $in: candidate }, ...MV_PHOTO_FOLDER_FILTER })
      .project({ _id: 1 })
      .toArray();
    return existing.map((d) => d._id);
  }

  /** المجلد (mv أو ‎items‎ أو pic) داخل نطاق ‎2.صور المعاينة‎ (الجذر أو أحفاده). */
  private async isInPhotosHoldingSubtree(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    projectId: ObjectId,
    photosRootId: ObjectId,
    folderId: ObjectId,
  ) {
    if (folderId.equals(photosRootId)) return true;
    const sp = db.collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION);
    const it = db.collection<MvItemDoc>(MV_ITEMS_COLLECTION);
    const pa = db.collection<AssetDoc>(ASSETS_COLLECTION);
    const seen = new Set<string>();
    let cur: ObjectId | null = folderId;
    while (cur) {
      if (cur.equals(photosRootId)) return true;
      if (seen.has(cur.toString())) return false;
      seen.add(cur.toString());
      const mv = await sp.findOne({ _id: cur, projectId });
      if (mv) {
        const parentRef = getParentIdFromDoc(mv);
        if (parentRef == null) return false;
        cur = parentRef;
        continue;
      }
      const itDoc = await it.findOne({ _id: cur, projectId });
      if (itDoc) {
        const parentRef = getParentIdFromDoc(itDoc);
        if (parentRef == null) return false;
        cur = parentRef;
        continue;
      }
      const picDoc: PicAssetMongoDoc | null =
        (await pa.findOne({ _id: cur, projectId, ...MV_PHOTO_FOLDER_FILTER })) as PicAssetMongoDoc | null;
      if (picDoc) {
        const pPar = picDoc.parent;
        if (pPar == null) return false;
        cur = pPar;
        continue;
      }
      return false;
    }
    return false;
  }

  private async assertPicAssetFolderCanReceiveImages(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    projectId: ObjectId,
    photosRootId: ObjectId,
    picFolder: Pick<PicAssetMongoDoc, "_id" | "parent">,
  ) {
    const parent = picFolder.parent;
    if (!parent) {
      throw new BadRequestException("مجلد الأصل يجب أن يكون داخل صور المعاينة.");
    }
    if (parent.equals(photosRootId)) return;

    const parentIsNormalFolder =
      (await db.collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION).findOne({
        _id: parent,
        projectId,
      })) ??
      (await db.collection<MvItemDoc>(MV_ITEMS_COLLECTION).findOne({
        _id: parent,
        projectId,
      }));

    if (!parentIsNormalFolder) {
      throw new BadRequestException("مجلد الأصل يجب أن يكون تحت الجذر أو تحت مجلد عادي.");
    }
    const parentUnderPhotos = await this.isInPhotosHoldingSubtree(db, projectId, photosRootId, parent);
    if (!parentUnderPhotos) {
      throw new BadRequestException("مجلد الأصل يجب أن يكون داخل صور المعاينة.");
    }
  }

  /**
   * إنشاء وثيقة ‎2.صور المعاينة‎ في ‎`items`‎ (تُستدعى عند إنشاء مشروع جديد).
   */
  private async ensureInspectionPhotosItemInItems(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    projectId: ObjectId,
  ) {
    const it = db.collection<MvItemDoc>(MV_ITEMS_COLLECTION);
    const existing = await it.findOne({
      projectId,
      name: DEFAULT_PHOTOS_SUBFOLDER_NAME,
      $or: [
        { parent: null },
        {
          $and: [
            { parent: { $exists: false } },
            { parentSubProjectId: { $exists: false } },
          ],
        },
      ],
    });
    if (existing) return existing;

    const now = new Date();
    const ins = await it.insertOne({
      projectId,
      parent: null,
      name: DEFAULT_PHOTOS_SUBFOLDER_NAME,
      createdAt: now,
      updatedAt: now,
    } as never);
    const row = await it.findOne({ _id: ins.insertedId! });
    if (!row) throw new BadRequestException("Could not prepare the inspection photos folder");
    return row;
  }

  private async ensurePhotosRootFolder(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    projectId: ObjectId,
  ) {
    const it = db.collection<MvItemDoc>(MV_ITEMS_COLLECTION);
    const fromItems = await it.findOne({
      projectId,
      name: DEFAULT_PHOTOS_SUBFOLDER_NAME,
      $or: [
        { parent: null },
        {
          $and: [
            { parent: { $exists: false } },
            { parentSubProjectId: { $exists: false } },
          ],
        },
      ],
    });
    if (fromItems) return fromItems;

    const legacy = await db.collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION).findOne({
      projectId,
      name: DEFAULT_PHOTOS_SUBFOLDER_NAME,
      $or: [
        { parent: null },
        {
          $and: [
            { parent: { $exists: false } },
            { parentSubProjectId: { $exists: false } },
          ],
        },
      ],
    });
    if (legacy) {
      const doc: MvItemDoc = {
        projectId: legacy.projectId,
        parent: getParentIdFromDoc(legacy as MvSubProjectMongoDoc) ?? null,
        name: legacy.name,
        createdAt: legacy.createdAt,
        updatedAt: legacy.updatedAt,
      };
      try {
        await it.insertOne({ _id: legacy._id, ...doc } as never);
      } catch (e: unknown) {
        const code = e && typeof e === "object" ? (e as { code?: number }).code : undefined;
        if (code !== 11000) throw e;
      }
      await db
        .collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION)
        .deleteOne({ _id: legacy._id, projectId });
      const moved = await it.findOne({ _id: legacy._id, projectId });
      if (moved) return moved;
    }
    return this.ensureInspectionPhotosItemInItems(db, projectId);
  }

  private getFilesBucket(db: Awaited<ReturnType<typeof getMongoDb>>) {
    return new GridFSBucket(db, { bucketName: MV_FILES_BUCKET });
  }

  private async assertSubProjectContext(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    projectId: ObjectId,
    subProjectId: ObjectId | undefined,
    ctx: MvAccessContext,
  ) {
    await this.loadProjectLightForAccess(db, projectId, ctx);

    if (subProjectId) {
      const inMv = await db.collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION).findOne({
        _id: subProjectId,
        projectId,
      });
      const inItem = await db.collection<MvItemDoc>(MV_ITEMS_COLLECTION).findOne({
        _id: subProjectId,
        projectId,
      });
      const inPic = await db.collection<AssetDoc>(ASSETS_COLLECTION).findOne({
        _id: subProjectId,
        projectId,
        ...MV_PHOTO_FOLDER_FILTER,
      });
      if (!inMv && !inItem && !inPic) {
        throw new NotFoundException("Sub-project not found");
      }
      if (ctx.userRole === "inspector") {
        await this.assertInspectorAccessToFolderId(db, projectId, subProjectId, ctx);
      }
    }
  }

  /* ───────── سلة المحذوفات: أدوات مشتركة ───────── */

  private projectTrashScope(project: { _id: ObjectId; companyId?: unknown }) {
    return {
      projectId: project._id,
      ...(project.companyId != null ? { companyId: project.companyId as ObjectId | string } : {}),
    };
  }

  /** اسم مجلد/أصل في شجرة المشروع، أو ‎null‎ إن لم يعد موجوداً. */
  private async folderNodeName(db: Db, projectId: ObjectId, nodeId: ObjectId | null | undefined): Promise<string | null> {
    if (!nodeId) return null;
    const filter = { _id: nodeId, projectId };
    const node =
      (await db.collection(MV_SUBPROJECTS_COLLECTION).findOne(filter, { projection: { name: 1 } })) ??
      (await db.collection(MV_ITEMS_COLLECTION).findOne(filter, { projection: { name: 1 } })) ??
      (await db.collection(ASSETS_COLLECTION).findOne(filter, { projection: { name: 1, lable: 1 } }));
    if (!node) return null;
    return picAssetDisplayName(node as { name?: unknown; lable?: unknown }) || "—";
  }

  /**
   * ينقل شجرة (مجلدات/أصول/شيتات) إلى السلة: المستندات تُحفظ كما هي وملفاتها
   * تُفصل عن المشروع دون إتلافها. الحذف الفعلي من المجموعات الحية يتم بعد العودة.
   */
  private async trashFolderTree(
    db: Db,
    ctx: MvAccessContext,
    project: MvProjectMongoDoc,
    input: {
      kind: string;
      label: string;
      rootId: ObjectId | null;
      parentId: ObjectId | null | undefined;
      filesFilter: Record<string, unknown>;
      docs: Array<{ collection: string; filter: Record<string, unknown> }>;
    },
  ) {
    const docs: Array<{ collection: string; doc: Record<string, unknown> }> = [];
    for (const source of input.docs) {
      const rows = await db.collection(source.collection).find(source.filter).toArray();
      for (const doc of rows) docs.push({ collection: source.collection, doc });
    }
    const fileCount = await db.collection(MV_FILES_FILES_COLLECTION).countDocuments(input.filesFilter);
    if (docs.length === 0 && fileCount === 0) return null;
    const trashId = new ObjectId();
    await createMvTrashEntry(db, ctx, {
      _id: trashId,
      kind: input.kind,
      label: input.label,
      location: await this.folderNodeName(db, project._id, input.parentId),
      ...this.projectTrashScope(project),
      count: Math.max(1, docs.filter((row) => row.collection !== MV_SHEETS_COLLECTION).length),
      data: { rootId: input.rootId, parentId: input.parentId ?? null, fileCount },
      docs,
      hasFiles: fileCount > 0,
    });
    if (fileCount > 0) await detachMvFilesToTrash(db, trashId, input.filesFilter);
    return trashId;
  }

  /** ينقل إلى السلة كل وسيط اختفى من ‎`images`‎/‎`voiceNotes`‎ أصل، مع موضعه داخله. */
  private async trashRemovedPicAssetMedia(
    db: Db,
    ctx: MvAccessContext,
    project: MvProjectMongoDoc,
    pic: PicAssetMongoDoc,
    field: "images" | "voiceNotes",
    nextValue: unknown,
  ) {
    const assetName = picAssetDisplayName(pic);
    const removed = removedPicAssetMedia((pic as unknown as Record<string, unknown>)[field], nextValue);
    if (removed.length === 0) return;
    // نسخة المعاينة تُنقل مع صورتها إلى السجل نفسه: تختفي من التقرير فوراً وتعود معها عند الاستعادة.
    const mirrorIds = new Map<string, ObjectId[]>();
    if (field === "images") {
      const mirrors = await db
        .collection<AssetImageFileRow>(MV_FILES_FILES_COLLECTION)
        .find({
          "metadata.projectId": project._id,
          "metadata.scope": "asset-images",
          "metadata.picAssetId": pic._id,
          "metadata.sourceUrl": { $type: "string", $ne: "" },
        } as never)
        .project<{ _id: ObjectId; metadata?: { sourceUrl?: string } }>({ "metadata.sourceUrl": 1 })
        .toArray();
      for (const mirror of mirrors) {
        const key = stableAssetImageSourceUrl(mirror.metadata?.sourceUrl ?? "");
        mirrorIds.set(key, [...(mirrorIds.get(key) ?? []), mirror._id]);
      }
    }
    for (const placement of removed) {
      const external = field === "images" ? picAssetExternalImageUrl(placement.image) : null;
      const mirrors = external ? mirrorIds.get(stableAssetImageSourceUrl(external.url)) ?? [] : [];
      const trashId = await createMvTrashEntry(db, ctx, {
        hasFiles: mirrors.length > 0,
        kind: field === "images" ? "assetImage" : "assetVoiceNote",
        label: picAssetMediaLabel(placement.image, assetName),
        location: assetName || null,
        ...this.projectTrashScope(project),
        data: { picAssetId: pic._id, fileId: picAssetImageFileObjectId(placement.image) },
        payload: [{ role: "mediaRef", doc: { picAssetId: pic._id, field, ...placement } }],
      });
      if (mirrors.length > 0) {
        await detachMvFilesToTrash(db, trashId, { _id: { $in: mirrors }, "metadata.projectId": project._id });
      }
    }
  }

  /**
   * يقارن مستند المشروع قبل الحفظ وبعده وينقل إلى السلة كل عنصر اختفى من
   * المصفوفات المتتبَّعة (ضمن الحقول التي مسّها الطلب فقط).
   */
  private async trashRemovedProjectItems(
    db: Db,
    ctx: MvAccessContext,
    before: MvProjectMongoDoc,
    after: Partial<MvProjectDoc>,
    touchedFields: string[],
  ) {
    const specs = MV_PROJECT_TRASH_SPECS.filter((spec) => touchedFields.includes(spec.field.split(".")[0]!));
    if (specs.length === 0) return;
    const removals = groupEmbeddedRemovals(
      diffRemovedEmbeddedItems(before, after, specs),
      (child, parent) => {
        const childField = child.path[0]!.field;
        const parentField = parent.path[0]!.field;
        const childItem = (child.item ?? {}) as Record<string, unknown>;
        const parentId = (parent.item as { id?: unknown } | null)?.id;
        if (parentField === "reportData.customSections" && childField === "reportData.customFields") {
          return childItem.sectionId === parentId;
        }
        // صور الملف المقتطعة تتبع ملفها المصدر.
        return parentField.endsWith(".sources") &&
          childField === parentField.replace(/\.sources$/, ".images") &&
          childItem.sourceId === parentId;
      },
    );
    if (removals.length === 0) return;
    for (const removal of removals) {
      if (removal.kind !== "inspectionSite") continue;
      const siteId = String((removal.item as { id?: unknown }).id ?? "");
      removal.data = {
        siteId,
        // ملفات الموقع تصير عامة عند حذفه؛ نحفظها لتعود إليه عند استعادته.
        fileIds: normalizeInspectorFilesArray(before.inspectorFiles)
          .filter((file) => file.locationIds?.includes(siteId))
          .map((file) => file.id),
        contacts: (Array.isArray(before.contacts) ? before.contacts : [])
          .filter((contact) => contact?.locationId === siteId),
      };
    }
    await trashEmbeddedRemovals(
      db,
      ctx,
      { collection: MV_PROJECTS_COLLECTION, docId: before._id, ...this.projectTrashScope(before) },
      removals,
    );
  }

  /**
   * حذف «ناعم» داخل بيانات التقرير لا يظهر كعنصر اختفى من مصفوفة:
   * إخفاء قسم أساسي من التقرير، أو تفريغ نص قابل للتحرير.
   */
  private async trashReportDataSoftRemovals(
    db: Db,
    ctx: MvAccessContext,
    before: MvProjectMongoDoc,
    after: Partial<MvProjectDoc>,
    labels: Record<string, unknown>,
  ) {
    const labelFor = (key: string) => trashTextSnippet(labels[key]) || "";
    const scope = this.projectTrashScope(before);
    const hiddenBefore = new Set(before.reportData?.reportHiddenAnchorIds ?? []);
    for (const anchorId of after.reportData?.reportHiddenAnchorIds ?? []) {
      if (hiddenBefore.has(anchorId)) continue;
      await createMvTrashEntry(db, ctx, {
        kind: "reportBuiltInSection",
        label: labelFor(anchorId) || anchorId,
        ...scope,
        data: { anchorId },
      });
    }
    const textBefore = before.reportData?.reportTextOverrides ?? {};
    for (const [key, value] of Object.entries(after.reportData?.reportTextOverrides ?? {})) {
      if (value !== "" || textBefore[key] === "") continue;
      const previous = textBefore[key];
      await createMvTrashEntry(db, ctx, {
        kind: "reportText",
        label: trashTextSnippet(previous) || labelFor(key) || key,
        ...scope,
        data: { key, hadOverride: previous !== undefined },
        payload: [{ role: "text", doc: previous ?? null }],
      });
    }
  }

  /** يعيد مراجع الوسائط إلى أصولها (الخانة والترتيب نفسيهما). الأصول غير الموجودة تُتجاوز. */
  private async restoreTrashedMediaRefs(db: Db, entry: MvTrashEntry, payload: Array<{ role: string; doc: unknown }>) {
    const assets = db.collection<AssetDoc>(ASSETS_COLLECTION);
    for (const row of payload) {
      if (row.role !== "mediaRef" || !row.doc || typeof row.doc !== "object") continue;
      const ref = row.doc as { picAssetId?: unknown; field?: unknown } & PicAssetMediaPlacement;
      const picAssetId = tryCoerceToObjectId(ref.picAssetId);
      if (!picAssetId || !entry.projectId) continue;
      const field = ref.field === "voiceNotes" ? "voiceNotes" : "images";
      const asset = await assets.findOne(
        { _id: picAssetId, projectId: entry.projectId },
        { projection: { [field]: 1 } },
      );
      if (!asset) continue;
      const restored = restorePicAssetMediaPlacement(
        (asset as unknown as Record<string, unknown>)[field],
        { slot: ref.slot ?? null, index: ref.index ?? null, image: ref.image },
      );
      if (!restored.changed) continue;
      await assets.updateOne(
        { _id: picAssetId, projectId: entry.projectId },
        { $set: { [field]: restored.next, updatedAt: new Date() } as never },
      );
    }
  }

  private registerTrashKinds() {
    const requireParentNodes = async (db: Db, entry: MvTrashEntry) => {
      if (!entry.projectId) return;
      for (const [key, message] of [
        ["parentId", "المجلد الأب لهذا العنصر محذوف. استعد المجلد الأب أولاً."],
        ["folderId", "المجلد الذي يحتوي هذا العنصر محذوف. استعد المجلد أولاً."],
        ["picAssetId", "الأصل الذي ينتمي إليه هذا العنصر محذوف. استعد الأصل أولاً."],
      ] as const) {
        const nodeId = tryCoerceToObjectId(entry.data[key]);
        if (nodeId && !(await this.folderNodeName(db, entry.projectId, nodeId))) {
          throw new BadRequestException(message);
        }
      }
    };
    const restoreMedia = (db: Db, entry: MvTrashEntry, payload: Array<{ role: string; doc: unknown }>) =>
      this.restoreTrashedMediaRefs(db, entry, payload);

    registerMvTrashKind("sheet", { beforeRestore: requireParentNodes });
    registerMvTrashKind("folder", { beforeRestore: requireParentNodes });
    registerMvTrashKind("assetFolder", { beforeRestore: requireParentNodes });
    registerMvTrashKind("projectFile", { beforeRestore: requireParentNodes, restore: restoreMedia });
    registerMvTrashKind("assetVoiceNote", { beforeRestore: requireParentNodes, restore: restoreMedia });
    registerMvTrashKind("assetImage", {
      beforeRestore: requireParentNodes,
      restore: restoreMedia,
      purge: async (db, entry, payload) => {
        // كائن ‎Spaces‎ يُتلف فقط إن كان ملكاً للنظام ولم يعد أي أصل يشير إليه.
        for (const row of payload) {
          if (row.role !== "mediaRef") continue;
          const image = (row.doc as { image?: unknown } | null)?.image;
          if (!image || typeof image !== "object" || image instanceof ObjectId) continue;
          const ref = image as { publicId?: unknown; url?: unknown };
          if (typeof ref.publicId !== "string" || typeof ref.url !== "string") continue;
          if (ref.url !== this.inspectorSpaces.publicUrlForKey(ref.publicId)) continue;
          // لا يُحذف من التخزين إلا مفتاح تحت مجلد هذا المشروع.
          if (!entry.projectId || !this.inspectorSpaces.isAssetImageKeyOfProject(ref.publicId, entry.projectId.toString())) continue;
          const stillUsed = await db.collection(ASSETS_COLLECTION).countDocuments({
            ...(entry.projectId ? { projectId: entry.projectId } : {}),
            $or: ["images", "images.plate", "images.odometer", "images.brand", "images.details", "images.other"]
              .map((path) => ({ [`${path}.publicId`]: ref.publicId })),
          }, { limit: 1 });
          if (!stillUsed) await this.inspectorSpaces.deleteObject(ref.publicId).catch(() => undefined);
        }
      },
    });
    registerMvTrashKind("inspectionSite", {
      restore: async (db, entry) => {
        // الموقع عاد إلى ‎`locations`‎؛ نعيد معه أرقام تواصله وربط ملفاته.
        if (!entry.projectId) return;
        const projects = db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION);
        const project = await projects.findOne(
          { _id: entry.projectId }, { projection: { contacts: 1, inspectorFiles: 1 } });
        if (!project) return;
        const siteId = String(entry.data.siteId ?? "");
        const fileIds = new Set((Array.isArray(entry.data.fileIds) ? entry.data.fileIds : []).map(String));
        const contacts = Array.isArray(project.contacts) ? [...project.contacts] : [];
        for (const contact of (Array.isArray(entry.data.contacts) ? entry.data.contacts : []) as MvProjectContact[]) {
          const exists = contacts.some((row) =>
            row.locationId === contact.locationId && row.type === contact.type && row.phone === contact.phone);
          if (!exists) contacts.push(contact);
        }
        const inspectorFiles = (Array.isArray(project.inspectorFiles) ? project.inspectorFiles : []).map((file) =>
          siteId && fileIds.has(file.id) && !(file.locationIds ?? []).includes(siteId)
            ? { ...file, locationIds: [...(file.locationIds ?? []), siteId] }
            : file);
        await projects.updateOne({ _id: project._id }, { $set: { contacts, inspectorFiles } });
      },
    });
    registerMvTrashKind("reportBuiltInSection", {
      restore: async (db, entry) => {
        if (!entry.projectId) return;
        await db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION).updateOne(
          { _id: entry.projectId },
          { $pull: { "reportData.reportHiddenAnchorIds": String(entry.data.anchorId ?? "") }, $set: { updatedAt: new Date() } },
        );
      },
    });
    registerMvTrashKind("sheetColumn", {
      beforeRestore: async (db, entry) => {
        const sheet = await db.collection<MvSheetDoc>(MV_SHEETS_COLLECTION)
          .findOne({ _id: tryCoerceToObjectId(entry.data.sheetId) ?? new ObjectId() }, { projection: { headers: 1 } });
        if (!sheet) throw new BadRequestException("الجدول الذي ينتمي إليه هذا العمود محذوف. استعد الجدول أولاً.");
        if ((sheet.headers ?? []).includes(String(entry.data.header ?? ""))) {
          throw new BadRequestException("يوجد عمود بالاسم نفسه في الجدول حالياً.");
        }
      },
      restore: async (db, entry, payload) => {
        const sheets = db.collection<MvSheetDoc>(MV_SHEETS_COLLECTION);
        const sheet = await sheets.findOne({ _id: tryCoerceToObjectId(entry.data.sheetId) ?? new ObjectId() });
        if (!sheet) return;
        const header = String(entry.data.header ?? "");
        const headers = [...(sheet.headers ?? [])];
        const at = Math.max(0, Math.min(Number(entry.data.index) || 0, headers.length));
        const values = ((payload.find((row) => row.role === "column")?.doc as { values?: unknown[] } | undefined)?.values ?? []);
        const rows = sheet.rowValues ?? recordsToRowValues(headers, sheet.rows ?? []);
        headers.splice(at, 0, header);
        const rowValues = rows.map((row, rowIndex) => {
          const next = [...row];
          while (next.length < headers.length - 1) next.push(null);
          next.splice(at, 0, (values[rowIndex] ?? null) as string | number | null);
          return next;
        });
        await sheets.updateOne(
          { _id: sheet._id },
          { $set: { headers, rowValues, updatedAt: new Date() }, $unset: { rows: "" } },
        );
      },
    });
    registerMvTrashKind("reportDataReset", {
      restore: async (db, entry, payload) => {
        const snapshot = payload.find((row) => row.role === "reportData")?.doc;
        if (!entry.projectId || !snapshot || typeof snapshot !== "object") return;
        const projects = db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION);
        const project = await projects.findOne(
          { _id: entry.projectId }, { projection: { referenceNumber: 1, "reportData.reportReference": 1 } });
        if (!project) return;
        const reportData = sanitizeReportData(snapshot as Record<string, unknown>);
        // الرقم المرجعي ملك المشروع الحالي ولا يعود مع اللقطة.
        const reference = trimReferenceNumber(project.reportData?.reportReference) ||
          trimReferenceNumber(project.referenceNumber);
        if (reference) reportData.reportReference = reference;
        await projects.updateOne({ _id: project._id }, { $set: { reportData, updatedAt: new Date() } });
      },
    });
    registerMvTrashKind("reportText", {
      restore: async (db, entry, payload) => {
        if (!entry.projectId) return;
        const projects = db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION);
        const project = await projects.findOne(
          { _id: entry.projectId }, { projection: { "reportData.reportTextOverrides": 1 } });
        const key = String(entry.data.key ?? "");
        const overrides = { ...(project?.reportData?.reportTextOverrides ?? {}) };
        // إن كتب المستخدم نصاً جديداً بعد الحذف فلا نستبدله.
        if (!key || (overrides[key] ?? "") !== "") {
          throw new BadRequestException("هذا النص أُعيدت كتابته بعد الحذف؛ احذف النص الحالي أولاً لاستعادة السابق.");
        }
        const previous = payload.find((row) => row.role === "text")?.doc;
        if (entry.data.hadOverride && typeof previous === "string") overrides[key] = previous;
        else delete overrides[key];
        await projects.updateOne(
          { _id: entry.projectId },
          { $set: { "reportData.reportTextOverrides": overrides, updatedAt: new Date() } },
        );
      },
    });
    registerMvTrashKind("inspectorFile", {
      restore: async (db, entry) => {
        // مواقع المعاينة قد تكون تغيّرت: يبقى الملف مرتبطاً بالمواقع الموجودة فقط (أو عاماً).
        const project = entry.projectId
          ? await db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION)
            .findOne({ _id: entry.projectId }, { projection: { locations: 1, inspectorFiles: 1 } })
          : null;
        if (!project || !Array.isArray(project.inspectorFiles)) return;
        const known = new Set((project.locations ?? []).map((location) => String((location as { id?: unknown }).id ?? "")));
        let changed = false;
        const files = project.inspectorFiles.map((file) => {
          if (!Array.isArray(file.locationIds)) return file;
          const locationIds = file.locationIds.filter((id) => known.has(String(id)));
          if (locationIds.length === file.locationIds.length) return file;
          changed = true;
          return { ...file, locationIds };
        });
        if (changed) {
          await db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION)
            .updateOne({ _id: project._id }, { $set: { inspectorFiles: files } });
        }
      },
      purge: async (db, _entry, payload) => {
        const item = payload.find((row) => row.role === "item")?.doc;
        for (const file of normalizeInspectorFilesArray(item ? [item] : [])) {
          await this.deleteInspectorBlobFromStores(db, file);
        }
      },
    });
  }

  private async deleteStoredFiles(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    filter: Record<string, unknown>,
  ) {
    const bucket = this.getFilesBucket(db);
    const files = await db
      .collection<{ _id: ObjectId; metadata?: MvStoredFileMetadata }>(MV_FILES_FILES_COLLECTION)
      .find(filter, { projection: { _id: 1, metadata: 1 } })
      .toArray();

    for (const file of files) {
      const meta = file.metadata;
      if (meta?.storage === "digitalocean" && meta.spacesKey?.trim()) {
        try {
          await this.inspectorSpaces.deleteObject(meta.spacesKey.trim());
        } catch (err) {
          this.logger.warn(
            `deleteStoredFiles Spaces: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        await db.collection(MV_FILES_FILES_COLLECTION).deleteOne({ _id: file._id });
      } else {
        try {
          await bucket.delete(file._id);
        } catch (err) {
          this.logger.warn(
            `deleteStoredFiles GridFS: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    return files.length;
  }

  private async getStoredFileDoc(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    projectId: ObjectId,
    fileId: ObjectId,
  ) {
    const file = await db
      .collection<{
        _id: ObjectId;
        filename?: string;
        length?: number;
        uploadDate?: Date;
        metadata?: MvStoredFileMetadata;
      }>(MV_FILES_FILES_COLLECTION)
      .findOne({
        _id: fileId,
        "metadata.projectId": projectId,
      });

    if (!file) throw new NotFoundException("File not found");
    return file;
  }
  /* ───────── Projects ───────── */

  /**
   * Computes display numbers for projects that were created before the
   * counter was introduced. Within each company, missing values are filled
   * in ascending `createdAt` order so the visible numbering stays stable.
   */
  /**
   * Lazily persists a `displayNumber` for a single project that was created
   * before the counter existed (legacy data). Returns the resolved number.
   */
  private async ensureDisplayNumberForProject(
    db: Db,
    project: {
      _id: ObjectId;
      companyId?: ObjectId | string;
      displayNumber?: number;
      referenceNumber?: string | null;
      createdAt?: Date;
      reportData?: MvProjectReportData;
    },
  ): Promise<number | null> {
    const existingDisplay =
      typeof project.displayNumber === "number" && Number.isFinite(project.displayNumber)
        ? project.displayNumber
        : null;
    const existingReference = trimReferenceNumber(project.referenceNumber);
    const companyIdRaw = project.companyId;
    let companyOid: ObjectId | null = null;
    if (companyIdRaw instanceof ObjectId) {
      companyOid = companyIdRaw;
    } else if (typeof companyIdRaw === "string" && companyIdRaw.trim()) {
      companyOid = tryParseObjectId(companyIdRaw.trim());
    }

    const persistSerialFields = async (displayNumber: number, referenceNumber: string | null) => {
      const $set: Record<string, unknown> = { displayNumber };
      const already = trimReferenceNumber(project.referenceNumber);
      const resolvedReference = already ?? trimReferenceNumber(referenceNumber);
      if (resolvedReference && !already) {
        $set.referenceNumber = resolvedReference;
        project.referenceNumber = resolvedReference;
      }
      const currentReportRef = trimReferenceNumber(project.reportData?.reportReference);
      if (!currentReportRef && resolvedReference) {
        $set["reportData.reportReference"] = resolvedReference;
        project.reportData = { ...(project.reportData ?? {}), reportReference: resolvedReference };
      }
      await db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION).updateOne({ _id: project._id }, { $set });
    };

    const formatForCompany = async (displayNumber: number, at: Date) => {
      const already = trimReferenceNumber(project.referenceNumber);
      if (already) return already;
      if (!companyOid) return null;
      try {
        const company = await getAuthCollections(db).companies.findOne(
          { _id: companyOid },
          { projection: { serialNumbering: 1 } },
        );
        const settings = resolveSerialNumberingSettings(company?.serialNumbering);
        return formatReferenceNumber(settings.referenceNumber, displayNumber, at);
      } catch (err) {
        this.logger.warn(
          `formatReferenceNumber failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        return null;
      }
    };

    if (existingDisplay != null) {
      const currentReportRef = trimReferenceNumber(project.reportData?.reportReference);
      if (!existingReference && companyOid) {
        const createdAt = project.createdAt instanceof Date ? project.createdAt : new Date();
        const formatted = await formatForCompany(existingDisplay, createdAt);
        if (formatted) {
          try {
            await persistSerialFields(existingDisplay, formatted);
          } catch {
            // best-effort backfill
            if (!currentReportRef) {
              project.reportData = { ...(project.reportData ?? {}), reportReference: formatted };
            }
          }
        }
      } else if (existingReference && !currentReportRef) {
        try {
          await persistSerialFields(existingDisplay, existingReference);
        } catch {
          project.reportData = { ...(project.reportData ?? {}), reportReference: existingReference };
        }
      }
      return existingDisplay;
    }
    if (!companyOid) return null;
    try {
      const projectDoc = await db
        .collection<MvProjectDoc>(MV_PROJECTS_COLLECTION)
        .findOne({ _id: project._id }, { projection: { createdAt: 1, reportData: 1, referenceNumber: 1 } });
      const createdAt = projectDoc?.createdAt instanceof Date ? projectDoc.createdAt : new Date(0);
      if (projectDoc?.reportData) project.reportData = projectDoc.reportData;
      if (!project.referenceNumber && projectDoc?.referenceNumber) {
        project.referenceNumber = projectDoc.referenceNumber;
      }
      const olderCount = await db
        .collection<MvProjectDoc>(MV_PROJECTS_COLLECTION)
        .countDocuments({ companyId: companyOid, createdAt: { $lt: createdAt } });
      const next = olderCount + 1;
      const formatted = await formatForCompany(next, createdAt);
      await persistSerialFields(next, formatted);
      project.displayNumber = next;
      try {
        await getAuthCollections(db).companies.updateOne(
          { _id: companyOid, $or: [{ projectSequenceCounter: { $exists: false } }, { projectSequenceCounter: { $lt: next } }] },
          { $set: { projectSequenceCounter: next } },
        );
      } catch {
        // counter sync is best-effort
      }
      return next;
    } catch (err) {
      this.logger.warn(
        `ensureDisplayNumberForProject failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  /**
   * Computes display numbers for projects that were created before the
   * counter was introduced. Within each company, missing values are filled
   * in ascending `createdAt` order so the visible numbering stays stable.
   */
  private static fillMissingProjectDisplayNumbers<
    T extends {
      _id: string;
      companyId: string | null;
      displayNumber: number | null;
      referenceNumber?: string | null;
      createdAt: string;
    },
  >(rows: T[]): T[] {
    const byCompany = new Map<string, T[]>();
    for (const row of rows) {
      const key = row.companyId ?? "__no_company__";
      const bucket = byCompany.get(key) ?? [];
      bucket.push(row);
      byCompany.set(key, bucket);
    }
    for (const bucket of byCompany.values()) {
      const taken = new Set(
        bucket
          .map((r) => r.displayNumber)
          .filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n > 0),
      );
      const needsFill = bucket
        .filter((r) => r.displayNumber == null)
        .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
      let next = 1;
      for (const r of needsFill) {
        while (taken.has(next)) next += 1;
        r.displayNumber = next;
        taken.add(next);
        next += 1;
      }
    }
    return rows;
  }

  async listProjects(ctx: MvAccessContext) {
    if (!ctx.isSuperAdmin) {
      if (!ctx.userId) {
        throw new UnauthorizedException("يجب تسجيل الدخول لعرض مشاريع التقييم.");
      }
      if (!ctx.companyId) {
        throw new ForbiddenException(
          "يجب أن يكون حسابك مرتبطاً بشركة لعرض مشاريع تقييم الآلات والمعدات.",
        );
      }
    }

    const db = await getMongoDb();
    const col = db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION);
    /** قائمة خفيفة — بدون مواقع/جهات اتصال/تعيينات (تُجلب عند فتح المشروع). */
    const projectListProject = {
      name: 1,
      companyId: 1,
      displayNumber: 1,
      referenceNumber: 1,
      createdAt: 1,
      updatedAt: 1,
      userId: 1,
      workflowStatus: 1,
      stage: 1,
      reportType: 1,
      reportData: {
        reportDataModelId: 1,
        valuationMethod: 1,
        /** رقم التقرير المعتمد للرفع — يعرضه عمود «الرقم المرجعي» (عرض فقط). */
        reportReference: 1,
        valuationPurpose: 1,
        valuePremise: 1,
        valuationBasis: 1,
        reportTitle: 1,
        reportIssueDate: 1,
        inspectionDate: 1,
        valuationDate: 1,
        inspectionLocation: 1,
        clientName: 1,
        finalValue: 1,
        reportTemplateId: 1,
      },
      taqeem: { lastCheck: 1, ready: 1, submission: 1 },
    } as const;

    let projects: MvProjectMongoDoc[];
    if (ctx.isSuperAdmin) {
      projects = (await col
        .find({ deletedAt: null })
        .project(projectListProject)
        .sort({ createdAt: -1 })
        .toArray()) as MvProjectMongoDoc[];
    } else if (ctx.companyId) {
      const filter = this.buildProjectsVisibleToCompanyFilter(ctx.companyId);
      projects = (await col
        .find({ ...filter, deletedAt: null })
        .project(projectListProject)
        .sort({ createdAt: -1 })
        .toArray()) as MvProjectMongoDoc[];
    } else {
      projects = [];
    }

    if (projects.length === 0) {
      return [];
    }

    const projectIds = projects.map((p) => p._id);
    const matchInProjects = { $match: { projectId: { $in: projectIds } } } as const;
    const groupByProject = { $group: { _id: "$projectId", count: { $sum: 1 } } } as const;

    const [counts, itemCounts, sheetAgg, picAssetAgg, valuationImageAgg, clientDocumentImageAgg] =
      await Promise.all([
      db
        .collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION)
        .aggregate<{ _id: ObjectId | null; count: number }>([matchInProjects, groupByProject])
        .toArray()
        .catch((err) => {
          this.logger.warn(
            `listProjects: subProject aggregate failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          return [] as { _id: ObjectId | null; count: number }[];
        }),
      db
        .collection<MvItemDoc>(MV_ITEMS_COLLECTION)
        .aggregate<{ _id: ObjectId | null; count: number }>([matchInProjects, groupByProject])
        .toArray()
        .catch((err) => {
          this.logger.warn(
            `listProjects: items aggregate failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          return [] as { _id: ObjectId | null; count: number }[];
        }),
      db
        .collection<MvSheetDoc>(MV_SHEETS_COLLECTION)
        .aggregate<{ _id: ObjectId | null; count: number }>([matchInProjects, groupByProject])
        .toArray()
        .catch((err) => {
          this.logger.warn(
            `listProjects: sheet aggregate failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          return [] as { _id: ObjectId | null; count: number }[];
        }),
      db
        .collection<AssetDoc>(ASSETS_COLLECTION)
        .aggregate<{
          _id: ObjectId | null;
          picAssetCount: number;
          imageCount: number;
          valuedAssetCount: number;
        }>([
          { $match: { projectId: { $in: projectIds }, ...MV_PHOTO_FOLDER_FILTER } },
          {
            $group: {
              _id: "$projectId",
              picAssetCount: { $sum: 1 },
              // «تقييم الأصول»: الأصل محدّد «التقييم مكتمل» (valuation.x.val.done).
              valuedAssetCount: {
                $sum: { $cond: [{ $eq: ["$valuation.x.val.done", true] }, 1, 0] },
              },
              // العدد الفعلي للصور؛ الحقل المخزن ‎imageCount‎ لا يتغير عند الحذف.
              imageCount: { $sum: mongoPicAssetImagesCount("$images") },
            },
          },
        ])
        .toArray()
        .catch((err) => {
          this.logger.warn(
            `listProjects: pic asset aggregate failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          return [] as {
            _id: ObjectId | null;
            picAssetCount: number;
            imageCount: number;
            valuedAssetCount: number;
          }[];
        }),
      col
        .aggregate<{ _id: ObjectId; valuationAccountImageCount: number }>([
          { $match: { _id: { $in: projectIds } } },
          {
            $project: {
              _id: 1,
              valuationAccountImageCount: mongoSafeArraySize(
                "$valuationAccountingWorkspace.images",
              ),
            },
          },
        ])
        .toArray()
        .catch((err) => {
          this.logger.warn(
            `listProjects: valuation image aggregate failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          return [] as { _id: ObjectId; valuationAccountImageCount: number }[];
        }),
      col
        .aggregate<{
          _id: ObjectId;
          clientDocumentImageCount: number;
          sceCertificateImageCount: number;
        }>([
          { $match: { _id: { $in: projectIds } } },
          {
            $project: {
              _id: 1,
              clientDocumentImageCount: mongoSafeArraySize(
                "$clientDocumentsWorkspace.images",
              ),
              sceCertificateImageCount: mongoSafeArraySize(
                "$sceCertificateWorkspace.images",
              ),
            },
          },
        ])
        .toArray()
        .catch((err) => {
          this.logger.warn(
            `listProjects: client document image aggregate failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          return [] as {
            _id: ObjectId;
            clientDocumentImageCount: number;
            sceCertificateImageCount: number;
          }[];
        }),
    ]);

    const countMap = new Map(
      counts
        .filter((c) => c._id != null)
        .map((c) => [c._id!.toString(), toSafeNonNegativeInt(c.count)] as [string, number]),
    );
    const itemMap = new Map(
      itemCounts
        .filter((c) => c._id != null)
        .map((c) => [c._id!.toString(), toSafeNonNegativeInt(c.count)] as [string, number]),
    );
    const sheetMap = new Map(
      sheetAgg
        .filter((c) => c._id != null)
        .map((c) => [c._id!.toString(), toSafeNonNegativeInt(c.count)] as [string, number]),
    );
    const picAssetMap = new Map(
      picAssetAgg
        .filter((c) => c._id != null)
        .map(
          (c) =>
            [
              c._id!.toString(),
              {
                picAssetCount: toSafeNonNegativeInt(c.picAssetCount),
                imageCount: toSafeNonNegativeInt(c.imageCount),
                valuedAssetCount: toSafeNonNegativeInt(c.valuedAssetCount),
              },
            ] as [string, { picAssetCount: number; imageCount: number; valuedAssetCount: number }],
        ),
    );
    const valuationImageMap = new Map(
      valuationImageAgg
        .filter((row) => row._id != null)
        .map(
          (row) =>
            [row._id.toString(), toSafeNonNegativeInt(row.valuationAccountImageCount)] as [
              string,
              number,
            ],
        ),
    );
    const clientDocumentImageMap = new Map(
      clientDocumentImageAgg
        .filter((row) => row._id != null)
        .map(
          (row) =>
            [row._id.toString(), toSafeNonNegativeInt(row.clientDocumentImageCount)] as [
              string,
              number,
            ],
        ),
    );
    const sceCertificateImageMap = new Map(
      clientDocumentImageAgg
        .filter((row) => row._id != null)
        .map(
          (row) =>
            [row._id.toString(), toSafeNonNegativeInt(row.sceCertificateImageCount)] as [
              string,
              number,
            ],
        ),
    );

    const creatorIds = Array.from(
      new Set(
        projects
          .map((project) => tryCoerceToObjectId(project.userId))
          .filter((value): value is ObjectId => value != null),
      ),
    );

    const creatorNameMap = new Map<string, string>();
    if (creatorIds.length > 0) {
      try {
        const creatorRows = await getAuthCollections(db).users
          .find({ _id: { $in: creatorIds } })
          .project({ _id: 1, username: 1 })
          .toArray();
        for (const user of creatorRows) {
          if (user?._id == null) continue;
          creatorNameMap.set(user._id.toString(), String(user.username ?? ""));
        }
      } catch (err) {
        this.logger.warn(
          `listProjects: user lookup failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const rows = projects
      .map((p) => {
        const idStr = mvProjectIdString(p);
        if (!idStr) {
          this.logger.warn("listProjects: skipped project with missing/invalid _id");
          return null;
        }
        const reportDataSummary = pickReportDataProgressSummary(p.reportData);
        const assetImageCount = toSafeNonNegativeInt(picAssetMap.get(idStr)?.imageCount);
        const picAssetCount = toSafeNonNegativeInt(picAssetMap.get(idStr)?.picAssetCount);
        const valuationAccountImageCount = toSafeNonNegativeInt(valuationImageMap.get(idStr));
        const clientDocumentImageCount = toSafeNonNegativeInt(clientDocumentImageMap.get(idStr));
        const sceCertificateImageCount = toSafeNonNegativeInt(sceCertificateImageMap.get(idStr));
        const valuedAssetCount = toSafeNonNegativeInt(picAssetMap.get(idStr)?.valuedAssetCount);

        return {
          _id: idStr,
          name: String(p.name ?? ""),
          companyId: (() => {
            const c = p.companyId;
            if (c === undefined || c === null || c === "") return null;
            if (c instanceof ObjectId) return c.toString();
            return String(c).trim() || null;
          })(),
          displayNumber:
            typeof p.displayNumber === "number" && Number.isFinite(p.displayNumber)
              ? p.displayNumber
              : null,
          referenceNumber: trimReferenceNumber(p.referenceNumber),
          createdAt: mvProjectDateToIso(p.createdAt),
          updatedAt: mvProjectDateToIso(p.updatedAt),
          subProjectCount:
            toSafeNonNegativeInt(countMap.get(idStr)) + toSafeNonNegativeInt(itemMap.get(idStr)),
          sheetCount: toSafeNonNegativeInt(sheetMap.get(idStr)),
          assetImageCount,
          picAssetCount,
          valuationAccountImageCount,
          clientDocumentImageCount,
          sceCertificateImageCount,
          valuedAssetCount,
          progressPct: computeMvProjectProgressPct({
            reportData: reportDataSummary,
            assetImageCount,
            picAssetCount,
            valuedAssetCount,
            valuationAccountImageCount,
            clientDocumentImageCount,
            sceCertificateImageCount,
          }),
          workflowStatus: projectWorkflowStatus(p),
          stage: projectStage(p),
          reportType: projectReportType(p),
          /** ملخص خفيف: نوع المشروع (نموذج بيانات التقرير) وحقول اكتمال الخطوات لصفحة المشاريع. */
          ...(reportDataSummary ? { reportData: reportDataSummary } : {}),
          /** حالة «قيمة» من الحقول المخزنة فقط (بلا تحميل الأصول). */
          taqeem: taqeemListSummary(p.taqeem),
          createdByUserId: (() => {
            const id = tryCoerceToObjectId(p.userId);
            return id?.toString() ?? (typeof p.userId === "string" ? p.userId : null);
          })(),
          createdByName: (() => {
            const id = tryCoerceToObjectId(p.userId);
            return id ? creatorNameMap.get(id.toString()) ?? null : null;
          })(),
        };
      })
      .filter(
        (row): row is NonNullable<typeof row> => row != null,
      );
    return MachineValuationService.fillMissingProjectDisplayNumbers(rows);
  }

  /** طلبات إنشاء جارية بمفتاح عدم التكرار: إعادة المحاولة أثناء الأولى تنتظرها بدل إنشاء مشروع ثانٍ. */
  private readonly createProjectInFlight = new Map<string, ReturnType<MachineValuationService["createProjectOnce"]>>();

  async createProject(
    name: string,
    ctx: MvAccessContext,
    companyIdForSuperAdmin?: string | null,
    reportTypeRaw?: string | null,
    locationsRaw?: unknown,
    contactsRaw?: unknown,
    reportDataRaw?: unknown,
    idempotencyKeyRaw?: string | null,
  ) {
    const key = String(idempotencyKeyRaw ?? "").trim();
    const idempotencyKey = /^[A-Za-z0-9_-]{16,100}$/.test(key) ? key : null;
    const args = [name, ctx, companyIdForSuperAdmin, reportTypeRaw, locationsRaw, contactsRaw, reportDataRaw] as const;
    if (!idempotencyKey || !ctx.userId) return this.createProjectOnce(...args, null);
    const flight = `${ctx.userId}:${idempotencyKey}`;
    const pending = this.createProjectInFlight.get(flight);
    if (pending) return pending;
    const run = this.createProjectOnce(...args, idempotencyKey).finally(() => this.createProjectInFlight.delete(flight));
    this.createProjectInFlight.set(flight, run);
    return run;
  }

  async createProjectOnce(
    name: string,
    ctx: MvAccessContext,
    companyIdForSuperAdmin: string | null | undefined,
    reportTypeRaw: string | null | undefined,
    locationsRaw: unknown,
    contactsRaw: unknown,
    reportDataRaw: unknown,
    idempotencyKey: string | null,
  ) {
    const n = name?.trim();
    if (!n) throw new BadRequestException("Project name is required");

    let resolvedCompanyId: ObjectId;
    if (ctx.isSuperAdmin) {
      const raw = companyIdForSuperAdmin?.trim();
      if (!raw) {
        throw new BadRequestException("companyId is required");
      }
      const coId = tryParseObjectId(raw);
      if (!coId) {
        throw new BadRequestException("Invalid companyId");
      }
      const dbCheck = await getMongoDb();
      const co = await getAuthCollections(dbCheck).companies.findOne({ _id: coId });
      if (!co) {
        throw new BadRequestException("Invalid companyId");
      }
      resolvedCompanyId = coId;
    } else {
      if (!ctx.userId) throw new UnauthorizedException("Login required");
      if (!ctx.companyId) {
        throw new ForbiddenException("Company membership required");
      }
      const cid = tryParseObjectId(ctx.companyId);
      if (!cid) {
        throw new ForbiddenException("Company membership required");
      }
      resolvedCompanyId = cid;
    }

    const uid = ctx.userId ? tryParseObjectId(ctx.userId) : null;

    const db = await getMongoDb();
    if (idempotencyKey && uid) {
      // نفس الطلب أُعيد (انتهت المهلة والخادم كان أنشأه): يُرجع المشروع نفسه قبل حجز رقم جديد
      const existing = await db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION).findOne({
        companyId: resolvedCompanyId,
        userId: uid,
        createIdempotencyKey: idempotencyKey,
        deletedAt: null,
      });
      if (existing) {
        return {
          _id: existing._id.toString(),
          name: existing.name,
          companyId: resolvedCompanyId.toString(),
          ...toProjectSerialApiFields({
            displayNumber: typeof existing.displayNumber === "number" ? existing.displayNumber : null,
            referenceNumber: existing.referenceNumber ?? null,
          }),
          createdAt: existing.createdAt.toISOString(),
          updatedAt: existing.updatedAt.toISOString(),
          workflowStatus: projectWorkflowStatus(existing),
          stage: projectStage(existing),
          reportType: normalizeReportType(existing.reportType),
          reportData: (existing.reportData ?? {}) as MvProjectReportData,
          locations: existing.locations ?? [],
          contacts: existing.contacts ?? [],
          sheetCount: 0,
          subProjectCount: DEFAULT_PROJECT_SUBFOLDERS.length,
          createdByUserId: uid.toString(),
          createdByName: null,
          inspectionAssignments: [],
          inspectorFiles: [],
        };
      }
    }
    const now = new Date();
    const reportType = normalizeReportType(reportTypeRaw);
    let locations = sanitizeProjectLocations(locationsRaw);
    const contacts = mergeProjectContactsWithLocationPhones(contactsRaw, locations);
    locations = mergeProjectLocationsWithContacts(locations, contacts);

    /**
     * Atomically reserve the next per-company project sequence number so that
     * `displayNumber` is monotonic, stable, and unaffected by deletions.
     * Older companies that lack the counter will be backfilled to (existingProjects + 1).
     */
    const companiesCollection = getAuthCollections(db).companies;
    let displayNumber: number | undefined;
    let serialNumberingRaw: unknown;
    try {
      const seqDoc = await companiesCollection.findOneAndUpdate(
        { _id: resolvedCompanyId },
        { $inc: { projectSequenceCounter: 1 }, $set: { updatedAt: now } },
        { returnDocument: "after", projection: { projectSequenceCounter: 1, serialNumbering: 1 } },
      );
      serialNumberingRaw = seqDoc && typeof seqDoc === "object" ? seqDoc.serialNumbering : undefined;
      if (seqDoc) {
        const counter =
          typeof seqDoc.projectSequenceCounter === "number" && Number.isFinite(seqDoc.projectSequenceCounter)
            ? seqDoc.projectSequenceCounter
            : null;
        if (typeof counter === "number") {
          if (counter === 1) {
            // First sequence — but legacy projects may already exist without
            // a counter; rebase to existing count + 1 to avoid collisions.
            const existing = await db
              .collection<MvProjectDoc>(MV_PROJECTS_COLLECTION)
              .countDocuments({ companyId: resolvedCompanyId });
            if (existing > 0) {
              displayNumber = existing + 1;
              await companiesCollection.updateOne(
                { _id: resolvedCompanyId },
                { $set: { projectSequenceCounter: displayNumber } },
              );
            } else {
              displayNumber = 1;
            }
          } else {
            displayNumber = counter;
          }
        }
      }
    } catch (err) {
      this.logger.warn(
        `createProject: project sequence reservation failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    let referenceNumber: string | null = null;
    if (typeof displayNumber === "number") {
      try {
        const settings = resolveSerialNumberingSettings(serialNumberingRaw);
        referenceNumber = formatReferenceNumber(settings.referenceNumber, displayNumber, now);
      } catch (err) {
        this.logger.warn(
          `createProject: reference number format failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // نموذج بيانات التقرير المختار عند الإنشاء يُحفظ في الطلب نفسه (بدل PATCH ثانٍ يؤخر فتح المشروع).
    // الرقم المرجعي يبقى ما حجزه الخادم.
    let initialReportData: MvProjectReportData = referenceNumber
      ? { reportReference: referenceNumber }
      : {};
    if (reportDataRaw && typeof reportDataRaw === "object" && !Array.isArray(reportDataRaw)) {
      try {
        initialReportData = sanitizeReportData({
          ...(reportDataRaw as Record<string, unknown>),
          reportReference: referenceNumber ?? "",
        });
      } catch (err) {
        this.logger.warn(
          `createProject: initial report data ignored: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const doc: Omit<MvProjectDoc, "_id"> = {
      name: n,
      companyId: resolvedCompanyId,
      createdAt: now,
      updatedAt: now,
      workflowStatus: "new",
      stage: "new",
      reportType,
      reportData: initialReportData,
      locations,
      contacts,
      inspectionAssignments: [],
      inspectorFiles: [],
      ...(typeof displayNumber === "number" ? { displayNumber } : {}),
      ...(referenceNumber ? { referenceNumber } : {}),
      ...(uid ? { userId: uid } : {}),
      ...(idempotencyKey ? { createIdempotencyKey: idempotencyKey } : {}),
    };
    const { insertedId } = await db.collection(MV_PROJECTS_COLLECTION).insertOne(doc);
    // مشروع جديد تمامًا: لا مجلدات سابقة، فتُدرج المجلدات الافتراضية ومجلد صور المعاينة مباشرة وبالتوازي
    // (بدل بحث ثم إدراج لكل منهما على التوالي).
    const subfolderNames = Array.from(
      new Set(
        DEFAULT_PROJECT_SUBFOLDERS.filter((name) => name !== DEFAULT_PHOTOS_SUBFOLDER_NAME)
          .map((name) => normalizeSubProjectName(name))
          .filter(Boolean),
      ),
    );
    await Promise.all([
      subfolderNames.length
        ? db.collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION).insertMany(
            subfolderNames.map((name) => ({
              projectId: insertedId,
              parent: null,
              name,
              createdAt: now,
              updatedAt: now,
            })),
          )
        : null,
      db.collection<MvItemDoc>(MV_ITEMS_COLLECTION).insertOne({
        projectId: insertedId,
        parent: null,
        name: DEFAULT_PHOTOS_SUBFOLDER_NAME,
        createdAt: now,
        updatedAt: now,
      } as never),
    ]);
    return {
      _id: insertedId.toString(),
      name: n,
      companyId: resolvedCompanyId.toString(),
      ...toProjectSerialApiFields({ displayNumber: displayNumber ?? null, referenceNumber }),
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      workflowStatus: "new" as const,
      stage: "new" as const,
      reportType,
      reportData: initialReportData,
      locations,
      contacts,
      sheetCount: 0,
      subProjectCount: DEFAULT_PROJECT_SUBFOLDERS.length,
      createdByUserId: uid?.toString() ?? null,
      createdByName: null,
      inspectionAssignments: [],
      inspectorFiles: [],
    };
  }

  /**
   * Duplicate a project: new project + reportData only
   * (no images, valuation accounting, or client files workspaces).
   */
  async duplicateProject(
    id: string,
    ctx: MvAccessContext,
    localeRaw?: string | null,
    /** ‎Idempotency-Key‎ مثل الإنشاء: إعادة الطلب نفسه ترجع النسخة نفسها بدل نسخة ثانية. */
    idempotencyKeyRaw?: string | null,
  ) {
    const db = await getMongoDb();
    const _id = toId(id);
    const source = await this.loadProjectForAccess(db, _id, ctx);
    const locale: "ar" | "en" = localeRaw === "en" ? "en" : "ar";

    const companyOid =
      source.companyId instanceof ObjectId
        ? source.companyId
        : tryParseObjectId(
            source.companyId != null ? String(source.companyId) : "",
          );
    const nameFilter = companyOid ? { companyId: companyOid } : {};
    const nameDocs = await db
      .collection<MvProjectDoc>(MV_PROJECTS_COLLECTION)
      .find(nameFilter)
      .project({ name: 1 })
      .toArray();
    const existingNames = nameDocs.map((doc) => String(doc.name ?? ""));
    const newName = buildWindowsStyleCopyName(String(source.name ?? ""), existingNames, locale);
    const companyIdStr = companyOid?.toString() ?? null;

    const created = await this.createProject(
      newName,
      ctx,
      ctx.isSuperAdmin ? companyIdStr : undefined,
      projectReportType(source),
      [],
      [],
      undefined,
      idempotencyKeyRaw,
    );

    const reportData = sanitizeReportData(source.reportData);
    // النسخة لا تأخذ القيمة النهائية وتفقيطها (مثل نسخ بيانات التقرير والطريق البديل
    // ‎reportDataForClone‎ في الواجهة). باقي البيانات والتواريخ تُنسخ كما هي.
    delete reportData.finalValue;
    delete reportData.finalValueWords;
    const createdReference =
      created.referenceNumber?.trim() || created.reportData?.reportReference?.trim() || "";
    if (createdReference) {
      reportData.reportReference = createdReference;
    } else {
      // فشل حجز رقم النسخة: لا يبقى رقم المصدر؛ ‎ensureDisplayNumberForProject‎ يعطيها رقمها عند فتحها
      // (مثل الطريق البديل في الواجهة).
      delete reportData.reportReference;
    }
    const updated = await this.updateProject(created._id, ctx, { reportData });
    return {
      ok: true as const,
      project: updated.project,
    };
  }

  /**
   * عدد مشاريع الشركة الأخرى (غير المحذوفة) التي رقم تقريرها أو رقمها المرجعي يساوي ‎ref‎.
   * تحذير فقط بلا فهرس فريد؛ يرجع العدد وحده دون أسماء المشاريع (قد لا يملك السائل حق رؤيتها).
   */
  async reportReferenceUsage(projectId: string, ref: string, ctx: MvAccessContext) {
    const value = trimReferenceNumber(ref);
    if (!value || value.length > 200) return { count: 0 };
    const db = await getMongoDb();
    const projects = db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION);
    const _id = toId(projectId);
    const project = await projects.findOne(
      { _id, deletedAt: null },
      { projection: { companyId: 1, userId: 1 } },
    );
    if (!project) throw new NotFoundException("Project not found");
    this.assertProjectInScope(project, ctx);
    const raw = project.companyId;
    if (raw == null || String(raw).trim() === "") return { count: 0 };
    const companyOid = raw instanceof ObjectId ? raw : tryParseObjectId(String(raw).trim());
    const companyValues: unknown[] = companyOid ? [companyOid, companyOid.toHexString()] : [String(raw).trim()];
    const count = await projects.countDocuments(
      {
        _id: { $ne: _id },
        deletedAt: null,
        companyId: { $in: companyValues },
        $or: [{ "reportData.reportReference": value }, { referenceNumber: value }],
      } as Filter<MvProjectDoc>,
      { limit: 50 },
    );
    return { count };
  }

  /**
   * Copy reportData from source project into target project only.
   * Returns `{ empty: true }` when the source has no meaningful report data.
   * Response is intentionally lean (no heavy workspaces) so the UI does not time out.
   */
  async cloneReportDataFromProject(
    targetId: string,
    sourceId: string,
    ctx: MvAccessContext,
  ) {
    const targetTrim = String(targetId ?? "").trim();
    const sourceTrim = String(sourceId ?? "").trim();
    if (!targetTrim || !sourceTrim) {
      throw new BadRequestException("sourceProjectId and target project id are required");
    }
    if (targetTrim === sourceTrim) {
      throw new BadRequestException("Cannot clone report data from the same project");
    }

    const db = await getMongoDb();
    const sourceOid = toId(sourceTrim);
    const targetOid = toId(targetTrim);
    const projects = db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION);

    // مشروع محذوف (في سلة المحذوفات) لا يُنسخ منه ولا إليه: ‎404‎
    const source = await projects.findOne(
      { _id: sourceOid, deletedAt: null },
      { projection: { reportData: 1, companyId: 1, userId: 1 } },
    );
    if (!source) throw new NotFoundException("Project not found");
    this.assertProjectInScope(source, ctx);

    const target = await projects.findOne(
      { _id: targetOid, deletedAt: null },
      {
        projection: {
          name: 1,
          companyId: 1,
          userId: 1,
          displayNumber: 1,
          referenceNumber: 1,
          createdAt: 1,
          updatedAt: 1,
          workflowStatus: 1,
          stage: 1,
          reportType: 1,
          reportData: 1,
          locations: 1,
          contacts: 1,
          inspectionAssignments: 1,
        },
      },
    );
    if (!target) throw new NotFoundException("Project not found");
    this.assertProjectInScope(target, ctx);

    const reportData = sanitizeReportData(source.reportData);
    // لا يُنسخ من المصدر رقم التقرير ولا القيمة النهائية وتفقيطها: تبقى قيم المشروع الحالي (أو تُترك فارغة).
    // حقول «قيمة» محفوظة في ‎project.taqeem‎ خارج ‎reportData‎ فلا يمسّها الاستنساخ.
    delete reportData.reportReference;
    delete reportData.finalValue;
    delete reportData.finalValueWords;
    // الفحص على ما يأتي من المصدر فقط، قبل إعادة قيم المشروع الحالي
    if (!hasMeaningfulSanitizedReportData(reportData)) {
      return { ok: false as const, empty: true as const, project: null };
    }
    // رقم التقرير الذي عدّله المستخدم أولًا، ثم رقم العدّاد (نفس ترتيب ‎updateProject‎)
    const keepReference =
      trimReferenceNumber(target.reportData?.reportReference) ||
      trimReferenceNumber(target.referenceNumber);
    if (keepReference) {
      reportData.reportReference = keepReference;
    }
    const targetFinal = target.reportData?.finalValue;
    if (typeof targetFinal === "number" && Number.isFinite(targetFinal)) {
      reportData.finalValue = targetFinal;
      const words = target.reportData?.finalValueWords;
      if (typeof words === "string" && words.trim()) reportData.finalValueWords = words;
    }

    const now = new Date();
    const updated = await projects.findOneAndUpdate(
      { _id: targetOid, deletedAt: null },
      { $set: { reportData, updatedAt: now } },
      {
        returnDocument: "after",
        projection: {
          name: 1,
          companyId: 1,
          userId: 1,
          displayNumber: 1,
          referenceNumber: 1,
          createdAt: 1,
          updatedAt: 1,
          workflowStatus: 1,
          stage: 1,
          reportType: 1,
          reportData: 1,
          locations: 1,
          contacts: 1,
          inspectionAssignments: 1,
        },
      },
    );
    if (!updated) throw new NotFoundException("Project not found");

    const updatedDisplayNumber = await this.ensureDisplayNumberForProject(db, updated);
    return {
      ok: true as const,
      empty: false as const,
      project: {
        _id: updated._id.toString(),
        name: updated.name,
        companyId:
          updated.companyId instanceof ObjectId
            ? updated.companyId.toString()
            : updated.companyId != null && String(updated.companyId).trim() !== ""
              ? String(updated.companyId).trim()
              : null,
        ...toProjectSerialApiFields({
          displayNumber: updatedDisplayNumber,
          referenceNumber: updated.referenceNumber,
        }),
        createdAt: mvProjectDateToIso(updated.createdAt),
        updatedAt: mvProjectDateToIso(updated.updatedAt),
        workflowStatus: projectWorkflowStatus(updated),
        stage: projectStage(updated),
        reportType: projectReportType(updated),
        reportData: reportDataWithSerialReference(updated.reportData, updated.referenceNumber),
        locations: sanitizeProjectLocations(updated.locations, false),
        contacts: sanitizeProjectContacts(updated.contacts, false),
        inspectionAssignments: sanitizeInspectionAssignments(
          updated.inspectionAssignments,
          sanitizeProjectLocations(updated.locations, false),
        ).map(serializeInspectionAssignment),
        createdByUserId:
          tryCoerceToObjectId(updated.userId)?.toString() ??
          (typeof updated.userId === "string" ? updated.userId : null),
        createdByName: null,
        inspectorFiles: [],
        valuationAccountingWorkspace: null,
        valuationReadyExcelWorkspace: null,
        clientDocumentsWorkspace: null,
        sceCertificateWorkspace: null,
      },
    };
  }

  /**
   * يرفض (403) تغيير أي حقل لا يملك المستخدم صلاحيته (‎MV_PROJECT_FIELD_GRANTS‎). يُقارن الحقل بقيمته المحفوظة
   * بعد نفس التنظيف، فالحقل المُعاد إرساله كما هو لا يُعد تعديلًا.
   */
  /**
   * مفاتيح ‎Spaces‎ الجديدة في قائمة وسائط أصل يجب أن تكون تحت مجلد صور هذا المشروع. المفتاح الموجود أصلًا
   * في هذا الأصل أو في أصل آخر من المشروع (صور قديمة، نقل بين الأصول) يبقى مقبولًا كما هو.
   */
  private async assertProjectMediaKeys(db: Db, projectId: ObjectId, current: unknown, next: unknown) {
    const known = new Set(mediaPublicIds(current));
    const foreign = [...new Set(mediaPublicIds(next))].filter(
      (key) => !known.has(key) && !this.inspectorSpaces.isAssetImageKeyOfProject(key, projectId.toString()),
    );
    if (!foreign.length) return;
    const stored = new Set<string>();
    const cursor = db.collection<AssetDoc>(ASSETS_COLLECTION)
      .find({ projectId }, { projection: { images: 1, voiceNotes: 1 } });
    for await (const asset of cursor) {
      for (const key of mediaPublicIds(asset.images)) stored.add(key);
      for (const key of mediaPublicIds((asset as { voiceNotes?: unknown }).voiceNotes)) stored.add(key);
    }
    if (foreign.some((key) => !stored.has(key))) {
      throw new BadRequestException("مفتاح وسائط غير تابع لهذا المشروع.");
    }
  }

  /** هل الرابط رابط عام لملف من ملفات هذا المشروع في تخزيننا؟ (دمج Word لا يجلب غيره) */
  isProjectStorageUrl(url: string, projectId: string): boolean {
    const key = this.inspectorSpaces.keyForPublicUrl(url);
    return key != null && this.inspectorSpaces.isProjectKey(key, projectId);
  }

  private assertProjectFieldGrants(
    current: MvProjectDoc,
    $set: Record<string, unknown>,
    grants: readonly string[],
  ) {
    const storedReportData = (): MvProjectReportData => {
      const stored = sanitizeReportData(
        current.reportData && typeof current.reportData === "object" ? current.reportData : {},
      );
      if (!trimReferenceNumber(stored.reportReference)) {
        const keep =
          trimReferenceNumber(current.reportData?.reportReference) || trimReferenceNumber(current.referenceNumber);
        if (keep) stored.reportReference = keep;
      }
      return stored;
    };
    const before = (field: string): unknown => {
      switch (field) {
        case "workflowStatus": return projectWorkflowStatus(current);
        case "stage": return projectStage(current);
        case "name": return sanitizeOptionalText(current.name, 220);
        case "reportType": return projectReportType(current);
        case "reportData": return storedReportData();
        default: return (current as unknown as Record<string, unknown>)[field] ?? null;
      }
    };
    const denied = Object.keys($set).filter((field) => {
      const allowed = MV_PROJECT_FIELD_GRANTS[field];
      if (!allowed || allowed.some((grant) => grants.includes(grant))) return false;
      return stableJson($set[field] ?? null) !== stableJson(before(field));
    });
    if (denied.length) {
      // حفظ شاشة كاملة (فيها حقل مسموح له به) أعاد إرسال حقل غير مسموح بقيمة قديمة:
      // غالبًا غيّره زميل بعد فتح الصفحة، وليس تعديلًا مقصودًا.
      const savesAllowedField = Object.keys($set).some((field) =>
        MV_PROJECT_FIELD_GRANTS[field]?.some((grant) => grants.includes(grant)),
      );
      if (savesAllowedField) {
        throw new ForbiddenException("البيانات اتغيرت من مستخدم آخر، حدّث الصفحة");
      }
      throw new ForbiddenException(`ليس لديك صلاحية لتعديل: ${denied.join("، ")}`);
    }
  }

  async updateProject(
    id: string,
    ctx: MvAccessContext,
    body?: {
      workflowStatus?: string;
      stage?: string;
      name?: string;
      reportType?: string;
      reportData?: unknown;
      locations?: unknown;
      contacts?: unknown;
      inspectionAssignments?: unknown;
      valuationAccountingWorkspace?: unknown | null;
      assetValuationSettings?: unknown | null;
      attachmentKnownIds?: Partial<Record<string, { sources: string[]; images: string[] }>>;
      valuationReadyExcelWorkspace?: unknown | null;
      clientDocumentsWorkspace?: unknown | null;
      sceCertificateWorkspace?: unknown | null;
    } | null,
    /** صلاحيات المستخدم في المنتج (‎null‎ = كل الصلاحيات). بلا هذا المعامل: استدعاء داخلي لا يُفحص. */
    fieldAccess?: { grants: readonly string[] | null },
  ) {
    const db = await getMongoDb();
    const _id = toId(id);
    const currentProject = await this.loadProjectForAccess(db, _id, ctx);
    const now = new Date();
    const b = body ?? {};

    const $set: Record<string, unknown> = { updatedAt: now };

    if (b.workflowStatus !== undefined && b.workflowStatus !== null) {
      $set.workflowStatus = normalizeWorkflowStatus(b.workflowStatus);
    }

    if (b.stage !== undefined && b.stage !== null) {
      if (!isMvProjectStage(b.stage)) throw new BadRequestException("Invalid project stage");
      $set.stage = b.stage;
    }

    if (b.name !== undefined) {
      const nextName = sanitizeOptionalText(b.name, 220);
      if (!nextName) throw new BadRequestException("Project name is required");
      $set.name = nextName;
    }

    if (b.reportType !== undefined && b.reportType !== null) {
      $set.reportType = normalizeReportType(b.reportType);
    }

    if (b.reportData !== undefined) {
      // Several screens save one setting at a time from a lighter copy of the
      // project (list cards, image hubs …). A key the request does not carry
      // was not edited, so it keeps its stored value instead of being wiped —
      // custom fields, the report-data model and its copy are never lost
      // because a partial payload arrived. Clearing a value is still explicit
      // ("" / [] / null in the payload).
      const incoming =
        b.reportData && typeof b.reportData === "object" && !Array.isArray(b.reportData)
          ? (b.reportData as Record<string, unknown>)
          : {};
      const stored =
        currentProject.reportData && typeof currentProject.reportData === "object"
          ? (currentProject.reportData as unknown as Record<string, unknown>)
          : {};
      const sanitized = sanitizeReportData({ ...stored, ...incoming });
      if (!trimReferenceNumber(sanitized.reportReference)) {
        const keep =
          trimReferenceNumber(currentProject.reportData?.reportReference) ||
          trimReferenceNumber(currentProject.referenceNumber);
        if (keep) sanitized.reportReference = keep;
      }
      $set.reportData = sanitized;
    }

    let nextLocationsForContactMerge: MvProjectLocation[] | null = null;
    if (b.locations !== undefined) {
      nextLocationsForContactMerge = sanitizeProjectLocations(b.locations);
    }

    let nextContactsForLocationMerge: MvProjectContact[] | null = null;
    if (b.contacts !== undefined) {
      nextContactsForLocationMerge = mergeProjectContactsWithLocationPhones(
        b.contacts,
        nextLocationsForContactMerge ?? [],
      );
    } else if (
      nextLocationsForContactMerge?.some((location) => location.primaryPhone || location.secondaryPhone)
    ) {
      nextContactsForLocationMerge = mergeProjectContactsWithLocationPhones([], nextLocationsForContactMerge);
    }

    if (nextLocationsForContactMerge) {
      $set.locations = nextContactsForLocationMerge
        ? mergeProjectLocationsWithContacts(nextLocationsForContactMerge, nextContactsForLocationMerge)
        : nextLocationsForContactMerge;
    }

    if (nextContactsForLocationMerge) {
      $set.contacts = nextContactsForLocationMerge;
    }

    if (b.inspectionAssignments !== undefined) {
      const assignmentLocations =
        nextLocationsForContactMerge ??
        sanitizeProjectLocations(currentProject.locations, false);
      $set.inspectionAssignments = sanitizeInspectionAssignments(
        b.inspectionAssignments,
        assignmentLocations,
        ctx.userId,
      );
    }

    if (b.valuationAccountingWorkspace !== undefined) {
      if (b.valuationAccountingWorkspace === null) {
        $set.valuationAccountingWorkspace = null;
      } else {
        $set.valuationAccountingWorkspace = sanitizeValuationAccountingWorkspaceForPersist(
          b.valuationAccountingWorkspace,
        );
      }
    }

    if (b.assetValuationSettings !== undefined) {
      $set.assetValuationSettings = sanitizeOpaqueJsonObjectForPersist(
        b.assetValuationSettings,
        "assetValuationSettings",
        MV_ASSET_VALUATION_SETTINGS_MAX_JSON_CHARS,
      );
    }

    if (b.valuationReadyExcelWorkspace !== undefined) {
      if (b.valuationReadyExcelWorkspace === null) {
        $set.valuationReadyExcelWorkspace = null;
      } else {
        $set.valuationReadyExcelWorkspace = sanitizeValuationReadyExcelWorkspaceForPersist(
          b.valuationReadyExcelWorkspace,
        );
      }
    }

    if (b.clientDocumentsWorkspace !== undefined) {
      if (b.clientDocumentsWorkspace === null) {
        $set.clientDocumentsWorkspace = null;
      } else {
        $set.clientDocumentsWorkspace = sanitizeClientDocumentsWorkspaceForPersist(
          b.clientDocumentsWorkspace,
        );
      }
    }

    if (b.sceCertificateWorkspace !== undefined) {
      if (b.sceCertificateWorkspace === null) {
        $set.sceCertificateWorkspace = null;
      } else {
        $set.sceCertificateWorkspace = sanitizeSceCertificateWorkspaceForPersist(
          b.sceCertificateWorkspace,
        );
      }
    }

    if (Object.keys($set).length === 1) {
      throw new BadRequestException("No project fields to update");
    }

    if (fieldAccess && fieldAccess.grants !== null) {
      this.assertProjectFieldGrants(currentProject, $set, fieldAccess.grants);
    }

    const pipelineSet: Record<string, unknown> = Object.fromEntries(Object.entries($set).map(([key, value]) => [key, { $literal: value }]));
    for (const field of ATTACHMENT_FIELDS) {
      if (!$set[field]) continue;
      const known = b.attachmentKnownIds?.[field];
      if (!known) continue;
      if (!Array.isArray(known.sources) || !Array.isArray(known.images) ||
          [...known.sources, ...known.images].some(id => typeof id !== "string")) throw new BadRequestException("Invalid attachment snapshot");
      pipelineSet[field] = attachmentWorkspaceUpdate(field, $set[field] as Record<string, unknown>, known);
    }
    const updated = await db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION).findOneAndUpdate(
      { _id },
      [{ $set: pipelineSet }],
      { returnDocument: "after" },
    );
    if (!updated) throw new NotFoundException("Project not found");
    // ما اختفى بهذا الحفظ (حقل، قسم، موقع، مرفق…) ينتقل إلى سلة المحذوفات.
    try {
      if ((b as { reportDataReset?: unknown }).reportDataReset === true && $set.reportData && currentProject.reportData) {
        await createMvTrashEntry(db, ctx, {
          kind: "reportDataReset",
          label: currentProject.name,
          ...this.projectTrashScope(currentProject),
          payload: [{ role: "reportData", doc: currentProject.reportData }],
        });
      } else {
        await this.trashRemovedProjectItems(db, ctx, currentProject, updated, Object.keys($set));
        if ($set.reportData) {
          const labels = (b as { trashLabels?: unknown }).trashLabels;
          await this.trashReportDataSoftRemovals(db, ctx, currentProject, updated,
            labels && typeof labels === "object" ? labels as Record<string, unknown> : {});
        }
      }
    } catch (error) {
      this.logger.error(`trash project items ${_id}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const updatedDisplayNumber = await this.ensureDisplayNumberForProject(db, updated);
    return {
      ok: true as const,
      project: {
        _id: updated._id.toString(),
        name: updated.name,
        companyId:
          updated.companyId instanceof ObjectId
            ? updated.companyId.toString()
            : updated.companyId != null && String(updated.companyId).trim() !== ""
              ? String(updated.companyId).trim()
              : null,
        ...toProjectSerialApiFields({
          displayNumber: updatedDisplayNumber,
          referenceNumber: updated.referenceNumber,
        }),
        createdAt: mvProjectDateToIso(updated.createdAt),
        updatedAt: mvProjectDateToIso(updated.updatedAt),
        workflowStatus: projectWorkflowStatus(updated),
        stage: projectStage(updated),
        reportType: projectReportType(updated),
        reportData: reportDataWithSerialReference(updated.reportData, updated.referenceNumber),
        locations: sanitizeProjectLocations(updated.locations, false),
        contacts: sanitizeProjectContacts(updated.contacts, false),
        inspectionAssignments: sanitizeInspectionAssignments(
          updated.inspectionAssignments,
          sanitizeProjectLocations(updated.locations, false),
        ).map(serializeInspectionAssignment),
        createdByUserId:
          tryCoerceToObjectId(updated.userId)?.toString() ??
          (typeof updated.userId === "string" ? updated.userId : null),
        createdByName: null,
        inspectorFiles: normalizeInspectorFilesArray(updated.inspectorFiles).map(
          serializeInspectorFileForClient,
        ),
        valuationAccountingWorkspace: sanitizeValuationAccountingWorkspaceForClient(
          updated.valuationAccountingWorkspace,
        ),
        assetValuationSettings: sanitizeOpaqueJsonObjectForClient(updated.assetValuationSettings),
        valuationReadyExcelWorkspace: sanitizeValuationReadyExcelWorkspaceForClient(
          updated.valuationReadyExcelWorkspace,
        ),
        clientDocumentsWorkspace: sanitizeClientDocumentsWorkspaceForClient(
          updated.clientDocumentsWorkspace,
        ),
        sceCertificateWorkspace: sanitizeSceCertificateWorkspaceForClient(
          updated.sceCertificateWorkspace,
        ),
      },
      updatedAt: now.toISOString(),
    };
  }

  async getProject(
    id: string,
    ctx: MvAccessContext,
    opts?: { picAssetMode?: "full" | "summary" | "report" },
  ) {
    const db = await getMongoDb();
    const _id = toId(id);
    const project = await this.loadProjectForAccess(db, _id, ctx);
    const picAssetMode = opts?.picAssetMode === "summary"
      ? "summary"
      : opts?.picAssetMode === "report"
        ? "report"
        : "full";

    /** مسار خفيف لشاشة بيانات التقرير: بدون شجرة مجلدات وبدون مساحات صور ثقيلة. */
    if (picAssetMode === "report") {
      const creatorOid = tryCoerceToObjectId(project.userId);
      // عند تعذّر العدّ لا نعيد صفراً مضلِّلاً: تبقى القيمة غير معروفة وتعيد الواجهة المحاولة.
      const assetImages = await summarizeProjectAssetImages(db, _id).catch((error) => {
        this.logger.warn(
          `getProject: asset image summary failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        return null;
      });
      const reportMediaStamp = assetImages
        ? createHash("sha256")
            .update(assetImages.stamp)
            .update(JSON.stringify([
              project.valuationAccountingWorkspace ?? null,
              project.clientDocumentsWorkspace ?? null,
              project.sceCertificateWorkspace ?? null,
            ]))
            .digest("hex")
            .slice(0, 32)
        : undefined;
      const creator = creatorOid
        ? await getAuthCollections(db).users.findOne(
            { _id: creatorOid },
            { projection: { _id: 1, username: 1 } },
          )
        : null;
      const ensuredDisplayNumber = await this.ensureDisplayNumberForProject(db, project);
      const valuationAccountImageCount = Array.isArray(
        (project.valuationAccountingWorkspace as { images?: unknown[] } | null | undefined)?.images,
      )
        ? (project.valuationAccountingWorkspace as { images: unknown[] }).images.length
        : 0;
      const clientDocumentImageCount = Array.isArray(
        (project.clientDocumentsWorkspace as { images?: unknown[] } | null | undefined)?.images,
      )
        ? (project.clientDocumentsWorkspace as { images: unknown[] }).images.length
        : 0;
      const sceCertificateImageCount = Array.isArray(
        (project.sceCertificateWorkspace as { images?: unknown[] } | null | undefined)?.images,
      )
        ? (project.sceCertificateWorkspace as { images: unknown[] }).images.length
        : 0;
      return {
        project: {
          _id: project._id.toString(),
          name: project.name,
          companyId:
            project.companyId instanceof ObjectId
              ? project.companyId.toString()
              : project.companyId != null && String(project.companyId).trim() !== ""
                ? String(project.companyId).trim()
                : null,
          ...toProjectSerialApiFields({
            displayNumber: ensuredDisplayNumber,
            referenceNumber: project.referenceNumber,
          }),
          createdAt: mvProjectDateToIso(project.createdAt),
          updatedAt: mvProjectDateToIso(project.updatedAt),
          workflowStatus: projectWorkflowStatus(project),
          stage: projectStage(project),
          reportType: projectReportType(project),
          reportData: reportDataWithSerialReference(project.reportData, project.referenceNumber),
          locations: sanitizeProjectLocations(project.locations, false),
          contacts: sanitizeProjectContacts(project.contacts, false),
          inspectionAssignments: sanitizeInspectionAssignments(
            project.inspectionAssignments,
            sanitizeProjectLocations(project.locations, false),
          ).map(serializeInspectionAssignment),
          sheetCount: 0,
          subProjectCount: 0,
          assetImageCount: assetImages?.total,
          selectedAssetImageCount: assetImages?.selected,
          reportMediaStamp,
          valuationAccountImageCount,
          clientDocumentImageCount,
          sceCertificateImageCount,
          createdByUserId:
            creatorOid?.toString() ??
            (typeof project.userId === "string" ? project.userId : null),
          createdByName: creator?.username ?? null,
          inspectorFiles: [],
          // خفيفة نسبياً (fileId فقط) ومطلوبة لمعاينة/تصدير المرفقات 1 و3
          valuationAccountingWorkspace: sanitizeValuationAccountingWorkspaceForClient(
            project.valuationAccountingWorkspace,
          ),
          valuationReadyExcelWorkspace: null,
          clientDocumentsWorkspace: sanitizeClientDocumentsWorkspaceForClient(
            project.clientDocumentsWorkspace,
          ),
          sceCertificateWorkspace: sanitizeSceCertificateWorkspaceForClient(
            project.sceCertificateWorkspace,
          ),
        },
        subProjects: [],
      };
    }

    const creatorOid = tryCoerceToObjectId(project.userId);
    const creator = creatorOid
      ? await getAuthCollections(db).users.findOne(
          { _id: creatorOid },
          { projection: { _id: 1, username: 1 } },
        )
      : null;

    const subProjects = await db
      .collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION)
      .find({ projectId: _id })
      .sort({ createdAt: -1 })
      .toArray();

    const itemRows = await db
      .collection<MvItemDoc>(MV_ITEMS_COLLECTION)
      .find({ projectId: _id })
      .sort({ createdAt: -1 })
      .toArray();

    const sheetCount = await db
      .collection<MvSheetDoc>(MV_SHEETS_COLLECTION)
      .countDocuments({ projectId: _id });

    const allSubs: MvSubProjectMongoDoc[] = [
      ...subProjects.map((s) => s as MvSubProjectMongoDoc),
      ...(itemRows as unknown as MvSubProjectMongoDoc[]),
    ];

    const picRows: PicAssetWithMediaCounts[] =
      picAssetMode === "summary"
        ? ((await db
            .collection<AssetDoc>(ASSETS_COLLECTION)
            .aggregate<PicAssetWithMediaCounts>([
              { $match: { projectId: _id, ...MV_PHOTO_FOLDER_FILTER } },
              {
                $addFields: {
                  imageCount: mongoPicAssetImagesCount("$images"),
                  photoCount: { $size: mongoAssetPhotos() },
                  reportImageCount: mongoPicAssetReportImagesCount(),
                  voiceNoteCount: mongoSafeArraySize("$voiceNotes"),
                  mainImage: {
                    $cond: [
                      { $eq: [{ $type: "$images" }, "object"] },
                      "$images.main",
                      null,
                    ],
                  },
                },
              },
              { $set: { images: { $slice: [mongoAssetPhotos(), 1] } } },
              { $project: { voiceNotes: 0 } },
            ])
            .toArray()) as PicAssetWithMediaCounts[])
        : ((await db
            .collection<AssetDoc>(ASSETS_COLLECTION)
            .find({ projectId: _id, ...MV_PHOTO_FOLDER_FILTER })
            .toArray()) as PicAssetWithMediaCounts[]);

    const serPic = (pi: PicAssetWithMediaCounts) =>
      picAssetMode === "summary" ? serializePicAssetSummary(pi) : serializePicAsset(pi);

    const mvKeySet = new Set<string>();
    for (const s of allSubs) {
      const k = picMatchKeyForMvSub(s);
      if (k) mvKeySet.add(k);
    }
    const picByKey = new Map<string, PicAssetWithMediaCounts>();
    for (const p of picRows) {
      picByKey.set(picMatchKeyForPicDoc(p), p);
    }

    const subsForApi = allSubs.filter(
      (s) => (s as { _id?: unknown })._id != null && (s as { projectId?: unknown }).projectId != null,
    );
    const mvWithPic = subsForApi.map((s) => {
      const k = picMatchKeyForMvSub(s);
      const pi = k ? picByKey.get(k) : undefined;
      const hasPicIds =
        pi != null &&
        (pi as { _id?: unknown })._id != null &&
        (pi as { projectId?: unknown }).projectId != null;
      return {
        ...serializeMvSubProject(s as MvSubProjectMongoDoc),
        picAsset: hasPicIds ? serPic(pi) : null,
      };
    });

    const standalonePics = picRows.filter((p) => !mvKeySet.has(picMatchKeyForPicDoc(p)));
    const picOnlyRows = standalonePics
      .filter((p) => (p as { _id?: unknown })._id != null && (p as { projectId?: unknown }).projectId != null)
      .map((p) => ({
        _id: (p._id as ObjectId).toString(),
        projectId: (p.projectId as ObjectId).toString(),
        parent: p.parent != null ? p.parent.toString() : "",
        name: picAssetDisplayName(p),
        createdAt: mvProjectDateToIso(
          (p as { createdAt?: unknown }).createdAt ?? p.importedAt ?? p.updatedAt,
        ),
        updatedAt: mvProjectDateToIso(p.updatedAt),
        picAsset: serPic(p),
      }));

    let merged = [...mvWithPic, ...picOnlyRows].sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    );

    if (ctx.userRole === "inspector") {
      const forInspector = filterSubProjectsForInspector(
        allSubs,
        DEFAULT_PHOTOS_SUBFOLDER_NAME,
      );
      const fromTree: FolderTreeEntry[] = forInspector.map((m) => {
        const p = getParentIdFromDoc(m);
        return {
          _id: m._id.toString(),
          name: m.name,
          parent: p != null ? p.toString() : null,
        };
      });
      const fromPics: FolderTreeEntry[] = standalonePics
        .filter((p) => p.parent != null)
        .map((p) => ({
          _id: p._id.toString(),
          name: picAssetDisplayName(p),
          parent: p.parent!.toString(),
        }));
      const allowed = new Set(
        filterFolderEntriesForInspector(
          [...fromTree, ...fromPics],
          DEFAULT_PHOTOS_SUBFOLDER_NAME,
        ).map((e) => e._id),
      );
      merged = merged.filter((row) => allowed.has(row._id));
    }

    const ensuredDisplayNumber = await this.ensureDisplayNumberForProject(db, project);
    return {
      project: {
        _id: project._id.toString(),
        name: project.name,
        companyId:
          project.companyId instanceof ObjectId
            ? project.companyId.toString()
            : project.companyId != null && String(project.companyId).trim() !== ""
              ? String(project.companyId).trim()
              : null,
        ...toProjectSerialApiFields({
          displayNumber: ensuredDisplayNumber,
          referenceNumber: project.referenceNumber,
        }),
        createdAt: mvProjectDateToIso(project.createdAt),
        updatedAt: mvProjectDateToIso(project.updatedAt),
        workflowStatus: projectWorkflowStatus(project),
        stage: projectStage(project),
        reportType: projectReportType(project),
        reportData: reportDataWithSerialReference(project.reportData, project.referenceNumber),
        locations: sanitizeProjectLocations(project.locations, false),
        contacts: sanitizeProjectContacts(project.contacts, false),
        inspectionAssignments: sanitizeInspectionAssignments(
          project.inspectionAssignments,
          sanitizeProjectLocations(project.locations, false),
        ).map(serializeInspectionAssignment),
        sheetCount,
        subProjectCount: merged.length,
        createdByUserId:
          creatorOid?.toString() ??
          (typeof project.userId === "string" ? project.userId : null),
        createdByName: creator?.username ?? null,
        inspectorFiles: normalizeInspectorFilesArray(project.inspectorFiles).map(
          serializeInspectorFileForClient,
        ),
        valuationAccountingWorkspace: sanitizeValuationAccountingWorkspaceForClient(
          project.valuationAccountingWorkspace,
        ),
        assetValuationSettings: sanitizeOpaqueJsonObjectForClient(project.assetValuationSettings),
        valuationReadyExcelWorkspace: sanitizeValuationReadyExcelWorkspaceForClient(
          project.valuationReadyExcelWorkspace,
        ),
        clientDocumentsWorkspace: sanitizeClientDocumentsWorkspaceForClient(
          project.clientDocumentsWorkspace,
        ),
        sceCertificateWorkspace: sanitizeSceCertificateWorkspaceForClient(
          project.sceCertificateWorkspace,
        ),
      },
      subProjects: merged,
    };
  }

  /* ───────── تكامل «قيمة» (taqeem/taqeem.service.ts) ───────── */

  /** المشروع بعد فحص الشركة، بالحقول التي تحتاجها حزمة «قيمة» فقط. */
  async loadTaqeemProject(projectId: string, ctx: MvAccessContext) {
    const db = await getMongoDb();
    return this.loadProjectLightForAccess(db, toId(projectId), ctx, {
      name: 1,
      referenceNumber: 1,
      reportData: 1,
      assetValuationSettings: 1,
      updatedAt: 1,
      taqeem: 1,
    });
  }

  /**
   * ملف PDF المعتمد لـ«قيمة»: فحص الشركة على المشروع مرة واحدة (حقل الملف فقط) ثم وثيقة الملف مرة واحدة،
   * بدل تحميل المشروع مرتين (الخفيف ثم الكامل) وقراءة وثيقة الملف مرتين. ‎null‎ إن لم يوجد ملف معتمد.
   */
  /**
   * حذف نسخة PDF «قيمة» سابقة من التخزين (Spaces أو GridFS) بعد اعتماد نسخة جديدة.
   * مقيّد بنطاق ملف التقرير وبالمشروع نفسه: لا يمس أي ملف آخر.
   */
  async deleteTaqeemReportPdfFile(projectId: ObjectId, fileId: string, scope: string): Promise<number> {
    if (!ObjectId.isValid(fileId)) return 0;
    const db = await getMongoDb();
    return this.deleteStoredFiles(db, {
      _id: new ObjectId(fileId),
      "metadata.projectId": projectId,
      "metadata.scope": scope,
    });
  }

  async openTaqeemReportPdf(projectId: string, ctx: MvAccessContext) {
    const db = await getMongoDb();
    const project = await this.loadProjectLightForAccess(db, toId(projectId), ctx, { "taqeem.reportPdf": 1 });
    const pdf = project.taqeem?.reportPdf;
    if (!pdf?.fileId || !ObjectId.isValid(pdf.fileId)) return null;
    const file = await this.getStoredFileDoc(db, project._id, new ObjectId(pdf.fileId)).catch((error: unknown) => {
      if (error instanceof NotFoundException) return null;
      throw error;
    });
    if (!file) return null;
    return { pdf, stream: await this.openStoredProjectFileStream(db, file) };
  }

  /** نطاق المشاريع المرئية للمستخدم — نفس شروط ‎listProjects‎. */
  taqeemProjectsFilter(ctx: MvAccessContext): Filter<MvProjectDoc> {
    if (ctx.isSuperAdmin) return { deletedAt: null } as Filter<MvProjectDoc>;
    if (!ctx.userId) throw new UnauthorizedException("يجب تسجيل الدخول لعرض مشاريع التقييم.");
    if (!ctx.companyId) {
      throw new ForbiddenException("يجب أن يكون حسابك مرتبطاً بشركة لعرض مشاريع تقييم الآلات والمعدات.");
    }
    return { ...this.buildProjectsVisibleToCompanyFilter(ctx.companyId), deletedAt: null } as Filter<MvProjectDoc>;
  }

  /**
   * أصول المشروع كما تصل لصفحة «تقييم الأصول»: نفس ربط المجلدات القديمة بوثائق الأصول ونفس الحقول
   * المعروضة (‎serializePicAsset‎) ونفس الترتيب، بلا الصور والملاحظات الصوتية.
   */
  async loadTaqeemAssets(projectId: ObjectId) {
    const db = await getMongoDb();
    const fields = { name: 1, parent: 1, parentSubProjectId: 1, projectId: 1, createdAt: 1, updatedAt: 1 };
    const [subs, items, pics] = await Promise.all([
      db.collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION)
        .find({ projectId }, { projection: fields }).sort({ createdAt: -1 }).toArray(),
      db.collection<MvItemDoc>(MV_ITEMS_COLLECTION)
        .find({ projectId }, { projection: fields }).sort({ createdAt: -1 }).toArray(),
      // الحقول التي تُقرأ أدناه فقط (وما يحتاجه ‎serializePicAsset‎ لها): وثيقة الأصل تحمل أيضًا صف
      // الإكسيل الأصلي وبيانات أخرى كبيرة، وقراءتها كاملة تضاعف زمن الشاشة في المشاريع الكبيرة.
      db.collection<AssetDoc>(ASSETS_COLLECTION)
        .find({ projectId, ...MV_PHOTO_FOLDER_FILTER }, { projection: TAQEEM_ASSET_PROJECTION }).toArray(),
    ]);
    const folders = [...subs, ...items] as unknown as MvSubProjectMongoDoc[];
    const picByKey = new Map<string, PicAssetMongoDoc>();
    for (const pic of pics as PicAssetMongoDoc[]) picByKey.set(picMatchKeyForPicDoc(pic), pic);
    const folderKeys = new Set<string>();
    const rows: Array<{ _id: string; parent: string | null; name: string; pic: PicAssetMongoDoc | null; updated: number }> = [];
    for (const folder of folders) {
      const key = picMatchKeyForMvSub(folder);
      if (key) folderKeys.add(key);
      rows.push({
        _id: folder._id.toString(),
        parent: getParentIdFromDoc(folder)?.toString() ?? null,
        name: String(folder.name ?? ""),
        pic: (key ? picByKey.get(key) : undefined) ?? null,
        updated: new Date(folder.updatedAt ?? 0).getTime() || 0,
      });
    }
    for (const pic of pics as PicAssetMongoDoc[]) {
      if (folderKeys.has(picMatchKeyForPicDoc(pic))) continue;
      rows.push({
        _id: pic._id.toString(),
        parent: pic.parent?.toString() ?? null,
        name: picAssetDisplayName(pic),
        pic,
        updated: new Date(pic.updatedAt ?? 0).getTime() || 0,
      });
    }
    rows.sort((a, b) => b.updated - a.updated);

    const seen = new Set<string>();
    const assets = [];
    for (const row of rowsUnderPhotosRoot(rows)) {
      if (!row.pic || seen.has(row.pic._id.toString())) continue;
      seen.add(row.pic._id.toString());
      const view = serializePicAsset(row.pic);
      assets.push({
        assetId: view._id,
        subProjectId: row._id,
        name: view.name?.trim() || row.name,
        writtenDescription: view.writtenDescription,
        condition: view.condition,
        quantity: view.quantity,
        brand: view.brand,
        model: view.model,
        manufactureYear: view.manufactureYear,
        kilometersDriven: view.kilometersDriven,
        asset_location: view.asset_location,
        newAssetLocation: view.newAssetLocation,
        assetType: view.assetType,
        isPresent: view.isPresent,
        valuation: view.valuation,
        taqeem: row.pic.taqeem ?? null,
      });
    }
    return assets;
  }

  private inspectorDownloadApiPath(projectId: string, entryId: string): string {
    return `/api/mv/projects/${projectId}/inspectorFiles/${encodeURIComponent(entryId)}/download`;
  }

  /** عند فقدان ‎gridFsFileId‎ في المستند أو عدم تطابق ‎ObjectId‎ مع ‎files.files‎ */
  private async findInspectorGridFsIdByEntryId(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    projectId: ObjectId,
    inspectorEntryId: string,
  ): Promise<ObjectId | null> {
    const doc = await db
      .collection<{ _id: ObjectId; metadata?: MvStoredFileMetadata }>(MV_FILES_FILES_COLLECTION)
      .findOne({
        "metadata.projectId": projectId,
        "metadata.scope": "mv-inspector",
        "metadata.inspectorEntryId": inspectorEntryId,
      });
    return doc?._id ?? null;
  }

  private async deleteInspectorBlobFromStores(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    entry: MvInspectorFileDoc,
  ): Promise<void> {
    if (entry.spacesKey) {
      try {
        await this.inspectorSpaces.deleteObject(entry.spacesKey);
      } catch (err) {
        this.logger.warn(
          `deleteInspectorBlob Spaces: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }

    if (entry.gridFsFileId != null) {
      const gid = tryParseObjectId(String(entry.gridFsFileId));
      if (gid) {
        try {
          await this.getFilesBucket(db).delete(gid);
        } catch (err) {
          this.logger.warn(
            `deleteInspectorBlob GridFS: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      return;
    }
  }

  async listInspectorFiles(projectId: string, ctx: MvAccessContext) {
    const db = await getMongoDb();
    const _id = toId(projectId);
    const project = await this.loadProjectLightForAccess(db, _id, ctx, { inspectorFiles: 1 });
    const files = normalizeInspectorFilesArray(project.inspectorFiles);
    return {
      files: files.map(serializeInspectorFileForClient),
    };
  }

  async listProjectInspectors(projectId: string, ctx: MvAccessContext) {
    const db = await getMongoDb();
    const _id = toId(projectId);
    const project = await this.loadProjectLightForAccess(db, _id, ctx);
    const companyObjectId =
      tryCoerceToObjectId(project.companyId) ??
      (ctx.companyId ? tryParseObjectId(ctx.companyId) : null);
    if (!companyObjectId) {
      return { inspectors: [] as { id: string; username: string; email: string | null; phone: string | null }[] };
    }

    const { users, userCompanyMemberships } = getAuthCollections(db);
    const memberLinks = await userCompanyMemberships.find({ companyId: companyObjectId }).toArray();
    const roleByUserId = new Map(memberLinks.map((m) => [m.userId.toString(), m.role]));
    const memberIds = memberLinks.map((m) => m.userId);
    if (memberIds.length === 0) {
      return { inspectors: [] as { id: string; username: string; email: string | null; phone: string | null }[] };
    }
    const rows = await users
      .find({ _id: { $in: memberIds } })
      .sort({ username: 1 })
      .limit(500)
      .toArray();

    return {
      inspectors: rows
        .filter(
          (u) =>
            normalizeRoleName(roleByUserId.get(u._id.toString())) === "inspector" ||
            normalizeRoleName(u.role) === "inspector",
        )
        .map((u) => ({
          id: u._id.toString(),
          username: String(u.username ?? ""),
          email: u.email ?? null,
          phone: u.phone ?? null,
        })),
    };
  }

  async listSystemInspectors(projectId: string, ctx: MvAccessContext) {
    const db = await getMongoDb();
    const _id = toId(projectId);
    const project = await this.loadProjectLightForAccess(db, _id, ctx, { inspectionAssignments: 1 });
    // البريد والجوال وآخر دخول: لمدير الشركة ومدير النظام عن الكل، ولغيرهما عن المعاين المعيَّن على هذا المشروع
    // (وعن المستخدم نفسه). الباقي يرى الاسم والمدن فقط.
    const seesAllContacts = ctx.isSuperAdmin || ctx.userRole === "company_admin";
    const assignedInspectorIds = new Set(
      (Array.isArray(project.inspectionAssignments) ? project.inspectionAssignments : [])
        .map((assignment) => String(assignment?.inspectorUserId ?? "").trim())
        .filter(Boolean),
    );
    const showsContacts = (userId: string) =>
      seesAllContacts || assignedInspectorIds.has(userId) || (!!ctx.userId && ctx.userId === userId);

    const { users, userProfiles } = getAuthCollections(db);
    const inspectorFilter = {
      $and: [
        {
          $or: [
            { role: { $in: ["inspector", "Inspector", "Freelance Inspector", "freelance inspector", "freelance_inspector", "freelance-inspector"] } },
            { role: { $regex: "^freelance[\\s_-]*inspector$", $options: "i" } },
          ],
        },
        {
          $or: [
            { company: null },
            { company: "" },
            { company: { $exists: false } },
          ],
        },
        { isBlocked: { $ne: true } },
      ],
    } as unknown as Filter<UserDoc>;

    const rows = await users
      .find(inspectorFilter)
      .project({
        _id: 1,
        username: 1,
        name: 1,
        email: 1,
        phone: 1,
        role: 1,
        company: 1,
        serviceCities: 1,
        isBlocked: 1,
        isPhoneVerified: 1,
        lastLoginAt: 1,
        createdAt: 1,
      } as Record<string, 0 | 1>)
      .sort({ lastLoginAt: -1, createdAt: -1, username: 1 })
      .limit(500)
      .toArray();

    const userIds = rows.map((u) => u._id);
    const profiles =
      userIds.length > 0
        ? await userProfiles
            .find({ userId: { $in: userIds } })
            .project({ userId: 1, email: 1, phone: 1, additionalInfo: 1 } as Record<string, 0 | 1>)
            .toArray()
        : [];
    const profileByUserId = new Map(profiles.map((profile) => [profile.userId.toString(), profile]));

    return {
      inspectors: rows.filter((u) => isFreelanceInspectorRole(u.role)).map((u) => {
        const profile = profileByUserId.get(u._id.toString()) ?? null;
        const rawUser = u as UserDoc & {
          name?: unknown;
          serviceCities?: unknown;
          isPhoneVerified?: boolean;
          lastLoginAt?: Date | null;
        };
        const serviceCities = sanitizeStringList(rawUser.serviceCities, 80, 120);
        const profileCity = optionalProfileText(profile, ["city", "cityName"], 120);
        const displayName =
          sanitizeOptionalText(rawUser.name, 160) ||
          optionalProfileText(profile, ["displayName", "fullName", "name", "inspectorName"], 160);
        const contacts = showsContacts(u._id.toString());
        return {
          id: u._id.toString(),
          // اسم الدخول غالبًا رقم الجوال: يُخفى مع وسائل التواصل
          username: contacts ? String(u.username ?? "") : "",
          displayName: displayName || null,
          email: contacts ? u.email ?? profile?.email ?? null : null,
          phone: contacts ? u.phone ?? profile?.phone ?? null : null,
          city: profileCity ?? serviceCities[0] ?? null,
          region: optionalProfileText(profile, ["region", "regionName"], 120),
          serviceCities,
          lastLoginAt:
            contacts && rawUser.lastLoginAt instanceof Date && !Number.isNaN(rawUser.lastLoginAt.getTime())
              ? rawUser.lastLoginAt.toISOString()
              : null,
          isPhoneVerified: rawUser.isPhoneVerified === true,
        };
      }),
    };
  }

  /**
   * Autosave of the inspection sites (locations + their phones). Lighter than
   * `updateProject`: no report data / workspaces are read or returned.
   * Files attached to a site that is removed are kept as general project
   * files (their link to the removed site is dropped atomically), so a file
   * is never lost nor left pointing at a site that no longer exists.
   */
  async saveProjectLocations(
    id: string,
    ctx: MvAccessContext,
    body?: { locations?: unknown; contacts?: unknown } | null,
  ) {
    const db = await getMongoDb();
    const _id = toId(id);
    const before = await this.loadProjectLightForAccess(db, _id, ctx, { locations: 1, contacts: 1, inspectorFiles: 1 });
    const sanitizedLocations = sanitizeProjectLocations(body?.locations ?? []);
    const contacts = mergeProjectContactsWithLocationPhones(body?.contacts ?? [], sanitizedLocations);
    const locations = mergeProjectLocationsWithContacts(sanitizedLocations, contacts);
    const keptIds = locations.map(
      (location, index) => sanitizeOptionalText(location.id, 80) || `site-${index + 1}`,
    );
    const now = new Date();
    const updated = await db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION).findOneAndUpdate(
      { _id },
      [
        {
          $set: {
            locations: { $literal: locations },
            contacts: { $literal: contacts },
            updatedAt: { $literal: now },
            inspectorFiles: {
              $map: {
                input: { $ifNull: ["$inspectorFiles", []] },
                as: "file",
                in: {
                  $cond: [
                    { $isArray: "$$file.locationIds" },
                    {
                      $mergeObjects: [
                        "$$file",
                        {
                          locationIds: {
                            $filter: {
                              input: "$$file.locationIds",
                              as: "siteId",
                              cond: { $in: ["$$siteId", { $literal: keptIds }] },
                            },
                          },
                        },
                      ],
                    },
                    "$$file",
                  ],
                },
              },
            },
          },
        },
      ],
      {
        returnDocument: "after",
        projection: { locations: 1, contacts: 1, inspectorFiles: 1, inspectionAssignments: 1 },
      },
    );
    if (!updated) throw new NotFoundException("Project not found");
    await this.trashRemovedProjectItems(db, ctx, before, updated, ["locations"]).catch((error) =>
      this.logger.error(`trash project sites ${_id}: ${error instanceof Error ? error.message : String(error)}`));
    const savedLocations = sanitizeProjectLocations(updated.locations, false);
    return {
      ok: true as const,
      locations: savedLocations,
      contacts: sanitizeProjectContacts(updated.contacts, false),
      inspectionAssignments: sanitizeInspectionAssignments(updated.inspectionAssignments, savedLocations).map(
        serializeInspectionAssignment,
      ),
      inspectorFiles: normalizeInspectorFilesArray(updated.inspectorFiles).map(serializeInspectorFileForClient),
      updatedAt: now.toISOString(),
    };
  }

  async uploadInspectorFile(
    projectId: string,
    file: Express.Multer.File,
    ctx: MvAccessContext,
    locationIdsRaw?: unknown,
  ) {
    if (!file?.buffer?.length) {
      throw new BadRequestException("ملف فارغ أو مفقود.");
    }
    if (file.buffer.length > MV_INSPECTOR_FILE_MAX_BYTES) {
      throw new BadRequestException(
        `حجم الملف يتجاوز الحد المسموح (${Math.round(MV_INSPECTOR_FILE_MAX_BYTES / (1024 * 1024))} ميجابايت).`,
      );
    }
    const decodedName = sanitizeUploadedFileName(decodeUploadFilename(file.originalname || "upload"));
    const db = await getMongoDb();
    const _id = toId(projectId);
    const project = await this.loadProjectLightForAccess(db, _id, ctx, { locations: 1 });
    const locationIds = sanitizeLocationIdSelection(
      locationIdsRaw,
      sanitizeProjectLocations(project.locations, false),
    );
    // A file sent to a specific site must land on that site: never file it
    // silently under "all sites" because the site is unknown.
    const requestedSiteIds = parseStringArrayField(locationIdsRaw)
      .map((item) => sanitizeOptionalText(item, 80))
      .filter(Boolean);
    const wantsAllSites =
      requestedSiteIds.length === 0 || requestedSiteIds.some((item) => item === "__all__" || item === "all");
    if (!wantsAllSites && locationIds.length === 0) {
      throw new BadRequestException("موقع المعاينة المحدد غير محفوظ في المشروع. أعد المحاولة.");
    }

    const logicalType = inspectorLogicalTypeFromMime(file.mimetype || "", decodedName);
    const id = randomUUID();
    const now = new Date();
    const fileName = decodedName.slice(0, 500);

    if (!this.inspectorSpaces.isReady()) {
      throw new BadRequestException(
        "DigitalOcean Spaces is not configured for inspector file uploads.",
      );
    }
    let uploaded: Awaited<ReturnType<DigitalOceanSpacesService["uploadInspectorFile"]>>;
    try {
      uploaded = await this.inspectorSpaces.uploadInspectorFile({
        projectId,
        entryId: id,
        fileName,
        buffer: file.buffer,
        contentType: file.mimetype || "application/octet-stream",
      });
    } catch (err) {
      this.logger.error(
        `uploadInspectorFile Spaces: ${err instanceof Error ? err.message : String(err)}`,
      );
      throw new BadRequestException("فشل رفع الملف إلى DigitalOcean Spaces.");
    }

    const row: MvInspectorFileDoc = {
      id,
      name: fileName,
      type: logicalType,
      url: uploaded.url || this.inspectorDownloadApiPath(projectId, id),
      uploadedBy: ctx.userId,
      createdAt: now,
      storage: "digitalocean",
      spacesKey: uploaded.key,
      mimeType: file.mimetype || "application/octet-stream",
      sizeBytes: file.buffer.length,
      ...(locationIds.length > 0 ? { locationIds } : {}),
    };

    const updated = await db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION).findOneAndUpdate(
      { _id },
      { $push: { inspectorFiles: row }, $set: { updatedAt: now } },
      { returnDocument: "after", projection: { inspectorFiles: 1 } },
    );
    const list = normalizeInspectorFilesArray(updated?.inspectorFiles).map(serializeInspectorFileForClient);
    return {
      ok: true as const,
      file: serializeInspectorFileForClient(row),
      inspectorFiles: list,
    };
  }

  async deleteInspectorFile(projectId: string, fileId: string, ctx: MvAccessContext) {
    const db = await getMongoDb();
    const _id = toId(projectId);
    const project = await this.loadProjectLightForAccess(db, _id, ctx, { inspectorFiles: 1 });
    const files = normalizeInspectorFilesArray(project.inspectorFiles);
    const target = files.find((f) => f.id === fileId.trim());
    if (!target) {
      throw new NotFoundException("الملف غير موجود.");
    }
    // الملف نفسه يبقى في التخزين؛ يُتلف فقط عند الحذف النهائي من السلة.
    const rawFiles: unknown[] = Array.isArray(project.inspectorFiles) ? project.inspectorFiles : [];
    const rawIndex = rawFiles.findIndex((f) => (f as { id?: unknown } | null)?.id === target.id);
    await createMvTrashEntry(db, ctx, {
      kind: "inspectorFile",
      label: target.name,
      ...this.projectTrashScope(project),
      embedded: {
        collection: MV_PROJECTS_COLLECTION,
        docId: _id,
        path: [{ field: "inspectorFiles" }],
        index: rawIndex >= 0 ? rawIndex : files.length,
        idKey: "id",
      },
      payload: [{ role: "item", doc: rawIndex >= 0 ? rawFiles[rawIndex] : target }],
    });
    const now = new Date();
    const refreshed = await db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION).findOneAndUpdate(
      { _id },
      { $pull: { inspectorFiles: { id: target.id } }, $set: { updatedAt: now } },
      { returnDocument: "after", projection: { inspectorFiles: 1 } },
    );
    return {
      ok: true as const,
      removedId: target.id,
      inspectorFiles: normalizeInspectorFilesArray(refreshed?.inspectorFiles).map(
        serializeInspectorFileForClient,
      ),
    };
  }

  async renameInspectorFile(projectId: string, fileId: string, ctx: MvAccessContext, rawName: string) {
    const next = sanitizeUploadedFileName(rawName).slice(0, 500);
    if (!next) {
      throw new BadRequestException("اسم الملف مطلوب.");
    }
    const db = await getMongoDb();
    const _id = toId(projectId);
    await this.loadProjectLightForAccess(db, _id, ctx);
    const now = new Date();
    const res = await db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION).updateOne(
      { _id, "inspectorFiles.id": fileId.trim() },
      { $set: { "inspectorFiles.$.name": next, updatedAt: now } },
    );
    if (res.matchedCount === 0) {
      throw new NotFoundException("الملف غير موجود.");
    }
    const updated = await db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION).findOne({ _id });
    return {
      ok: true as const,
      inspectorFiles: normalizeInspectorFilesArray(updated?.inspectorFiles).map(
        serializeInspectorFileForClient,
      ),
    };
  }

  async getInspectorFileDownload(
    projectId: string,
    fileId: string,
    ctx: MvAccessContext,
    opts?: { attachment?: boolean; rangeHeader?: string },
  ) {
    const db = await getMongoDb();
    const pid = toId(projectId);
    const project = await this.loadProjectLightForAccess(db, pid, ctx, {
      inspectorFiles: { $elemMatch: { id: fileId.trim() } },
    });
    const files = normalizeInspectorFilesArray(project.inspectorFiles);
    const entry = files.find((f) => f.id === fileId.trim());
    if (!entry) {
      throw new NotFoundException("الملف غير موجود.");
    }
    if (entry.spacesKey) {
      let object: Awaited<ReturnType<DigitalOceanSpacesService["getObjectStream"]>>;
      try {
        object = await this.inspectorSpaces.getObjectStream(entry.spacesKey, {
          rangeHeader: opts?.rangeHeader,
        });
      } catch {
        throw new NotFoundException("الملف غير موجود.");
      }
      return {
        kind: "digitalocean" as const,
        stream: object.stream,
        fileName: entry.name,
        mimeType: entry.mimeType || object.contentType || "application/octet-stream",
        attachment: opts?.attachment === true,
        totalBytes: object.totalBytes,
        httpStatus: object.httpStatus,
        contentRange: object.contentRange,
        contentLength: object.contentLength,
      };
    }

    if (entry.gridFsFileId != null) {
      let gid = tryParseObjectId(String(entry.gridFsFileId ?? ""));
      if (!gid) {
        gid = await this.findInspectorGridFsIdByEntryId(db, pid, entry.id);
      }
      if (!gid) {
        throw new NotFoundException("الملف غير موجود.");
      }
      let metaDoc: Awaited<ReturnType<typeof this.getStoredFileDoc>>;
      try {
        metaDoc = await this.getStoredFileDoc(db, pid, gid);
      } catch {
        const alt = await this.findInspectorGridFsIdByEntryId(db, pid, entry.id);
        if (!alt) {
          throw new NotFoundException("الملف غير موجود.");
        }
        metaDoc = await this.getStoredFileDoc(db, pid, alt);
        gid = alt;
      }
      const mime = entry.mimeType || "application/octet-stream";
      const totalBytes = Number(metaDoc.length) || 0;
      const bucket = this.getFilesBucket(db);
      const range = parseInspectorBytesRange(opts?.rangeHeader, totalBytes);
      let stream: ReturnType<GridFSBucket["openDownloadStream"]>;
      let httpStatus: 200 | 206 = 200;
      let contentRange: string | undefined;
      let contentLength = totalBytes;
      if (range && totalBytes > 0) {
        stream = bucket.openDownloadStream(gid, { start: range.start, end: range.end });
        httpStatus = 206;
        contentRange = `bytes ${range.start}-${range.end}/${totalBytes}`;
        contentLength = range.end - range.start + 1;
      } else {
        stream = bucket.openDownloadStream(gid);
      }
      return {
        kind: "gridfs" as const,
        stream,
        fileName: entry.name,
        mimeType: mime,
        attachment: opts?.attachment === true,
        totalBytes,
        httpStatus,
        contentRange,
        contentLength,
      };
    }
    if (!entry.url || !/^https?:\/\//i.test(entry.url)) {
      throw new NotFoundException("الملف غير موجود.");
    }
    /** تنزيل مرفق: بث عبر الخادم حتى لا يفتح المتصفح رابط تخزين خارجي مباشرة. */
    if (opts?.attachment === true) {
      return {
        kind: "proxyFetch" as const,
        sourceUrl: entry.url,
        fileName: entry.name,
        mimeType: entry.mimeType || "application/octet-stream",
      };
    }
    return {
      kind: "redirect" as const,
      url: entry.url,
      fileName: entry.name,
      attachment: false,
    };
  }

  async deleteProject(id: string, ctx: MvAccessContext) {
    const db = await getMongoDb();
    const _id = toId(id);
    await this.loadProjectLightForAccess(db, _id, ctx);
    const deletedAt = new Date();
    const purgeAt = addArchiveYears(deletedAt, 1);
    const result = await db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION).updateOne(
      { _id, deletedAt: null },
      { $set: { deletedAt, purgeAt, deletedBy: tryParseObjectId(ctx.userId ?? "") ?? null } },
    );
    if (!result.modifiedCount) throw new NotFoundException("Project not found");
    return { ok: true, deletedAt: deletedAt.toISOString(), purgeAt: purgeAt.toISOString() };
  }

  /**
   * ينشئ (أو يعيد استخدام) مشروعاً حقيقياً داخل شركة مدير النظام لمعاينة
   * صفحات الصلاحيات. المشروع وبياناته محفوظان في نفس مجموعات الإنتاج وتعرضهما
   * مكونات النظام الفعلية، بينما تمنع العلامة الداخلية إنشاء نسخ مكررة.
   */
  async ensurePermissionPreviewProject(
    ctx: MvAccessContext,
    companyIdForSuperAdmin?: string | null,
  ) {
    if (!ctx.isSuperAdmin && ctx.userRole !== "company_admin") {
      throw new ForbiddenException("Company administrator access required");
    }

    let companyId: ObjectId;
    if (ctx.isSuperAdmin) {
      const raw = companyIdForSuperAdmin?.trim() || ctx.companyId?.trim() || "";
      const parsed = tryParseObjectId(raw);
      if (!parsed) throw new BadRequestException("companyId is required");
      const company = await getAuthCollections(await getMongoDb()).companies.findOne(
        { _id: parsed },
        { projection: { _id: 1 } },
      );
      if (!company) throw new BadRequestException("Invalid companyId");
      companyId = parsed;
    } else {
      const parsed = tryParseObjectId(ctx.companyId ?? "");
      if (!parsed) throw new ForbiddenException("Company membership required");
      companyId = parsed;
    }

    const db = await getMongoDb();
    const projects = db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION);
    let project = await projects.findOne({
      companyId,
      permissionPreview: true,
      deletedAt: { $in: [null, undefined] },
    });
    let created = false;

    if (!project) {
      const fresh = await this.createProject(
        PERMISSION_PREVIEW_PROJECT_NAME,
        ctx,
        ctx.isSuperAdmin ? companyId.toString() : undefined,
        "simple",
        [{
          id: "permission-preview-riyadh",
          name: "موقع المعاينة التجريبي",
          region: "منطقة الرياض",
          city: "الرياض",
          latitude: 24.7136,
          longitude: 46.6753,
          mapUrl: "https://maps.google.com/?q=24.7136,46.6753",
          primaryPhone: "0500000000",
          notes: "بيانات تجريبية لمعاينة صفحات الصلاحيات.",
        }],
        [{
          type: "primary",
          phone: "0500000000",
          locationId: "permission-preview-riyadh",
          locationName: "موقع المعاينة التجريبي",
        }],
      );
      project = await projects.findOne({ _id: toId(fresh._id) });
      if (!project) throw new ServiceUnavailableException("Could not create preview project");
      created = true;
    }

    const projectId = project._id;
    const reportReference = trimReferenceNumber(project.referenceNumber)
      || trimReferenceNumber(project.reportData?.reportReference);
    const reportData = sanitizeReportData({
      ...(project.reportData ?? {}),
      ...(reportReference ? { reportReference } : {}),
      reportTitle: "تقرير تقييم آلات ومعدات — مشروع معاينة الصلاحيات",
      valuationMethod: "أسلوب التكلفة والسوق",
      valuationPurpose: "أغراض التمويل واتخاذ القرار",
      valuePremise: "الاستخدام الحالي",
      valuationBasis: "القيمة السوقية",
      reportIssueDate: "2026-10-17",
      agreementDate: "2026-10-10",
      inspectionDate: "2026-10-15",
      valuationDate: "2026-10-17",
      clientName: "شركة العميل التجريبية",
      clientEmail: "demo-client@example.test",
      clientPhone: "0500000000",
      clientLegalType: "شركة ذات مسؤولية محدودة",
      clientActivity: "التصنيع والإنتاج",
      clientRepresentativeName: "ممثل العميل التجريبي",
      clientRepresentativeRole: "مدير المشروع",
      intendedUsers: "إدارة الشركة والجهات الممولة",
      intendedUse: "معاينة صفحات النظام الحقيقية عند إعداد الصلاحيات.",
      inspectionLocation: "موقع المعاينة التجريبي — الرياض",
      currencyLabel: "ريال سعودي",
      assetSubjectDescription: "آلات ومعدات إنتاج تجريبية لأغراض معاينة النظام.",
      assetDetailedDescription: "خط إنتاج وآلة قطع ورافعة شوكية بحالة تشغيلية جيدة.",
      finalValue: 475000,
      finalValueWords: "أربعمائة وخمسة وسبعون ألف ريال سعودي فقط لا غير",
      includeAssetImages: true,
      includeValuationAccountImages: true,
    });
    const now = new Date();
    await projects.updateOne(
      { _id: projectId },
      {
        $set: {
          name: PERMISSION_PREVIEW_PROJECT_NAME,
          permissionPreview: true,
          permissionPreviewVersion: PERMISSION_PREVIEW_VERSION,
          workflowStatus: "in_progress",
          stage: "review",
          reportType: "simple",
          reportData,
          updatedAt: now,
        },
      },
    );

    const sheets = db.collection<MvSheetDoc>(MV_SHEETS_COLLECTION);
    let sheet = await sheets.findOne({ projectId, name: PERMISSION_PREVIEW_SHEET_NAME });
    if (!sheet) {
      const headers = ["رقم الأصل", "اسم الأصل", "التصنيف", "المصنع", "الموديل", "الكمية", "الحالة", "القيمة التقديرية"];
      const rows: Record<string, string | number | null>[] = [
        { "رقم الأصل": "A-001", "اسم الأصل": "آلة قطع ليزر تجريبية", "التصنيف": "آلات إنتاج", "المصنع": "Demo Industrial", "الموديل": "DL-500", "الكمية": 1, "الحالة": "جيدة", "القيمة التقديرية": 225000 },
        { "رقم الأصل": "A-002", "اسم الأصل": "رافعة شوكية تجريبية", "التصنيف": "معدات مناولة", "المصنع": "Demo Lift", "الموديل": "FL-30", "الكمية": 2, "الحالة": "جيدة", "القيمة التقديرية": 150000 },
        { "رقم الأصل": "A-003", "اسم الأصل": "ضاغط هواء تجريبي", "التصنيف": "معدات مساندة", "المصنع": "Demo Air", "الموديل": "AC-75", "الكمية": 1, "الحالة": "ممتازة", "القيمة التقديرية": 100000 },
      ];
      const inserted = await sheets.insertOne({
        projectId,
        name: PERMISSION_PREVIEW_SHEET_NAME,
        headers,
        rowValues: recordsToRowValues(headers, rows),
        sourceType: "manual",
        sourceFileName: "permission-preview-assets.xlsx",
        createdAt: now,
        updatedAt: now,
      } as MvSheetDoc);
      sheet = await sheets.findOne({ _id: inserted.insertedId });
    }

    if (sheet) {
      await this.generateInspectionFoldersFromSheet(
        projectId.toString(),
        sheet._id.toString(),
        ctx,
        { columnName: "اسم الأصل" },
      );
    }

    // شاشة «بيانات الأصول» الفعلية تعتمد على مجموعتي asset_imports وassets،
    // لذلك نزرع فيها نفس الأصول بدل الاكتفاء بجدول mv_sheets غير الظاهر هناك.
    await ensureAssetsCollectionsInitialized(db);
    const imports = db.collection<AssetImportDoc>(ASSET_IMPORTS_COLLECTION);
    let assetImport = await imports.findOne({
      projectId,
      sourceFileName: PERMISSION_PREVIEW_ASSET_SOURCE,
    });
    if (!assetImport) {
      const importId = new ObjectId();
      const previewRows: Array<{ assetId: string; rawData: AssetRawData }> = [
        { assetId: "PERMISSION-PREVIEW-A-001", rawData: { "رقم الأصل": "A-001", "اسم الأصل": "آلة قطع ليزر تجريبية", "التصنيف": "آلات إنتاج", "المصنع": "Demo Industrial", "الموديل": "DL-500", "الكمية": 1, "الحالة": "جيدة", "القيمة التقديرية": 225000 } },
        { assetId: "PERMISSION-PREVIEW-A-002", rawData: { "رقم الأصل": "A-002", "اسم الأصل": "رافعة شوكية تجريبية", "التصنيف": "معدات مناولة", "المصنع": "Demo Lift", "الموديل": "FL-30", "الكمية": 2, "الحالة": "جيدة", "القيمة التقديرية": 150000 } },
        { assetId: "PERMISSION-PREVIEW-A-003", rawData: { "رقم الأصل": "A-003", "اسم الأصل": "ضاغط هواء تجريبي", "التصنيف": "معدات مساندة", "المصنع": "Demo Air", "الموديل": "AC-75", "الكمية": 1, "الحالة": "ممتازة", "القيمة التقديرية": 100000 } },
      ];
      const assetCollection = db.collection<AssetDoc>(ASSETS_COLLECTION);
      await Promise.all(previewRows.map((row, rowIndex) => assetCollection.updateOne(
        { projectId, assetId: row.assetId },
        {
          $set: {
            importId,
            assetName: String(row.rawData["اسم الأصل"] ?? ""),
            assetType: "machinery",
            rawData: row.rawData,
            normalizedData: {},
            sheetName: PERMISSION_PREVIEW_SHEET_NAME,
            rowIndex,
            updatedAt: now,
            status: "reviewed",
            asset_source: "عميل",
            isDone: true,
          },
          $setOnInsert: {
            _id: new ObjectId(),
            projectId,
            assetId: row.assetId,
            importedAt: now,
            createdAt: now,
          },
        },
        { upsert: true },
      )));
      const importDoc: AssetImportDoc = {
        _id: importId,
        projectId,
        sourceFileName: PERMISSION_PREVIEW_ASSET_SOURCE,
        mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        totalSheets: 1,
        totalRows: previewRows.length,
        byType: { vehicles: 0, machinery: previewRows.length, electronics: 0, furniture: 0, other: 0 },
        warnings: [],
        importedAt: now,
        status: "completed",
        sheetColumnHeaderLabels: {
          [PERMISSION_PREVIEW_SHEET_NAME]: Object.fromEntries(Object.keys(previewRows[0]!.rawData).map((key) => [key, key])),
        },
      };
      await imports.insertOne(importDoc);
      assetImport = importDoc;
    }

    return {
      projectId: projectId.toString(),
      name: PERMISSION_PREVIEW_PROJECT_NAME,
      created,
      version: PERMISSION_PREVIEW_VERSION,
    };
  }

  async listProjectArchive(ctx: MvAccessContext) {
    if (!ctx.userId || (!ctx.isSuperAdmin && !ctx.companyId)) throw new ForbiddenException("غير مصرح بعرض أرشيف المشاريع.");
    const db = await getMongoDb();
    const scope = ctx.isSuperAdmin ? {} : this.buildProjectsVisibleToCompanyFilter(ctx.companyId!);
    const col = db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION);
    const [activeCount, deleted] = await Promise.all([
      col.countDocuments({ ...scope, deletedAt: null }),
      col.find({ ...scope, deletedAt: { $type: "date" } },
        { projection: { name: 1, companyId: 1, displayNumber: 1, referenceNumber: 1, deletedAt: 1, purgeAt: 1 } })
        .sort({ deletedAt: -1 }).toArray(),
    ]);
    const companyIds = [...new Set(deleted.map(row => row.companyId?.toString()).filter((id): id is string => !!id && ObjectId.isValid(id)))]
      .map(id => new ObjectId(id));
    const companies = companyIds.length > 0
      ? await getAuthCollections(db).companies.find(
        { _id: { $in: companyIds } }, { projection: { name: 1 } },
      ).toArray()
      : [];
    const companyNames = new Map(companies.map(company => [company._id.toString(), company.name]));
    const now = new Date();
    return {
      totalCount: activeCount + deleted.length,
      activeCount,
      deletedCount: deleted.length,
      canRestore: ctx.isSuperAdmin || ctx.userRole === "company_admin",
      canPermanentlyDelete: ctx.isSuperAdmin || ctx.userRole === "company_admin",
      projects: deleted.map(row => ({
        _id: row._id.toString(), name: row.name,
        companyName: row.companyId ? companyNames.get(row.companyId.toString()) ?? null : null,
        displayNumber: row.displayNumber ?? null,
        referenceNumber: row.referenceNumber ?? null,
        deletedAt: row.deletedAt!.toISOString(),
        companyRestoreUntil: addArchiveDays(row.deletedAt!, PROJECT_ARCHIVE_COMPANY_RESTORE_DAYS).toISOString(),
        purgeAt: addArchiveYears(row.deletedAt!, 1).toISOString(),
        canRestore: ctx.isSuperAdmin
          ? addArchiveYears(row.deletedAt!, 1) > now
          : ctx.userRole === "company_admin" &&
            addArchiveDays(row.deletedAt!, PROJECT_ARCHIVE_COMPANY_RESTORE_DAYS) > now,
      })),
    };
  }

  /**
   * سلة المحذوفات الموحّدة: المشاريع المحذوفة + كل عنصر آخر حُذف داخل النظام.
   * كل مستخدم يرى ما حذفه بنفسه؛ مدير الشركة يرى محذوفات كل مستخدمي شركته.
   */
  async listTrash(ctx: MvAccessContext) {
    if (!ctx.userId || (!ctx.isSuperAdmin && !ctx.companyId)) {
      throw new ForbiddenException("غير مصرح بعرض سلة المحذوفات.");
    }
    const db = await getMongoDb();
    const admin = isMvTrashAdmin(ctx);
    const userOid = tryParseObjectId(ctx.userId);
    const projectsCol = db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION);
    const projectScope = ctx.isSuperAdmin ? {} : this.buildProjectsVisibleToCompanyFilter(ctx.companyId!);
    const [entries, deletedProjects] = await Promise.all([
      listMvTrashEntries(db, ctx),
      projectsCol.find(
        { ...projectScope, ...(admin ? {} : { deletedBy: userOid ?? new ObjectId() }), deletedAt: { $type: "date" } },
        { projection: { name: 1, companyId: 1, displayNumber: 1, referenceNumber: 1, deletedAt: 1, deletedBy: 1 } },
      ).sort({ deletedAt: -1 }).toArray(),
    ]);

    const unique = (values: Array<unknown>) =>
      [...new Set(values.map((value) => tryCoerceToObjectId(value)?.toString()).filter((id): id is string => !!id))]
        .map((id) => new ObjectId(id));
    const auth = getAuthCollections(db);
    const userIds = unique([...entries.map((entry) => entry.deletedBy), ...deletedProjects.map((row) => row.deletedBy)]);
    const parentProjectIds = unique(entries.map((entry) => entry.projectId));
    const companyIds = ctx.isSuperAdmin
      ? unique([...entries.map((entry) => entry.companyId), ...deletedProjects.map((row) => row.companyId)])
      : [];
    const [users, parentProjects, companies] = await Promise.all([
      userIds.length ? auth.users.find({ _id: { $in: userIds } },
        { projection: { username: 1, valuationReportDisplayName: 1 } }).toArray() : [],
      parentProjectIds.length ? projectsCol.find({ _id: { $in: parentProjectIds } },
        { projection: { name: 1, deletedAt: 1 } }).toArray() : [],
      companyIds.length ? auth.companies.find({ _id: { $in: companyIds } }, { projection: { name: 1 } }).toArray() : [],
    ]);
    const userNames = new Map(users.map((user) =>
      [user._id.toString(), user.valuationReportDisplayName?.trim() || user.username]));
    const projectById = new Map(parentProjects.map((row) => [row._id.toString(), row]));
    const companyNames = new Map(companies.map((company) => [company._id.toString(), company.name]));
    const now = new Date();
    const describe = (deletedAt: Date, deletedBy: unknown, companyId: unknown) => {
      const byId = tryCoerceToObjectId(deletedBy)?.toString() ?? null;
      const companyKey = tryCoerceToObjectId(companyId)?.toString() ?? null;
      const restoreUntil = mvTrashRestoreUntil(deletedAt, ctx);
      return {
        deletedAt: deletedAt.toISOString(),
        deletedById: byId,
        deletedByName: byId ? userNames.get(byId) ?? null : null,
        deletedByMe: !!byId && byId === ctx.userId,
        companyName: companyKey ? companyNames.get(companyKey) ?? null : null,
        restoreUntil: restoreUntil.toISOString(),
        purgeAt: addArchiveYears(deletedAt, 1).toISOString(),
        canRestore: restoreUntil > now,
        canPermanentlyDelete: admin,
      };
    };

    const items = [
      ...deletedProjects.map((row) => ({
        id: row._id.toString(),
        kind: "project",
        label: row.name,
        location: null as string | null,
        count: 1,
        projectId: row._id.toString() as string | null,
        projectName: row.name as string | null,
        projectDeleted: true,
        referenceNumber: row.referenceNumber ?? null,
        displayNumber: row.displayNumber ?? null,
        ...describe(row.deletedAt!, row.deletedBy, row.companyId),
      })),
      ...entries.map((entry) => {
        const parent = entry.projectId ? projectById.get(entry.projectId.toString()) : undefined;
        return {
          id: entry._id.toString(),
          kind: entry.kind,
          label: entry.label,
          location: entry.location ?? null,
          count: entry.count ?? 1,
          projectId: entry.projectId?.toString() ?? null,
          projectName: parent?.name ?? null,
          projectDeleted: !!entry.projectId && (!parent || !!parent.deletedAt),
          referenceNumber: null as string | null,
          displayNumber: null as number | null,
          ...describe(entry.deletedAt, entry.deletedBy, entry.companyId),
        };
      }),
    ].sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));

    return {
      items,
      canSeeAll: admin,
      canPermanentlyDelete: admin,
      isSuperAdmin: ctx.isSuperAdmin,
      restoreDays: MV_TRASH_COMPANY_RESTORE_DAYS,
    };
  }

  /** استعادة عنصر من السلة إلى موضعه الأصلي (مشروعاً كان أو أي عنصر آخر). */
  async restoreTrashItem(id: string, ctx: MvAccessContext) {
    const db = await getMongoDb();
    const _id = toId(id);
    const isProject = await db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION)
      .countDocuments({ _id, deletedAt: { $type: "date" } }, { limit: 1 });
    if (isProject) {
      await this.restoreProject(id, ctx);
      return { ok: true, kind: "project", projectId: id };
    }
    const entry = await restoreMvTrashEntry(db, _id, ctx);
    if (entry.projectId) this.assetRevisionCache.delete(entry.projectId.toString());
    return { ok: true, kind: entry.kind, projectId: entry.projectId?.toString() ?? null };
  }

  /** حذف نهائي من السلة — لمدير الشركة والسوبر أدمن فقط. */
  async purgeTrashItem(id: string, ctx: MvAccessContext) {
    const db = await getMongoDb();
    const _id = toId(id);
    const isProject = await db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION)
      .countDocuments({ _id, deletedAt: { $type: "date" } }, { limit: 1 });
    if (isProject) {
      await this.permanentlyDeleteProject(id, ctx);
      return { ok: true, kind: "project" };
    }
    const entry = await purgeMvTrashEntry(db, _id, ctx);
    return { ok: true, kind: entry.kind };
  }

  async restoreProject(id: string, ctx: MvAccessContext) {
    if (!ctx.userId) throw new ForbiddenException("يجب تسجيل الدخول لاستعادة المشاريع.");
    const db = await getMongoDb();
    const _id = toId(id);
    const project = await db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION).findOne({ _id });
    if (!project || !project.deletedAt) throw new NotFoundException("المشروع المحذوف غير موجود.");
    this.assertProjectInScope(project, ctx);
    // المدير يستعيد أي مشروع في شركته؛ غيره يستعيد المشروع الذي حذفه بنفسه فقط.
    if (!isMvTrashAdmin(ctx) && project.deletedBy?.toString() !== ctx.userId) {
      throw new ForbiddenException("يمكنك استعادة المشاريع التي حذفتها أنت فقط.");
    }
    const now = new Date();
    const restoreUntil = ctx.isSuperAdmin
      ? addArchiveYears(project.deletedAt, 1)
      : addArchiveDays(project.deletedAt, PROJECT_ARCHIVE_COMPANY_RESTORE_DAYS);
    if (restoreUntil <= now) {
      throw new BadRequestException(ctx.isSuperAdmin
        ? "انتهت مهلة استعادة المشروع للسوبر أدمن (سنة واحدة)."
        : "انتهت مهلة استعادة المشروع لمدير الشركة (30 يومًا)."
      );
    }
    const restored = await db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION).updateOne(
      { _id, deletedAt: project.deletedAt, purgingAt: null },
      { $unset: { deletedAt: "", purgeAt: "", deletedBy: "", purgingAt: "" } },
    );
    if (!restored.modifiedCount) throw new BadRequestException("تعذر استعادة المشروع؛ قد تكون عملية الحذف النهائي بدأت.");
    return { ok: true };
  }

  async permanentlyDeleteProject(id: string, ctx: MvAccessContext) {
    if (!ctx.userId || (!ctx.isSuperAdmin && ctx.userRole !== "company_admin")) {
      throw new ForbiddenException("الحذف النهائي للمشاريع متاح لمدير الشركة فقط.");
    }
    const db = await getMongoDb();
    const _id = toId(id);
    const project = await db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION).findOne(
      { _id, deletedAt: { $type: "date" } },
    );
    if (!project) throw new NotFoundException("المشروع غير موجود في الأرشيف.");
    this.assertProjectInScope(project, ctx);

    const claimedAt = new Date();
    const claimed = await db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION).findOneAndUpdate(
      {
        _id,
        deletedAt: project.deletedAt,
        $or: [
          { purgingAt: null },
          { purgingAt: { $lte: new Date(claimedAt.getTime() - 60 * 60 * 1000) } },
        ],
      },
      { $set: { purgingAt: claimedAt } },
      { returnDocument: "after" },
    );
    if (!claimed) {
      throw new BadRequestException("تعذر بدء الحذف النهائي؛ قد تكون هناك عملية حذف أخرى قيد التنفيذ.");
    }

    try {
      await this.purgeProjectData(db, claimed);
      return { ok: true };
    } catch (error) {
      await db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION).updateOne(
        { _id, purgingAt: claimedAt },
        { $unset: { purgingAt: "" } },
      );
      this.logger.error(`permanent delete project ${_id}: ${error instanceof Error ? error.message : String(error)}`);
      throw new ServiceUnavailableException("تعذر حذف المشروع نهائيًا. حاول مرة أخرى.");
    }
  }

  async purgeExpiredProjects() {
    const db = await getMongoDb();
    const col = db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION);
    const now = new Date();
    const retentionCutoff = new Date(now);
    retentionCutoff.setUTCFullYear(retentionCutoff.getUTCFullYear() - 1);
    const expired = await col.find({ deletedAt: { $type: "date", $lte: retentionCutoff }, purgeAt: { $lte: now } },
      { projection: { _id: 1 } }).limit(50).toArray();
    for (const candidate of expired) {
      const claimed = await col.findOneAndUpdate(
        { _id: candidate._id, deletedAt: { $type: "date", $lte: retentionCutoff }, purgeAt: { $lte: now },
          $or: [{ purgingAt: null }, { purgingAt: { $lte: new Date(now.getTime() - 60 * 60 * 1000) } }] },
        { $set: { purgingAt: now } },
        { returnDocument: "after" },
      );
      if (!claimed) continue;
      try {
        await this.purgeProjectData(db, claimed);
      } catch (error) {
        await col.updateOne({ _id: claimed._id, purgingAt: now }, { $unset: { purgingAt: "" } });
        this.logger.error(`purge project ${claimed._id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    await purgeExpiredMvTrash(db).catch((error) =>
      this.logger.error(`trash purge: ${error instanceof Error ? error.message : String(error)}`));
  }

  private async purgeProjectData(db: Db, project: MvProjectMongoDoc) {
    const projectId = project._id;
    for (const entry of normalizeInspectorFilesArray(project.inspectorFiles)) {
      await this.deleteInspectorBlobFromStores(db, entry);
    }
    const projectAssets = await db.collection<AssetDoc>(ASSETS_COLLECTION)
      .find({ projectId }, { projection: { images: 1 } }).toArray();
    const imageKeys = new Set<string>();
    for (const asset of projectAssets) {
      for (const image of assetImageImportLeaves(asset.images)) {
        if (!image || typeof image !== "object" || image instanceof ObjectId) continue;
        const ref = image as { publicId?: unknown; url?: unknown };
        if (typeof ref.publicId === "string" && typeof ref.url === "string" &&
          ref.url === this.inspectorSpaces.publicUrlForKey(ref.publicId) &&
          this.inspectorSpaces.isAssetImageKeyOfProject(ref.publicId, projectId.toString())) imageKeys.add(ref.publicId);
      }
    }
    for (const key of imageKeys) await this.inspectorSpaces.deleteObject(key);
    // محذوفات المشروع التي ما زالت في السلة (وملفاتها المفصولة) تُتلف معه.
    await purgeMvTrashForProject(db, projectId);
    await this.deleteStoredFiles(db, { "metadata.projectId": projectId });
    for (const name of [MV_SHEETS_COLLECTION, MV_ITEMS_COLLECTION, MV_SUBPROJECTS_COLLECTION,
      "mv_attachment_uploads",
      ASSETS_COLLECTION, ASSET_IMPORTS_COLLECTION, ASSET_COLUMN_CONFIGS_COLLECTION, ASSET_AUDIT_LOGS_COLLECTION]) {
      await db.collection(name).deleteMany({ projectId });
    }
    await db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION).deleteOne({ _id: projectId, purgingAt: project.purgingAt });
  }

  /* ───────── Sub-Projects ───────── */

  async createSubProject(
    projectId: string,
    name: string,
    ctx: MvAccessContext,
    parentSubProjectId?: string,
    options?: { kind?: "folder" | "asset" },
  ) {
    const n = normalizeSubProjectName(name);
    if (!n) throw new BadRequestException("Sub-project name is required");
    const db = await getMongoDb();
    const pid = toId(projectId);
    await this.loadProjectLightForAccess(db, pid, ctx);

    const parentId =
      parentSubProjectId && parentSubProjectId.trim().length > 0
        ? toId(parentSubProjectId)
        : undefined;
    if (ctx.userRole === "inspector") {
      if (!parentId) {
        throw new ForbiddenException(
          "لا يُسمح بإنشاء مجلد في جذر المشروع لدور المفتش. استخدم المجلد المخصص لمعاينة الصور.",
        );
      }
      await this.assertInspectorAccessToFolderId(db, pid, parentId, ctx);
    }
    const photosRoot = await this.ensurePhotosRootFolder(db, pid);
    let isPicUnderPhotos = false;
    let parentIsPicAsset = false;
    if (parentId) {
      const inMv = await db.collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION).findOne({
        _id: parentId,
        projectId: pid,
      });
      if (!inMv) {
        const inItem = await db
          .collection<MvItemDoc>(MV_ITEMS_COLLECTION)
          .findOne({ _id: parentId, projectId: pid });
        if (!inItem) {
          const inPic = await db
            .collection<AssetDoc>(ASSETS_COLLECTION)
            .findOne({ _id: parentId, projectId: pid, ...MV_PHOTO_FOLDER_FILTER });
          if (!inPic) throw new NotFoundException("Parent sub-project not found");
          parentIsPicAsset = true;
        }
      }
      isPicUnderPhotos = await this.isInPhotosHoldingSubtree(db, pid, photosRoot._id, parentId);
    }

    if (parentIsPicAsset) {
      throw new BadRequestException("لا يمكن إنشاء مجلدات أو أصول داخل أصل. الأصل يحتوي صوراً فقط.");
    }

    if (isPicUnderPhotos && parentId && options?.kind === "folder") {
      const duplicateAsset = await db.collection<AssetDoc>(ASSETS_COLLECTION).findOne({
        projectId: pid,
        parent: parentId,
        name: n,
        ...MV_PHOTO_FOLDER_FILTER,
      });
      if (duplicateAsset) {
        throw new BadRequestException("يوجد أصل بنفس الاسم داخل هذا المكان.");
      }
      const { created, existing } = await this.upsertItemsFolders(db, pid, [n], parentId, undefined);
      const target = created[0] ?? existing[0];
      if (!target) throw new BadRequestException("تعذر إنشاء المجلد.");
      return {
        ...serializeMvSubProject(target as MvSubProjectMongoDoc, {
          _id: target._id,
          projectId: pid,
        }),
        picAsset: null,
      };
    }

    if (isPicUnderPhotos && parentId && options?.kind !== "folder") {
      const existingAsset = await db.collection<AssetDoc>(ASSETS_COLLECTION).findOne({
        projectId: pid,
        parent: parentId,
        name: n,
        ...MV_PHOTO_FOLDER_FILTER,
      });
      if (existingAsset) {
        const tCreated =
          existingAsset.createdAt ?? existingAsset.importedAt ?? existingAsset.updatedAt;
        return {
          _id: existingAsset._id.toString(),
          projectId: existingAsset.projectId.toString(),
          parent: existingAsset.parent!.toString(),
          name: existingAsset.name ?? "",
          createdAt:
            tCreated instanceof Date && !Number.isNaN(tCreated.getTime())
              ? tCreated.toISOString()
              : existingAsset.updatedAt.toISOString(),
          updatedAt: existingAsset.updatedAt.toISOString(),
          picAsset: serializePicAsset(existingAsset as PicAssetMongoDoc),
        };
      }
      const duplicateFolder =
        (await db.collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION).findOne({
          projectId: pid,
          name: n,
          $or: [{ parent: parentId }, { parentSubProjectId: parentId }],
        })) ??
        (await db.collection<MvItemDoc>(MV_ITEMS_COLLECTION).findOne({
          projectId: pid,
          name: n,
          $or: [{ parent: parentId }, { parentSubProjectId: parentId }],
        }));
      if (duplicateFolder) {
        throw new BadRequestException("يوجد مجلد بنفس الاسم داخل هذا المكان.");
      }
      const createdBy = tryParseObjectId(ctx.userId ?? undefined) ?? null;
      const { created, existing } = await this.upsertPicAssetFoldersOnly(
        db,
        pid,
        parentId,
        [n],
        createdBy,
      );
      const target = created[0] ?? existing[0];
      if (!target) throw new BadRequestException("تعذّر إنشاء مجلد أصل الصور.");
      const tCreated = target.createdAt ?? target.importedAt ?? target.updatedAt;
      return {
        _id: target._id.toString(),
        projectId: target.projectId.toString(),
        parent: target.parent!.toString(),
        name: target.name ?? "",
        createdAt:
          tCreated instanceof Date && !Number.isNaN(tCreated.getTime())
            ? tCreated.toISOString()
            : target.updatedAt.toISOString(),
        updatedAt: target.updatedAt.toISOString(),
        picAsset: serializePicAsset(target),
      };
    }

    const { created, existing } = await this.upsertSubProjects(db, pid, [n], parentId, undefined);
    const target = created[0] ?? existing[0];
    if (!target) throw new BadRequestException("Sub-project could not be created");

    const fresh = await db
      .collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION)
      .findOne({ _id: target._id, projectId: pid });
    if (!fresh) throw new NotFoundException("Sub-project not found");
    const pFolderA = getParentIdFromDoc(fresh as MvSubProjectMongoDoc);
    const picA =
      pFolderA != null
        ? await db.collection<AssetDoc>(ASSETS_COLLECTION).findOne({
            projectId: pid,
            parent: pFolderA,
            name: fresh.name,
            ...MV_PHOTO_FOLDER_FILTER,
          })
        : null;
    const idFb = { _id: fresh._id, projectId: pid };
    return {
      ...serializeMvSubProject(fresh as MvSubProjectMongoDoc, idFb),
      picAsset: picA
        ? serializePicAsset(picA as PicAssetMongoDoc, {
            _id: (picA as { _id?: ObjectId | null })._id ?? fresh._id,
            projectId: (picA as { projectId?: ObjectId | null }).projectId ?? pid,
          })
        : null,
    };
  }

  async listSubProjectDetails(projectId: string, rawIds: string[], ctx: MvAccessContext) {
    const db = await getMongoDb();
    const pid = toId(projectId);
    await this.loadProjectLightForAccess(db, pid, ctx);

    const ids = Array.from(new Set(rawIds))
      .filter((id) => ObjectId.isValid(id))
      .slice(0, 50)
      .map((id) => new ObjectId(id));
    if (ids.length === 0) return { items: [] };

    let subRows: MvSubProjectMongoDoc[];
    let itemRows: MvSubProjectMongoDoc[];
    let picOnlyRows: AssetDoc[];
    let inspectorPicSnapshot: AssetDoc[] | null = null;

    if (ctx.userRole === "inspector") {
      // حساب الصلاحيات مرة واحدة للدفعة بدل إعادة قراءة شجرة المشروع لكل معرّف.
      const [allSubRows, allItemRows, allPicRows] = await Promise.all([
        db
          .collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION)
          .find({ projectId: pid })
          .toArray(),
        db
          .collection<MvItemDoc>(MV_ITEMS_COLLECTION)
          .find({ projectId: pid })
          .toArray(),
        db
          .collection<AssetDoc>(ASSETS_COLLECTION)
          .find({ projectId: pid, ...MV_PHOTO_FOLDER_FILTER })
          .toArray(),
      ]);
      const allowed = this.inspectorAllowedFolderIds(allSubRows, allItemRows, allPicRows);
      if (ids.some((sid) => !allowed.has(sid.toString()))) {
        throw new NotFoundException("Sub-project not found");
      }
      const requested = new Set(ids.map((sid) => sid.toString()));
      subRows = allSubRows.filter((row) => requested.has(row._id.toString()));
      itemRows = allItemRows.filter((row) => requested.has(row._id.toString()));
      picOnlyRows = allPicRows.filter((row) => requested.has(row._id.toString()));
      inspectorPicSnapshot = allPicRows;
    } else {
      [subRows, itemRows, picOnlyRows] = await Promise.all([
        db
          .collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION)
          .find({ projectId: pid, _id: { $in: ids } })
          .toArray(),
        db
          .collection<MvItemDoc>(MV_ITEMS_COLLECTION)
          .find({ projectId: pid, _id: { $in: ids } })
          .toArray(),
        db
          .collection<AssetDoc>(ASSETS_COLLECTION)
          .find({ projectId: pid, _id: { $in: ids }, ...MV_PHOTO_FOLDER_FILTER })
          .toArray(),
      ]);
    }

    const baseById = new Map<string, MvSubProjectMongoDoc>();
    for (const row of itemRows) baseById.set(row._id.toString(), row as MvSubProjectMongoDoc);
    for (const row of subRows) baseById.set(row._id.toString(), row as MvSubProjectMongoDoc);

    const pairClauses: Record<string, unknown>[] = [];
    for (const row of baseById.values()) {
      const parent = getParentIdFromDoc(row);
      if (parent && row.name) {
        pairClauses.push({
          parent,
          $or: [
            { lable: row.name },
            { lable: null, name: row.name },
            { lable: { $exists: false }, name: row.name },
          ],
        });
      }
    }
    const pairKey = (parent: unknown, name: unknown) => `${String(parent ?? "")}\u0000${String(name ?? "")}`;
    const requestedPairKeys = new Set(
      Array.from(baseById.values()).map((row) => pairKey(getParentIdFromDoc(row), row.name)),
    );
    const pairedPics = pairClauses.length > 0
      ? inspectorPicSnapshot
        ? inspectorPicSnapshot.filter((pic) => requestedPairKeys.has(pairKey(pic.parent, picAssetLabel(pic))))
        : await db
            .collection<AssetDoc>(ASSETS_COLLECTION)
            .find({
              projectId: pid,
              ...MV_PHOTO_FOLDER_FILTER,
              $or: pairClauses,
            } as Filter<AssetDoc>)
            .toArray()
      : [];
    const picByPair = new Map(
      pairedPics.map((pic) => [pairKey(pic.parent, picAssetLabel(pic)), pic as PicAssetMongoDoc]),
    );
    const picOnlyById = new Map(
      picOnlyRows.map((pic) => [pic._id.toString(), pic as PicAssetMongoDoc]),
    );

    const items: Record<string, unknown>[] = [];
    for (const sid of ids) {
      const key = sid.toString();
      const base = baseById.get(key);
      if (base) {
        const parent = getParentIdFromDoc(base);
        const pic = parent ? picByPair.get(pairKey(parent, base.name)) ?? null : null;
        const fallback = { _id: sid, projectId: pid };
        items.push({
          ...serializeMvSubProject(base, fallback),
          picAsset: pic ? serializePicAsset(pic, fallback) : null,
        });
        continue;
      }

      const picOnly = picOnlyById.get(key);
      if (!picOnly) continue;
      const created = picOnly.createdAt ?? picOnly.importedAt ?? picOnly.updatedAt;
      items.push({
        _id: picOnly._id.toString(),
        projectId: picOnly.projectId?.toString?.() ?? pid.toString(),
        parent: picOnly.parent != null ? String(picOnly.parent) : "",
        name: picAssetDisplayName(picOnly),
        createdAt:
          created instanceof Date && !Number.isNaN(created.getTime())
            ? created.toISOString()
            : mvProjectDateToIso(picOnly.updatedAt),
        updatedAt: mvProjectDateToIso(picOnly.updatedAt),
        picAsset: serializePicAsset(picOnly, { _id: sid, projectId: pid }),
      });
    }

    return { items };
  }

  /**
   * يحمّل صورة لوحة البيانات لأصل لقراءتها آليًا. يُقبل الطلب فقط إذا كانت الصورة
   * هي المعيّنة «صورة لوحة البيانات» للأصل (‎valuation.media.plate‎) وضمن صوره.
   */
  /**
   * صورة لوحة البيانات لقراءتها. تكفي أن تكون من صور الأصل نفسه (لا يُشترط أن يكون تعيينها كلوحة قد حُفظ بعد)
   * فتبدأ القراءة مع حفظ التعيين لا بعده. ‎`provided`‎: نسخة مصغّرة جهّزها المتصفح من الصورة المعروضة،
   * تُغني عن تنزيل الأصل الكامل من التخزين.
   */
  async loadAssetNameplateImage(
    projectId: string,
    subId: string,
    ctx: MvAccessContext,
    key: unknown,
    provided?: Buffer | null,
  ): Promise<{ key: string; buffer: Buffer }> {
    const wanted = typeof key === "string" ? key.trim() : "";
    if (!wanted) throw new BadRequestException("حدد صورة لوحة البيانات أولًا.");
    const row = await this.getSubProject(projectId, subId, ctx);
    const pic = (row as { picAsset?: { images?: unknown[]; valuation?: unknown } | null }).picAsset;
    if (!pic) throw new NotFoundException("الأصل غير موجود.");
    const image = (pic.images ?? []).find((item) => {
      const im = item as { fileId?: string; _id?: string; url?: string };
      return (im.fileId || im._id || im.url) === wanted;
    }) as { fileId?: string; url?: string } | undefined;
    if (!image) throw new BadRequestException("صورة لوحة البيانات لم تعد ضمن صور الأصل.");
    if (provided && provided.length > 0) {
      if (provided.length > 12 * 1024 * 1024) throw new BadRequestException("صورة اللوحة كبيرة جدًا للقراءة.");
      return { key: wanted, buffer: provided };
    }
    const MAX = 25 * 1024 * 1024;
    if (image.fileId) {
      const download = await this.getProjectFileDownload(projectId, image.fileId, ctx);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of download.stream as AsyncIterable<Buffer | Uint8Array>) {
        size += chunk.length;
        if (size > MAX) throw new BadRequestException("صورة اللوحة كبيرة جدًا للقراءة.");
        chunks.push(Buffer.from(chunk));
      }
      return { key: wanted, buffer: Buffer.concat(chunks) };
    }
    const url = String(image.url ?? "");
    if (!/^https?:\/\//i.test(url)) throw new BadRequestException("رابط صورة اللوحة غير صالح.");
    const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw new BadRequestException("تعذّر تحميل صورة اللوحة.");
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX) throw new BadRequestException("صورة اللوحة كبيرة جدًا للقراءة.");
    return { key: wanted, buffer };
  }

  /** ملف ملاحظة صوتية من ملاحظات الأصل (المفتاح: ‎fileId‎ أو ‎_id‎ أو الرابط كما تعرضه الواجهة). */
  async loadAssetVoiceNote(
    projectId: string,
    subId: string,
    ctx: MvAccessContext,
    key: unknown,
    maxBytes: number,
  ): Promise<{ key: string; buffer: Buffer; mimeType: string | null }> {
    const wanted = typeof key === "string" ? key.trim() : "";
    if (!wanted) throw new BadRequestException("حدد المقطع الصوتي أولًا.");
    const row = await this.getSubProject(projectId, subId, ctx);
    const pic = (row as { picAsset?: { voiceNotes?: unknown[] } | null }).picAsset;
    if (!pic) throw new NotFoundException("الأصل غير موجود.");
    const note = (pic.voiceNotes ?? []).find((item) => {
      const v = item as { fileId?: string; _id?: string; url?: string };
      return v.fileId === wanted || (!v.fileId && (v._id || v.url) === wanted);
    }) as { fileId?: string; url?: string } | undefined;
    if (!note) throw new BadRequestException("المقطع الصوتي لم يعد ضمن ملاحظات الأصل.");
    const tooBig = () => new BadRequestException("المقطع الصوتي كبير جدًا للتحويل إلى نص.");
    if (note.fileId) {
      const download = await this.getProjectFileDownload(projectId, note.fileId, ctx);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of download.stream as AsyncIterable<Buffer | Uint8Array>) {
        size += chunk.length;
        if (size > maxBytes) throw tooBig();
        chunks.push(Buffer.from(chunk));
      }
      return { key: wanted, buffer: Buffer.concat(chunks), mimeType: download.file.mimeType || null };
    }
    const url = String(note.url ?? "");
    if (!/^https?:\/\//i.test(url)) throw new BadRequestException("رابط المقطع الصوتي غير صالح.");
    const response = await fetch(url, { signal: AbortSignal.timeout(45_000) });
    if (!response.ok) throw new BadRequestException("تعذّر تحميل المقطع الصوتي.");
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > maxBytes) throw tooBig();
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) throw tooBig();
    return { key: wanted, buffer, mimeType: response.headers.get("content-type") };
  }

  async getSubProject(projectId: string, subId: string, ctx: MvAccessContext) {
    const db = await getMongoDb();
    const pid = toId(projectId);
    await this.loadProjectLightForAccess(db, pid, ctx);
    const sid = toId(subId);
    if (ctx.userRole === "inspector") {
      await this.assertInspectorAccessToFolderId(db, pid, sid, ctx);
    }
    const sub = await db
      .collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION)
      .findOne({ _id: sid, projectId: pid });
    if (sub) {
      const pFolderG = getParentIdFromDoc(sub as MvSubProjectMongoDoc);
      const pic =
        pFolderG != null
          ? await db.collection<AssetDoc>(ASSETS_COLLECTION).findOne({
              projectId: pid,
              parent: pFolderG,
              ...MV_PHOTO_FOLDER_FILTER,
              ...picAssetLabelFilter(sub.name),
            })
          : null;
      const idFb = { _id: sid, projectId: pid };
      return {
        ...serializeMvSubProject(sub as MvSubProjectMongoDoc, idFb),
        picAsset: pic ? serializePicAsset(pic as PicAssetMongoDoc, idFb) : null,
      };
    }
    const itemSub = await db
      .collection<MvItemDoc>(MV_ITEMS_COLLECTION)
      .findOne({ _id: sid, projectId: pid });
    if (itemSub) {
      const pFolderG = getParentIdFromDoc(itemSub as MvSubProjectMongoDoc);
      const pic =
        pFolderG != null
          ? await db.collection<AssetDoc>(ASSETS_COLLECTION).findOne({
              projectId: pid,
              parent: pFolderG,
              ...MV_PHOTO_FOLDER_FILTER,
              ...picAssetLabelFilter(itemSub.name),
            })
          : null;
      const idFb = { _id: sid, projectId: pid };
      return {
        ...serializeMvSubProject(itemSub as MvSubProjectMongoDoc, idFb),
        picAsset: pic ? serializePicAsset(pic as PicAssetMongoDoc, idFb) : null,
      };
    }
    const picOnlyRaw = (await db
      .collection<AssetDoc>(ASSETS_COLLECTION)
      .findOne({ _id: sid, projectId: pid, ...MV_PHOTO_FOLDER_FILTER })) as PicAssetMongoDoc | null;
    if (!picOnlyRaw) throw new NotFoundException("Sub-project not found");
    /** بعض السجلات القديمة قد تفتقد ‎_id‎ أو ‎projectId‎ على مستند الأصل — نستخدم معرفات الطلب. */
    const picOnly = {
      ...picOnlyRaw,
      _id: picOnlyRaw._id ?? sid,
      projectId: picOnlyRaw.projectId ?? pid,
    } as PicAssetMongoDoc;
    const poCreated = picOnly.createdAt ?? picOnly.importedAt ?? picOnly.updatedAt;
    const parentId = picOnly.parent != null ? String(picOnly.parent) : "";
    return {
      _id: picOnly._id.toString(),
      projectId: picOnly.projectId.toString(),
      parent: parentId,
        name: picAssetDisplayName(picOnly),
      createdAt:
        poCreated instanceof Date && !Number.isNaN(poCreated.getTime())
          ? poCreated.toISOString()
          : mvProjectDateToIso(picOnly.updatedAt),
      updatedAt: mvProjectDateToIso(picOnly.updatedAt),
      picAsset: serializePicAsset(picOnly),
    };
  }

  private async assertNoPhotoNodeNameConflict(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    projectId: ObjectId,
    parentId: ObjectId,
    name: string,
    excludeIds: ObjectId[],
  ) {
    const exclude = excludeIds.length > 0 ? { $nin: excludeIds } : undefined;
    const idClause = exclude ? { _id: exclude } : {};
    const parentClause = {
      $or: [
        { parent: parentId },
        { parentSubProjectId: parentId } as Record<string, unknown>,
      ],
    };
    const [item, sub, pic] = await Promise.all([
      db.collection<MvItemDoc>(MV_ITEMS_COLLECTION).findOne({
        projectId,
        name,
        ...idClause,
        ...parentClause,
      }),
      db.collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION).findOne({
        projectId,
        name,
        ...idClause,
        ...parentClause,
      }),
      db.collection<AssetDoc>(ASSETS_COLLECTION).findOne({
        projectId,
        parent: parentId,
        ...idClause,
        ...MV_PHOTO_FOLDER_FILTER,
        ...picAssetLabelFilter(name),
      }),
    ]);
    if (item || sub || pic) {
      throw new BadRequestException("يوجد مجلد أو أصل بنفس الاسم داخل هذا المكان.");
    }
  }

  private async resolvePhotoNodeTargetParent(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    projectId: ObjectId,
    photosRootId: ObjectId,
    rawTarget: unknown,
  ): Promise<ObjectId> {
    if (
      rawTarget === undefined ||
      rawTarget === null ||
      String(rawTarget).trim() === "" ||
      String(rawTarget).trim() === "__pv_root__"
    ) {
      return photosRootId;
    }

    const target = toId(String(rawTarget).trim());
    if (target.equals(photosRootId)) return target;

    const [targetItem, targetSub, targetPic] = await Promise.all([
      db.collection<MvItemDoc>(MV_ITEMS_COLLECTION).findOne({ _id: target, projectId }),
      db.collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION).findOne({ _id: target, projectId }),
      db.collection<AssetDoc>(ASSETS_COLLECTION).findOne({
        _id: target,
        projectId,
        ...MV_PHOTO_FOLDER_FILTER,
      }),
    ]);
    if (targetPic) {
      throw new BadRequestException("لا يمكن نقل مجلد أو أصل داخل أصل آخر. اختر الجذر أو مجلداً عادياً.");
    }
    if (!targetItem && !targetSub) {
      throw new NotFoundException("Target folder not found");
    }
    const underPhotos = await this.isInPhotosHoldingSubtree(db, projectId, photosRootId, target);
    if (!underPhotos) {
      throw new BadRequestException("المكان المستهدف يجب أن يكون داخل صور الأصول.");
    }
    return target;
  }

  private async refreshPicAssetFileFolderMetadata(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    projectId: ObjectId,
    picAssetId: ObjectId,
    folderName: string,
  ) {
    const col = db.collection<{
      _id: ObjectId;
      filename?: string;
      metadata?: MvStoredFileMetadata;
    }>(MV_FILES_FILES_COLLECTION);
    const files = await col
      .find({
        "metadata.projectId": projectId,
        "metadata.scope": "asset-images",
        "metadata.picAssetId": picAssetId,
      })
      .sort({ "metadata.displayOrder": 1, uploadDate: 1, _id: 1 } as never)
      .toArray();
    if (files.length === 0) return;

    const now = new Date();
    const folderPathNorm = normalizeMvAssetFolderPath(folderName || "asset");
    for (const file of files) {
      const rawPath = String(
        file.metadata?.relativePath ||
          file.metadata?.originalFileName ||
          file.filename ||
          "image",
      ).replace(/\\/g, "/");
      const preferredBasename = sanitizeUploadedFileName(rawPath.split("/").pop() || "image");
      const unique = await this.uniqueRelativePathForAssetImageFolder(db, projectId, file._id, {
        folderPathNorm,
        preferredBasename,
      });
      await col.updateOne(
        { _id: file._id, "metadata.projectId": projectId, "metadata.scope": "asset-images" },
        {
          $set: {
            "metadata.relativePath": unique.relativePath,
            "metadata.folderPath": unique.folderPath,
            "metadata.updatedAt": now,
          },
        },
      );
    }
  }

  private async patchPhotoNodeMeta(
    projectId: string,
    subId: string,
    ctx: MvAccessContext,
    body: {
      name?: unknown;
      parent?: unknown;
      parentSubProjectId?: unknown;
      targetParentId?: unknown;
    },
  ) {
    const db = await getMongoDb();
    const pid = toId(projectId);
    const sid = toId(subId);
    await this.loadProjectLightForAccess(db, pid, ctx);
    if (ctx.userRole === "inspector") {
      await this.assertInspectorAccessToFolderId(db, pid, sid, ctx);
    }

    const photosRoot = await this.ensurePhotosRootFolder(db, pid);
    if (sid.equals(photosRoot._id)) {
      throw new BadRequestException("لا يمكن تعديل مجلد صور الأصول الرئيسي.");
    }

    const sp = db.collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION);
    const it = db.collection<MvItemDoc>(MV_ITEMS_COLLECTION);
    const pa = db.collection<AssetDoc>(ASSETS_COLLECTION);
    const pic = (await pa.findOne({
      _id: sid,
      projectId: pid,
      ...MV_PHOTO_FOLDER_FILTER,
    })) as PicAssetMongoDoc | null;
    const item = pic ? null : await it.findOne({ _id: sid, projectId: pid });
    const sub = pic || item ? null : await sp.findOne({ _id: sid, projectId: pid });
    const node = pic ?? item ?? sub;
    if (!node) throw new NotFoundException("Sub-project not found");

    const hasName = Object.prototype.hasOwnProperty.call(body, "name");
    const hasParent =
      Object.prototype.hasOwnProperty.call(body, "targetParentId") ||
      Object.prototype.hasOwnProperty.call(body, "parent") ||
      Object.prototype.hasOwnProperty.call(body, "parentSubProjectId");
    if (!hasName && !hasParent) {
      return this.getSubProject(projectId, subId, ctx);
    }

    const currentParent = pic
      ? ((pic as { parent?: ObjectId | null }).parent ?? null)
      : getParentIdFromDoc(node as MvSubProjectMongoDoc) ?? null;
    if (!currentParent) {
      throw new BadRequestException("لا يمكن نقل هذا العنصر من جذر المشروع. استخدم عناصر صور الأصول فقط.");
    }
    const sourceUnderPhotos = currentParent.equals(photosRoot._id)
      ? true
      : await this.isInPhotosHoldingSubtree(db, pid, photosRoot._id, sid);
    if (!sourceUnderPhotos) {
      throw new BadRequestException("هذا العنصر ليس داخل صور الأصول.");
    }

    const nextName = hasName
      ? normalizeSubProjectName(String(body.name ?? ""))
      : normalizeSubProjectName(pic ? picAssetDisplayName(pic) : node.name);
    if (!nextName) throw new BadRequestException("اسم المجلد أو الأصل مطلوب.");

    const rawParent =
      Object.prototype.hasOwnProperty.call(body, "targetParentId")
        ? body.targetParentId
        : Object.prototype.hasOwnProperty.call(body, "parent")
          ? body.parent
          : body.parentSubProjectId;
    const nextParent = hasParent
      ? await this.resolvePhotoNodeTargetParent(db, pid, photosRoot._id, rawParent)
      : currentParent;

    if (nextParent.equals(sid)) {
      throw new BadRequestException("لا يمكن نقل العنصر داخل نفسه.");
    }
    if (!pic) {
      const descendants = await this.collectDescendantSubProjectIds(db, pid, sid);
      if (descendants.some((id) => id.equals(nextParent))) {
        throw new BadRequestException("لا يمكن نقل مجلد داخل أحد مجلداته الفرعية.");
      }
    }
    if (ctx.userRole === "inspector") {
      await this.assertInspectorAccessToFolderId(db, pid, nextParent, ctx);
    }

    const tiedPic =
      !pic && currentParent
        ? ((await pa.findOne({
            projectId: pid,
            parent: currentParent,
            ...MV_PHOTO_FOLDER_FILTER,
            ...picAssetLabelFilter(picAssetLabel(node)),
          })) as PicAssetMongoDoc | null)
        : null;
    const excludeIds = [sid];
    if (tiedPic?._id) excludeIds.push(tiedPic._id);
    await this.assertNoPhotoNodeNameConflict(db, pid, nextParent, nextName, excludeIds);

    const now = new Date();
    if (pic) {
      const updated = (await pa.findOneAndUpdate(
        { _id: sid, projectId: pid, ...MV_PHOTO_FOLDER_FILTER },
        { $set: { name: nextName, ...picAssetLableFreezePatch(pic), parent: nextParent, updatedAt: now } },
        { returnDocument: "after" },
      )) as PicAssetMongoDoc | null;
      if (!updated) throw new NotFoundException("Sub-project not found");
      if (hasName) {
        await this.refreshPicAssetFileFolderMetadata(db, pid, sid, nextName);
      }
    } else if (item) {
      await it.updateOne(
        { _id: sid, projectId: pid },
        {
          $set: { name: nextName, parent: nextParent, updatedAt: now },
          $unset: { parentSubProjectId: "" },
        },
      );
    } else {
      await sp.updateOne(
        { _id: sid, projectId: pid },
        {
          $set: { name: nextName, parent: nextParent, updatedAt: now },
          $unset: { parentSubProjectId: "" },
        },
      );
    }

    if (tiedPic?._id) {
      await pa.updateOne(
        { _id: tiedPic._id, projectId: pid, ...MV_PHOTO_FOLDER_FILTER },
        { $set: { name: nextName, ...picAssetLableFreezePatch(tiedPic), parent: nextParent, updatedAt: now } },
      );
      if (hasName) {
        await this.refreshPicAssetFileFolderMetadata(db, pid, tiedPic._id, nextName);
      }
    }

    return this.getSubProject(projectId, subId, ctx);
  }

  async patchSubProject(
    projectId: string,
    subId: string,
    ctx: MvAccessContext,
    body:
      | (PicAssetPatch & {
          name?: unknown;
          parent?: unknown;
          parentSubProjectId?: unknown;
          targetParentId?: unknown;
        })
      | null
      | undefined,
  ) {
    const hasNodePatch =
      !!body &&
      (Object.prototype.hasOwnProperty.call(body, "name") ||
        Object.prototype.hasOwnProperty.call(body, "parent") ||
        Object.prototype.hasOwnProperty.call(body, "parentSubProjectId") ||
        Object.prototype.hasOwnProperty.call(body, "targetParentId"));
    const hasPicPatch =
      !!body &&
      [
        "writtenDescription",
        "condition",
        "notes",
        "assetType",
        "subAssetType",
        "quantity",
        "brand",
        "code",
        "model",
        "manufactureYear",
        "kilometersDriven",
        "isPresent",
        "isDone",
        "assetDescription",
        "asset_location",
        "employer",
        "category",
        "type",
        "images",
        "imageReportSelections",
        "voiceNotes",
        "valuation",
      ].some((key) => Object.prototype.hasOwnProperty.call(body, key));
    if (hasNodePatch && !hasPicPatch) {
      return this.patchPhotoNodeMeta(projectId, subId, ctx, body);
    }

    const db = await getMongoDb();
    const pid = toId(projectId);
    const project = await this.loadProjectForAccess(db, pid, ctx);
    const sid = toId(subId);
    if (ctx.userRole === "inspector") {
      await this.assertInspectorAccessToFolderId(db, pid, sid, ctx);
    }

    const pa = db.collection<AssetDoc>(ASSETS_COLLECTION);
    const sp = db.collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION);
    /** يُحفَظ لإرجاع الـ API دون ‎find‎ إضافي على ‎mv_subprojects‎ */
    let folderMeta: MvSubProjectMongoDoc | MvItemDoc | null = null;
    let pic = await pa.findOne({ _id: sid, projectId: pid, ...MV_PHOTO_FOLDER_FILTER });
    if (!pic) {
      const sub =
        (await sp.findOne({ _id: sid, projectId: pid })) ??
        (await db.collection<MvItemDoc>(MV_ITEMS_COLLECTION).findOne({ _id: sid, projectId: pid }));
      if (!sub) throw new NotFoundException("Sub-project not found");
      folderMeta = sub;
      const pFolder = getParentIdFromDoc(sub);
      if (pFolder == null) {
        throw new BadRequestException("لا تتوفر بيانات أصل صور لمجلدات جذر المشروع.");
      }
      pic =
        (await pa.findOne({
          projectId: pid,
          parent: pFolder,
          ...MV_PHOTO_FOLDER_FILTER,
          ...picAssetLabelFilter(sub.name),
        })) ?? null;
      if (!pic) {
        const now0 = new Date();
        const insr = await pa.insertOne(
          await buildPicAssetDocument(
            db,
            pid,
            pFolder,
            sub.name,
            now0,
            tryParseObjectId(ctx.userId ?? undefined) ?? null,
          ),
        );
        pic = await pa.findOne({ _id: insr.insertedId!, ...MV_PHOTO_FOLDER_FILTER });
      }
    }
    if (!pic) throw new NotFoundException("photo folder asset not found");

    const b = body ?? {};
    const $set: Record<string, unknown> = {};
    const now = new Date();

    if (b.writtenDescription !== undefined) {
      if (b.writtenDescription !== null && typeof b.writtenDescription !== "string") {
        throw new BadRequestException("writtenDescription must be a string or null");
      }
      $set.writtenDescription = b.writtenDescription;
    }
    if (b.condition !== undefined) {
      if (b.condition !== null && typeof b.condition !== "string") {
        throw new BadRequestException("condition must be a string or null");
      }
      $set.condition = b.condition;
    }
    if (b.notes !== undefined) {
      if (b.notes !== null && typeof b.notes !== "string") {
        throw new BadRequestException("notes must be a string or null");
      }
      const notesText = b.notes === null ? "" : b.notes.trim();
      $set.notes = notesText;
      $set.hasNotes = notesText.length > 0;
    }
    if (Object.prototype.hasOwnProperty.call(b, "name") && (b as { name?: unknown }).name !== undefined) {
      const nextName = normalizeSubProjectName(String((b as { name?: unknown }).name ?? ""));
      if (!nextName) throw new BadRequestException("اسم المجلد أو الأصل مطلوب.");
      $set.name = nextName;
      Object.assign($set, picAssetLableFreezePatch(pic));
    }
    if (b.assetType !== undefined) {
      if (typeof b.assetType !== "string" || !ASSET_TYPE_SET.has(b.assetType)) {
        throw new BadRequestException("Invalid assetType");
      }
      $set.assetType = b.assetType as AssetType;
    }
    if (b.subAssetType !== undefined) {
      if (b.subAssetType !== null && typeof b.subAssetType !== "string") {
        throw new BadRequestException("subAssetType must be a string or null");
      }
      const subText = b.subAssetType === null ? "" : b.subAssetType.trim();
      $set.subAssetType = subText || null;
    }
    if (b.quantity !== undefined) {
      if (b.quantity !== null && typeof b.quantity !== "string" && typeof b.quantity !== "number") {
        throw new BadRequestException("quantity must be a number, string, or null");
      }
      const q = coerceNumberishField(b.quantity);
      $set.quantity = q;
    }
    for (const key of ["brand", "code", "model"] as const) {
      if (b[key] !== undefined) {
        const v = b[key];
        if (v !== null && typeof v !== "string") {
          throw new BadRequestException(`${key} must be a string or null`);
        }
        $set[key] = v;
      }
    }
    if (b.manufactureYear !== undefined) {
      if (
        b.manufactureYear !== null &&
        typeof b.manufactureYear !== "number" &&
        typeof b.manufactureYear !== "string"
      ) {
        throw new BadRequestException("manufactureYear must be a finite number, string, or null");
      }
      $set.manufactureYear = coerceNumberishField(b.manufactureYear);
    }
    if (b.kilometersDriven !== undefined) {
      if (
        b.kilometersDriven !== null &&
        typeof b.kilometersDriven !== "number" &&
        typeof b.kilometersDriven !== "string"
      ) {
        throw new BadRequestException("kilometersDriven must be a finite number, string, or null");
      }
      $set.kilometersDriven = coerceNumberishField(b.kilometersDriven);
    }
    if (b.isPresent !== undefined) {
      if (typeof b.isPresent !== "boolean") {
        throw new BadRequestException("isPresent must be a boolean");
      }
      $set.isPresent = b.isPresent;
    }
    if (b.isDone !== undefined) {
      if (typeof b.isDone !== "boolean") {
        throw new BadRequestException("isDone must be a boolean");
      }
      $set.isDone = b.isDone;
    }
    if (b.assetDescription !== undefined) {
      const parsed = sanitizePicAssetDescriptionPatch(b.assetDescription);
      $set.asset_description = parsed;
      $set.category = parsed?.category ?? null;
      $set.type = parsed?.type ?? null;
    }
    if (b.category !== undefined || b.type !== undefined) {
      const merged = mergePicAssetDescriptionFields(pic, {
        category: b.category !== undefined ? serializePicAssetPlainText(b.category) : undefined,
        type: b.type !== undefined ? serializePicAssetPlainText(b.type) : undefined,
      });
      $set.category = merged.category;
      $set.type = merged.type;
      $set.asset_description = merged.asset_description;
      $set.assetDescription = merged.asset_description;
    }
    if (b.asset_location !== undefined) {
      const location = sanitizePicAssetLocationPatch(b.asset_location);
      $set.asset_location = location;
    }
    if (b.employer !== undefined) {
      const employer = sanitizeEmployerValue(b.employer);
      $set.employer = employer;
    }
    let validMediaNoop = false;
    if (b.images !== undefined) {
      const nextImages = normalizePicAssetMediaArrayForPatch(b.images as unknown, "images");
      await this.assertProjectMediaKeys(db, pid, pic.images, nextImages);
      const reconciled = reconcileCategorizedPicAssetImagesPatch(pic.images, nextImages);
      if (reconciled) {
        validMediaNoop = true;
        if (reconciled.changed) $set.images = reconciled.next as never;
      } else if (isPicAssetCategorizedImagesObject(pic.images) && Array.isArray(nextImages)) {
        throw new BadRequestException(
          "Categorized asset images cannot be replaced with a flattened array",
        );
      } else {
        $set.images = nextImages as never;
      }
    }
    if (b.imageReportSelections !== undefined) {
      const selections = parsePicAssetImageReportSelections(b.imageReportSelections);
      const baseImages = $set.images ?? pic.images;
      const applied = applyPicAssetImageReportSelections(baseImages, selections);
      if (applied.matched === 0) {
        throw new BadRequestException("Selected images no longer exist in this asset. Refresh the image selection.");
      }
      validMediaNoop = true;
      if (applied.changed) $set.images = applied.next as never;
    }
    let $pullImages: Record<string, unknown> | null = null;
    let removedImagesNext: unknown;
    if (b.removeImages !== undefined && b.images === undefined) {
      const keys = new Set(
        (Array.isArray(b.removeImages) ? b.removeImages : [])
          .filter((key): key is string => typeof key === "string" && key.trim().length > 0 && key.length <= 2048)
          .slice(0, 1000),
      );
      if (!keys.size) throw new BadRequestException("removeImages مطلوب.");
      removedImagesNext = imagesWithoutKeys(pic.images, keys);
      if (stableJson(removedImagesNext) === stableJson(pic.images ?? null)) {
        validMediaNoop = true; // حُذفت سابقًا (من تبويب آخر مثلًا)
      } else {
        $pullImages = pullImagesByKeys(pic.images, keys);
        // بيانات قديمة بعناصر نصية: الاستبدال الكامل كما كان
        if (!$pullImages) $set.images = removedImagesNext as never;
      }
    }
    if (b.voiceNotes !== undefined) {
      $set.voiceNotes = normalizePicAssetMediaArrayForPatch(
        b.voiceNotes as unknown,
        "voiceNotes",
      ) as never;
      await this.assertProjectMediaKeys(db, pid, pic.voiceNotes, $set.voiceNotes);
    }
    let $unsetValuation: string[] = [];
    if (b.valuation !== undefined) {
      const nextValuation = sanitizeOpaqueJsonObjectForPersist(
        b.valuation,
        "valuation",
        MV_ASSET_VALUATION_MAX_JSON_CHARS,
      );
      const baseValuation =
        b.valuationBase != null
          ? sanitizeOpaqueJsonObjectForPersist(b.valuationBase, "valuationBase", MV_ASSET_VALUATION_MAX_JSON_CHARS)
          : null;
      const storedValuation = (pic as { valuation?: unknown }).valuation;
      if (baseValuation && nextValuation && isPlainJsonObject(storedValuation)) {
        // الشاشة أرسلت ما عرفته: يُحفظ ما غيّرته فقط (‎valuation.x.specs‎ من «قيمة» لا يُمسح)
        const ops = valuationMergeOps(storedValuation, baseValuation, nextValuation);
        Object.assign($set, ops.set);
        $unsetValuation = ops.unset;
        if (!Object.keys(ops.set).length && !ops.unset.length) validMediaNoop = true;
      } else {
        $set.valuation = nextValuation;
      }
    }

    if (Object.keys($set).length === 0 && !$unsetValuation.length && !$pullImages && !validMediaNoop) {
      throw new BadRequestException("No valid fields to update");
    }
    /** ‎rawData‎ لقطة إكسل العميل — أي تحديث لبيانات الأصل يبقى في الجذر فقط. */
    const frozenLable =
      typeof (pic as { lable?: unknown }).lable === "string" ? String((pic as { lable?: unknown }).lable).trim() : "";
    for (const key of Object.keys($set)) {
      if (key === "rawData" || key.startsWith("rawData.")) {
        delete $set[key];
      }
      if (key === "lable" && frozenLable) {
        delete $set[key];
      }
    }
    const picId = (pic as PicAssetMongoDoc)._id;
    // A repeated report selection is a successful idempotent request. Avoid
    // changing updatedAt or triggering a database change event for an unchanged asset.
    let nextPic = pic as PicAssetMongoDoc | null;
    if (Object.keys($set).length > 0 || $unsetValuation.length > 0 || $pullImages) {
      // الصور/الملاحظات الصوتية التي اختفت من القائمة تُنقل إلى السلة بموضعها داخل الأصل.
      for (const field of ["images", "voiceNotes"] as const) {
        if ($set[field] === undefined) continue;
        await this.trashRemovedPicAssetMedia(db, ctx, project, pic as PicAssetMongoDoc, field, $set[field]);
      }
      if ($pullImages) {
        await this.trashRemovedPicAssetMedia(db, ctx, project, pic as PicAssetMongoDoc, "images", removedImagesNext);
      }
      $set.isAssetFolder = true;
      $set.updatedAt = now;
      nextPic = (await pa.findOneAndUpdate(
        { _id: picId, projectId: pid, ...MV_PHOTO_FOLDER_FILTER },
        {
          $set,
          ...($unsetValuation.length ? { $unset: Object.fromEntries($unsetValuation.map((key) => [key, ""])) } : {}),
          ...($pullImages ? { $pull: $pullImages } : {}),
        } as UpdateFilter<PicAssetMongoDoc>,
        { returnDocument: "after" },
      )) as PicAssetMongoDoc | null;
    }
    if (!nextPic) throw new NotFoundException("photo folder asset not found");

    // مزامنة includeInReport على مرايا GridFS حتى يحترم إعداد التقرير ودمج Word التحديد
    if (b.images !== undefined || b.imageReportSelections !== undefined || $pullImages) {
      await syncGridFsIncludeInReportFromPicImages(
        db,
        pid,
        picId,
        nextPic.images,
      );
    }

    const subForResponse =
      folderMeta ??
      (await sp.findOne({ _id: sid, projectId: pid })) ??
      (await db.collection<MvItemDoc>(MV_ITEMS_COLLECTION).findOne({ _id: sid, projectId: pid }));
    const patchIdFb = { _id: sid, projectId: pid };
    if (subForResponse) {
      return {
        ...serializeMvSubProject(subForResponse as MvSubProjectMongoDoc, patchIdFb),
        picAsset: serializePicAsset(nextPic, patchIdFb),
      };
    }
    const nextCreated = nextPic.createdAt ?? nextPic.importedAt;
    const npId = (nextPic as { _id?: ObjectId | null })._id ?? sid;
    const npProj = (nextPic as { projectId?: ObjectId | null }).projectId ?? pid;
    const npUpdated = nextPic.updatedAt instanceof Date ? nextPic.updatedAt : new Date(0);
    return {
      _id: npId.toString(),
      projectId: npProj.toString(),
      parent: nextPic.parent != null ? nextPic.parent.toString() : "",
      name: nextPic.name ?? "",
      createdAt:
        nextCreated instanceof Date && !Number.isNaN(nextCreated.getTime())
          ? nextCreated.toISOString()
          : npUpdated.toISOString(),
      updatedAt: npUpdated.toISOString(),
      picAsset: serializePicAsset(nextPic, patchIdFb),
    };
  }

  /**
   * يحذف مجلداً/أصلاً بمحتوياته. الافتراضي نقل إلى سلة المحذوفات (قابل للاستعادة
   * إلى الموضع نفسه)؛ ‎`hard`‎ للتنظيف الداخلي فقط (نقل بين مشروعين أو تراجع عن استيراد).
   */
  async deleteSubProject(projectId: string, subId: string, ctx: MvAccessContext, options: { hard?: boolean } = {}) {
    const db = await getMongoDb();
    const pid = toId(projectId);
    const project = await this.loadProjectForAccess(db, pid, ctx);
    const sid = toId(subId);
    const sp = db.collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION);
    const it = db.collection<MvItemDoc>(MV_ITEMS_COLLECTION);
    const pa = db.collection<AssetDoc>(ASSETS_COLLECTION);
    const sub = await sp.findOne({ _id: sid, projectId: pid });
    const item = sub ? null : await it.findOne({ _id: sid, projectId: pid });
    if (sub || item) {
      if (ctx.userRole === "inspector") {
        await this.assertInspectorAccessToFolderId(db, pid, sid, ctx);
      }
      const ids = await this.collectDescendantSubProjectIds(db, pid, sid);
      const picTied = await this.collectAllPicForMvDeletion(db, pid, ids);
      const filesFilter = {
        "metadata.projectId": pid,
        $or: [
          { "metadata.subProjectId": { $in: ids } },
          { "metadata.subProjectId": { $in: picTied } },
          { "metadata.picAssetId": { $in: picTied } },
        ],
      };
      if (!options.hard) {
        const node = (sub ?? item)!;
        await this.trashFolderTree(db, ctx, project, {
          kind: "folder",
          label: node.name,
          rootId: sid,
          parentId: getParentIdFromDoc(node as MvSubProjectMongoDoc),
          filesFilter,
          docs: [
            { collection: MV_SHEETS_COLLECTION, filter: { subProjectId: { $in: ids } } },
            { collection: ASSETS_COLLECTION, filter: { _id: { $in: picTied }, ...MV_PHOTO_FOLDER_FILTER } },
            { collection: MV_SUBPROJECTS_COLLECTION, filter: { _id: { $in: ids }, projectId: pid } },
            { collection: MV_ITEMS_COLLECTION, filter: { _id: { $in: ids }, projectId: pid } },
          ],
        });
      } else {
        await this.deleteStoredFiles(db, filesFilter);
      }
      await db.collection(MV_SHEETS_COLLECTION).deleteMany({ subProjectId: { $in: ids } });
      await pa.deleteMany({ _id: { $in: picTied }, ...MV_PHOTO_FOLDER_FILTER });
      const delMv = await sp.deleteMany({ _id: { $in: ids }, projectId: pid });
      const delIt = await it.deleteMany({ _id: { $in: ids }, projectId: pid });
      if (delMv.deletedCount === 0 && delIt.deletedCount === 0) {
        throw new NotFoundException("Sub-project not found");
      }
      return { ok: true };
    }

    const picNode = (await pa.findOne({
      _id: sid,
      projectId: pid,
      ...MV_PHOTO_FOLDER_FILTER,
    })) as PicAssetMongoDoc | null;
    if (!picNode) {
      // مجلد/أصل محذوف مسبقاً — نجاح متساهل لتفادي رسائل المزامنة بعد الحذف المتفائل
      return { ok: true, alreadyGone: true };
    }
    if (ctx.userRole === "inspector") {
      await this.assertInspectorAccessToFolderId(db, pid, sid, ctx);
    }
    const picIds = await this.collectDescendantPicAssetIds(db, pid, sid);
    const picFilesFilter = {
      "metadata.projectId": pid,
      $or: [
        { "metadata.subProjectId": { $in: picIds } },
        { "metadata.picAssetId": { $in: picIds } },
      ],
    };
    if (!options.hard) {
      await this.trashFolderTree(db, ctx, project, {
        kind: "assetFolder",
        label: picAssetDisplayName(picNode),
        rootId: sid,
        parentId: picNode.parent ?? null,
        filesFilter: picFilesFilter,
        docs: [{
          collection: ASSETS_COLLECTION,
          filter: { _id: { $in: picIds }, projectId: pid, ...MV_PHOTO_FOLDER_FILTER },
        }],
      });
    } else {
      await this.deleteStoredFiles(db, picFilesFilter);
    }
    const delP = await pa.deleteMany({
      _id: { $in: picIds },
      projectId: pid,
      ...MV_PHOTO_FOLDER_FILTER,
    });
    if (delP.deletedCount === 0) throw new NotFoundException("Sub-project not found");
    return { ok: true };
  }

  /** حذف كل المجلدات الفرعية للمشروع مع جداولها المرتبطة */
  async deleteAllSubProjects(projectId: string, ctx: MvAccessContext) {
    const db = await getMongoDb();
    const pid = toId(projectId);
    const project = await this.loadProjectForAccess(db, pid, ctx);

    const subs = await db
      .collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION)
      .find({ projectId: pid })
      .project({ _id: 1 })
      .toArray();
    const ids = subs.map((s) => s._id);

    await this.trashFolderTree(db, ctx, project, {
      kind: "allFolders",
      label: project.name,
      rootId: null,
      parentId: null,
      filesFilter: { "metadata.projectId": pid },
      docs: [
        ...(ids.length > 0 ? [{ collection: MV_SHEETS_COLLECTION, filter: { subProjectId: { $in: ids } } }] : []),
        { collection: ASSETS_COLLECTION, filter: { projectId: pid, ...MV_PHOTO_FOLDER_FILTER } },
        { collection: MV_ITEMS_COLLECTION, filter: { projectId: pid } },
        { collection: MV_SUBPROJECTS_COLLECTION, filter: { projectId: pid } },
      ],
    });
    if (ids.length > 0) {
      await db.collection(MV_SHEETS_COLLECTION).deleteMany({ subProjectId: { $in: ids } });
    }
    await db
      .collection<AssetDoc>(ASSETS_COLLECTION)
      .deleteMany({ projectId: pid, ...MV_PHOTO_FOLDER_FILTER });
    await db.collection(MV_ITEMS_COLLECTION).deleteMany({ projectId: pid });
    const del = await db.collection(MV_SUBPROJECTS_COLLECTION).deleteMany({ projectId: pid });
    return { ok: true, deletedCount: del.deletedCount };
  }

  async generateInspectionFoldersFromSheet(
    projectId: string,
    sheetId: string,
    ctx: MvAccessContext,
    body?: { columnName?: string; columnIndex?: number | string | null },
  ) {
    const db = await getMongoDb();
    const pid = toId(projectId);
    await this.loadProjectLightForAccess(db, pid, ctx);
    const sid = toId(sheetId);
    const sheet = await db.collection<MvSheetDoc>(MV_SHEETS_COLLECTION).findOne({
      _id: sid,
      projectId: pid,
    });
    if (!sheet) throw new NotFoundException("Sheet not found");

    const headers = sheet.headers ?? [];
    if (headers.length === 0) {
      throw new BadRequestException("Sheet has no columns");
    }

    let columnIndex: number | null = null;
    if (typeof body?.columnName === "string" && body.columnName.trim().length > 0) {
      columnIndex = headers.findIndex((header) => header === body.columnName);
    }
    if (
      columnIndex === null &&
      body?.columnIndex !== undefined &&
      body.columnIndex !== null &&
      body.columnIndex !== ""
    ) {
      const parsed = Number(body.columnIndex);
      if (Number.isFinite(parsed)) {
        const rounded = Math.round(parsed);
        if (rounded >= 0 && rounded < headers.length) {
          columnIndex = rounded;
        }
      }
    }
    if (columnIndex === null || columnIndex < 0 || columnIndex >= headers.length) {
      throw new BadRequestException("A valid column is required");
    }

    const rows =
      sheet.rowValues && sheet.rowValues.length > 0
        ? rowValuesToRecords(headers, sheet.rowValues)
        : (sheet.rows ?? []);

    const columnName = headers[columnIndex] ?? `Column ${columnIndex + 1}`;
    const folderNames = Array.from(
      new Set(
        rows
          .map((row) => sanitizeGeneratedFolderName(row[columnName]))
          .filter((value): value is string => Boolean(value)),
      ),
    );

    if (folderNames.length === 0) {
      throw new BadRequestException("This column has no usable values to create folders");
    }

    const photosRoot = await this.ensurePhotosRootFolder(db, pid);
    const createdBy = tryParseObjectId(ctx.userId ?? undefined) ?? null;
    const { created, existing } = await this.upsertPicAssetFoldersOnly(
      db,
      pid,
      photosRoot._id,
      folderNames,
      createdBy,
    );

    const queryNames = Array.from(
      new Set(folderNames.map((n) => normalizeSubProjectName(n)).filter(Boolean)),
    );
    const refreshed = await db
      .collection<AssetDoc>(ASSETS_COLLECTION)
      .find({
        projectId: pid,
        parent: photosRoot._id,
        ...MV_PHOTO_FOLDER_FILTER,
        $or: [
          { lable: { $in: queryNames } },
          { lable: null, name: { $in: queryNames } },
          { lable: { $exists: false }, name: { $in: queryNames } },
        ],
      })
      .toArray();

    return {
      photosFolderId: photosRoot._id.toString(),
      parentFolderName: photosRoot.name,
      columnName,
      totalValues: folderNames.length,
      createdCount: created.length,
      existingCount: existing.length,
      folders: (refreshed as PicAssetMongoDoc[])
        .filter((p) => p.parent != null)
        .map((p) => ({
          _id: p._id.toString(),
          projectId: p.projectId.toString(),
          parent: p.parent!.toString(),
          name: picAssetDisplayName(p),
          createdAt: (p.createdAt ?? p.importedAt ?? p.updatedAt).toISOString(),
          updatedAt: p.updatedAt.toISOString(),
          picAsset: serializePicAsset(p),
        }))
        .sort((a, b) => String(a.name).localeCompare(String(b.name), "ar")),
    };
  }

  /**
   * مثل ‎generateInspectionFoldersFromSheet‎ لكن مصدر القيم هو أعمدة استيراد الأصول (‎rawData‎)
   * ضمن ورقة محددة. تُنشأ مجلدات فرعية تحت ‎2.صور المعاينة‎ في شجرة مشروع التقييم (‎mv_subprojects‎).
   */
  async generateInspectionFoldersFromAssetImport(
    projectId: string,
    ctx: MvAccessContext,
    body: {
      columnKey?: string;
      locationColumnKey?: string;
      clientCodeColumnKey?: string;
      codeColumnKey?: string;
      employerColumnKey?: string;
      importId: string;
      sheetName: string;
    },
  ) {
    const db = await getMongoDb();
    const pid = toId(projectId);
    await this.loadProjectLightForAccess(db, pid, ctx);

    const columnKey = sanitizeTextInput(body.columnKey ?? "");
    if (columnKey && (columnKey.includes(".") || columnKey.includes("$"))) {
      throw new BadRequestException("مفتاح العمود غير صالح.");
    }
    const locationColumnKey = sanitizeTextInput(body.locationColumnKey ?? "");
    if (
      locationColumnKey &&
      (locationColumnKey.includes(".") ||
        locationColumnKey.includes("$"))
    ) {
      throw new BadRequestException("اختر عمود مكان الأصل.");
    }
    const clientCodeColumnKey = sanitizeTextInput(
      body.clientCodeColumnKey || body.codeColumnKey || "",
    );
    if (
      clientCodeColumnKey &&
      (clientCodeColumnKey.includes(".") ||
        clientCodeColumnKey.includes("$"))
    ) {
      throw new BadRequestException("اختر عمود كود العميل.");
    }
    const employerColumnKey = sanitizeTextInput(body.employerColumnKey ?? "");
    if (
      employerColumnKey &&
      (employerColumnKey.includes(".") ||
        employerColumnKey.includes("$"))
    ) {
      throw new BadRequestException("اختر عمود الموظف.");
    }

    const importIdRaw = sanitizeTextInput(body.importId ?? "");
    const sheetName = sanitizeTextInput(body.sheetName ?? "");
    if (!ObjectId.isValid(importIdRaw)) {
      throw new BadRequestException("معرف الاستيراد غير صالح.");
    }
    if (!sheetName) {
      throw new BadRequestException("اسم الورقة مطلوب.");
    }
    if (columnKey && (!clientCodeColumnKey || !employerColumnKey)) {
      throw new BadRequestException("اختر عمود كود العميل وعمود الموظف.");
    }

    await ensureAssetsCollectionsInitialized(db);
    const importOid = new ObjectId(importIdRaw);

    /** صفوف هذا الاستيراد والورقة فقط — بما فيها المجلدات المرتبطة لاحقاً (لها importId). */
    const rowFilter: Filter<AssetDoc> = {
      projectId: pid,
      importId: importOid,
      sheetName,
    };

    const coll = db.collection<AssetDoc>(ASSETS_COLLECTION);
    /**
     * تحديث أماكن أصول صور موجودة مسبقاً فقط، بدون إعادة تسمية أو إنشاء مجلدات.
     * يبقى الربط صفاً بصف عبر importId + sheetName.
     */
    if (!columnKey) {
      if (!locationColumnKey || !clientCodeColumnKey || !employerColumnKey) {
        throw new BadRequestException("اختر عمود مكان الأصل وكود العميل والموظف.");
      }
      const bulkOps: AnyBulkWriteOperation<AssetDoc>[] = [];
      const BATCH = 500;
      let updatedLocationCount = 0;
      const flushBulk = async () => {
        if (bulkOps.length === 0) return;
        const result = await coll.bulkWrite(bulkOps.splice(0, bulkOps.length), {
          ordered: false,
        });
        updatedLocationCount += result.modifiedCount;
      };

      for await (const doc of coll.find({ ...rowFilter, isAssetFolder: true })) {
        const locationCell = readImportedAssetCell(doc, locationColumnKey);
        const assetLocation = sanitizePicAssetLocationPatch(
          locationCell === undefined || locationCell === null ? null : String(locationCell),
        );
        const clientCodeCell = readImportedAssetCell(doc, clientCodeColumnKey);
        const clientCode = sanitizeClientCodeValue(clientCodeCell);
        const employer = sanitizeEmployerValue(readImportedAssetCell(doc, employerColumnKey));
        if (
          serializePicAssetLocation(doc.asset_location) === assetLocation &&
          sanitizeClientCodeValue(doc.client_code) === clientCode &&
          sanitizeEmployerValue(doc.employer) === employer &&
          doc.code === null
        ) {
          continue;
        }

        bulkOps.push({
          updateOne: {
            filter: { _id: doc._id, projectId: pid, isAssetFolder: true },
            update: {
              $set: {
                ...importedExcelMappedRootFields({
                  assetLocation,
                  clientCode,
                  employer,
                }),
                ...assetSourceWritePatch(doc),
                updatedAt: new Date(),
              },
            },
          },
        });
        if (bulkOps.length >= BATCH) await flushBulk();
      }
      await flushBulk();

      return {
        photosFolderId: "",
        parentFolderId: "",
        parentFolderName: sheetName,
        columnKey: null,
        totalValues: updatedLocationCount,
        createdCount: 0,
        existingCount: 0,
        updatedLocationCount,
        locationOnly: true,
        folders: [],
      };
    }

    const photosRoot = await this.ensurePhotosRootFolder(db, pid);
    const createdBy = tryParseObjectId(ctx.userId ?? undefined) ?? null;
    const now = new Date();
    const sheetFolderName = normalizeSubProjectName(sheetName) || "Sheet";
    const { created: createdSheetFolders, existing: existingSheetFolders } = await this.upsertItemsFolders(
      db,
      pid,
      [sheetFolderName],
      photosRoot._id,
      undefined,
    );
    const sheetFolder = createdSheetFolders[0] ?? existingSheetFolders[0];
    if (!sheetFolder) {
      throw new BadRequestException("تعذر إنشاء مجلد رئيسي للشيت.");
    }
    const sheetFolderId = sheetFolder._id;

    const folderNames = new Set<string>();
    const bulkOps: AnyBulkWriteOperation<AssetDoc>[] = [];
    const BATCH = 500;
    let modifiedRows = 0;
    let unchangedRows = 0;

    const flushBulk = async () => {
      if (bulkOps.length === 0) return;
      const res = await coll.bulkWrite(bulkOps.splice(0, bulkOps.length), { ordered: false });
      modifiedRows += res.modifiedCount;
    };

    for await (const doc of coll.find(rowFilter)) {
      const cell = readImportedAssetCell(doc, columnKey);
      const folder = sanitizeGeneratedFolderName(cell);
      if (!folder) continue;
      const locationCell = locationColumnKey ? readImportedAssetCell(doc, locationColumnKey) : null;
      const assetLocation = sanitizePicAssetLocationPatch(
        locationCell === undefined || locationCell === null ? null : String(locationCell),
      );
      const clientCode = sanitizeClientCodeValue(
        clientCodeColumnKey ? readImportedAssetCell(doc, clientCodeColumnKey) : null,
      );
      const employer = sanitizeEmployerValue(
        employerColumnKey ? readImportedAssetCell(doc, employerColumnKey) : null,
      );

      folderNames.add(folder);

      const normDocName = normalizeSubProjectName(picAssetLabel(doc));
      const normFolder = normalizeSubProjectName(folder);
      const identityPatch = generatedAssetIdentityPatch(doc, folder);
      const currentParentIsSheet = doc.parent?.equals(sheetFolderId) === true;
      const currentParentIsLegacyRoot = doc.parent?.equals(photosRoot._id) === true;
      if (doc.isAssetFolder === true && normDocName === normFolder && (currentParentIsSheet || currentParentIsLegacyRoot)) {
        if (currentParentIsSheet) {
          if (
            serializePicAssetLocation(doc.asset_location) !== assetLocation ||
            sanitizeClientCodeValue(doc.client_code) !== clientCode ||
            sanitizeEmployerValue(doc.employer) !== employer ||
            doc.code !== null ||
            Object.keys(identityPatch).length > 0
          ) {
            bulkOps.push({
              updateOne: {
                filter: { _id: doc._id, projectId: pid },
                update: {
                  $set: {
                    ...identityPatch,
                    ...importedExcelMappedRootFields({
                      assetLocation,
                      clientCode,
                      employer,
                    }),
                    ...assetSourceWritePatch(doc),
                    updatedAt: now,
                  },
                },
              },
            });
            if (bulkOps.length >= BATCH) await flushBulk();
            continue;
          }
          unchangedRows += 1;
          continue;
        }
        /** مجلد قديم كان تحت جذر الصور مباشرة؛ ننقله تحت مجلد الشيت دون تغيير حالة المراجعة. */
        bulkOps.push({
          updateOne: {
            filter: { _id: doc._id, projectId: pid },
            update: {
              $set: {
                parent: sheetFolderId,
                ...identityPatch,
                ...importedExcelMappedRootFields({
                  assetLocation,
                  clientCode,
                  employer,
                }),
                ...assetSourceWritePatch(doc),
                updatedAt: now,
              },
            },
          },
        });
        if (bulkOps.length >= BATCH) await flushBulk();
        continue;
      }

      bulkOps.push({
        updateOne: {
          filter: { _id: doc._id, projectId: pid },
          update: {
            $set: {
              ...generatedAssetIdentityPatch(doc, folder),
              isAssetFolder: true,
              parent: sheetFolderId,
              ...importedExcelMappedRootFields({
                assetLocation,
                clientCode,
                employer,
              }),
              ...assetSourceWritePatch(doc),
              updatedAt: now,
              isPresent: false,
              isDone: false,
              createdBy: doc.createdBy ?? createdBy,
              createdAt: doc.createdAt ?? now,
              images: doc.images ?? [],
              voiceNotes: doc.voiceNotes ?? [],
            },
            $unset: { assetName: "", "normalizedData.assetName": "", system_code: "" },
          },
        },
      });

      if (bulkOps.length >= BATCH) await flushBulk();
    }

    await flushBulk();

    if (folderNames.size === 0) {
      throw new BadRequestException(
        "لا توجد قيم صالحة في هذا العمود لإنشاء مجلدات. تأكد أن الصفوف تحتوي بيانات في العمود المختار.",
      );
    }

    const queryNames = Array.from(
      new Set([...folderNames].map((n) => normalizeSubProjectName(n)).filter(Boolean)),
    );

    /** إزالة مجلدات الصور اليتيمة القديمة (بلا importId) التي كانت تُنشأ مكررة مع نفس الاسم و rawData فارغ. */
    if (queryNames.length > 0) {
      await coll.deleteMany({
        projectId: pid,
        ...MV_PHOTO_FOLDER_FILTER,
        importId: { $exists: false },
        $and: [
          { $or: [{ parent: photosRoot._id }, { parent: sheetFolderId }] },
          {
            $or: [
              { lable: { $in: queryNames } },
              { lable: null, name: { $in: queryNames } },
              { lable: { $exists: false }, name: { $in: queryNames } },
            ],
          },
        ],
        $expr: { $eq: [{ $size: { $objectToArray: { $ifNull: ["$rawData", {}] } } }, 0] },
      });
    }

    const refreshed = await coll
      .find({
        projectId: pid,
        importId: importOid,
        sheetName,
        parent: sheetFolderId,
        ...MV_PHOTO_FOLDER_FILTER,
        $or: [
          { lable: { $in: queryNames } },
          { lable: null, name: { $in: queryNames } },
          { lable: { $exists: false }, name: { $in: queryNames } },
        ],
      })
      .toArray();

    return {
      photosFolderId: photosRoot._id.toString(),
      parentFolderId: sheetFolderId.toString(),
      parentFolderName: sheetFolder.name,
      columnKey,
      totalValues: folderNames.size,
      createdCount: modifiedRows,
      existingCount: unchangedRows,
      folders: (refreshed as PicAssetMongoDoc[])
        .filter((p) => p.parent != null)
        .map((p) => ({
          _id: p._id.toString(),
          projectId: p.projectId.toString(),
          parent: p.parent!.toString(),
          name: picAssetDisplayName(p),
          createdAt: (p.createdAt ?? p.importedAt ?? p.updatedAt).toISOString(),
          updatedAt: p.updatedAt.toISOString(),
          picAsset: serializePicAsset(p),
        }))
        .sort((a, b) => String(a.name).localeCompare(String(b.name), "ar")),
    };
  }

  /* ───────── Sheets ───────── */

  async listProjectFiles(projectId: string, ctx: MvAccessContext, subProjectId?: string) {
    const db = await getMongoDb();
    const pid = toId(projectId);
    const sid =
      subProjectId && subProjectId.trim().length > 0
        ? toId(subProjectId)
        : undefined;

    await this.assertSubProjectContext(db, pid, sid, ctx);

    const filter: Record<string, unknown> = {
      "metadata.projectId": pid,
      "metadata.scope": { $ne: "asset-images" },
    };
    if (sid) {
      filter.$or = [
        { "metadata.subProjectId": sid },
        { "metadata.picAssetId": sid },
      ];
    } else {
      filter.$and = [
        { "metadata.subProjectId": { $exists: false } },
        { "metadata.picAssetId": { $exists: false } },
      ];
    }

    const files = await db
      .collection<{
        _id: ObjectId;
        filename?: string;
        length?: number;
        uploadDate?: Date;
        metadata?: MvStoredFileMetadata;
      }>(MV_FILES_FILES_COLLECTION)
      .find(filter)
      .sort({ uploadDate: -1 })
      .toArray();

    return files.map((file) => mapStoredFileDoc(file));
  }

  async listValuationExcelFiles(projectId: string, ctx: MvAccessContext) {
    const db = await getMongoDb();
    const pid = toId(projectId);
    await this.loadProjectLightForAccess(db, pid, ctx);

    const files = await db
      .collection<{
        _id: ObjectId;
        filename?: string;
        length?: number;
        uploadDate?: Date;
        metadata?: MvStoredFileMetadata;
      }>(MV_FILES_FILES_COLLECTION)
      .find({
        "metadata.projectId": pid,
        "metadata.scope": MV_VALUATION_EXCEL_SCOPE,
      })
      .sort({ uploadDate: -1 })
      .toArray();

    return files.map((file) => mapStoredFileDoc(file));
  }

  async uploadValuationExcelFiles(projectId: string, files: Express.Multer.File[], ctx: MvAccessContext) {
    const safeFiles = Array.isArray(files) ? files : [];
    if (safeFiles.length === 0) {
      throw new BadRequestException("At least one file is required");
    }
    // Store them under a dedicated scope (separate from assets/import).
    return this.uploadProjectFiles(projectId, safeFiles, ctx, undefined, {
      scope: MV_VALUATION_EXCEL_SCOPE,
      preferDigitalOcean: true,
    });
  }

  async getValuationExcelFileDownload(projectId: string, fileId: string, ctx: MvAccessContext) {
    const db = await getMongoDb();
    const pid = toId(projectId);
    await this.loadProjectLightForAccess(db, pid, ctx);
    const fid = toId(fileId);
    const file = await this.getStoredFileDoc(db, pid, fid);
    if (file.metadata?.scope !== MV_VALUATION_EXCEL_SCOPE) {
      throw new NotFoundException("File not found");
    }
    if (file.metadata?.storage === "digitalocean" && file.metadata.spacesKey?.trim()) {
      try {
        const object = await this.inspectorSpaces.getObjectStream(file.metadata.spacesKey.trim());
        return {
          file: mapStoredFileDoc(file),
          stream: object.stream,
        };
      } catch {
        throw new NotFoundException("File not found");
      }
    }
    return {
      file: mapStoredFileDoc(file),
      stream: this.getFilesBucket(db).openDownloadStream(fid),
    };
  }

  async deleteValuationExcelFile(projectId: string, fileId: string, ctx: MvAccessContext) {
    const db = await getMongoDb();
    const pid = toId(projectId);
    const project = await this.loadProjectForAccess(db, pid, ctx);
    const fid = toId(fileId);
    const file = await this.getStoredFileDoc(db, pid, fid);
    if (file.metadata?.scope !== MV_VALUATION_EXCEL_SCOPE) {
      throw new NotFoundException("File not found");
    }
    // نقل إلى السلة: الملف يبقى في التخزين ويُفصل عن المشروع حتى الاستعادة أو الحذف النهائي.
    const trashId = new ObjectId();
    await createMvTrashEntry(db, ctx, {
      _id: trashId,
      kind: "valuationExcelFile",
      label: file.filename || "Excel",
      ...this.projectTrashScope(project),
      data: { fileId: fid },
      hasFiles: true,
    });
    await detachMvFilesToTrash(db, trashId, { _id: fid, "metadata.projectId": pid });
    return { ok: true };
  }

  async listProjectAssetImageFiles(
    projectId: string,
    ctx: MvAccessContext,
  ): Promise<ReturnType<typeof mapStoredFileDoc>[]>;
  async listProjectAssetImageFiles(
    projectId: string,
    ctx: MvAccessContext,
    mode: "skip-backfill",
  ): Promise<ReturnType<typeof mapStoredFileDoc>[]>;
  async listProjectAssetImageFiles(
    projectId: string,
    ctx: MvAccessContext,
    page: { cursor?: string; limit?: number },
  ): Promise<{
    items: ReturnType<typeof mapStoredFileDoc>[];
    nextCursor: string | null;
    hasMore: boolean;
    total: number;
  }>;
  async listProjectAssetImageFiles(
    projectId: string,
    ctx: MvAccessContext,
    page?: { cursor?: string; limit?: number } | "skip-backfill",
  ) {
    const db = await getMongoDb();
    const pid = toId(projectId);
    await this.loadProjectLightForAccess(db, pid, ctx);
    // العقد القديم يبقى كاملاً. أمّا pagination فتقرأ snapshot ثابتًا وسريعًا؛
    // صور PicAsset القديمة تصل للواجهة عبر subproject-details بلا تعديل المجموعة أثناء التصفح.
    if (page == null) await runAssetImageBackfill(db, pid);

    type AssetFileRow = {
      _id: ObjectId;
      filename?: string;
      length?: number;
      uploadDate?: Date;
      metadata?: MvStoredFileMetadata;
    };
    const collection = db.collection<AssetFileRow>(MV_FILES_FILES_COLLECTION);
    const filter = await liveAssetImageFilesFilter(db, pid);

    if (page && page !== "skip-backfill") {
      const limit = Number.isFinite(page.limit)
        ? Math.min(250, Math.max(20, Math.trunc(page.limit!)))
        : 100;
      const cursorText = String(page.cursor ?? "0").trim();
      if (!/^\d{1,7}$/.test(cursorText)) {
        throw new BadRequestException("cursor غير صالح.");
      }
      const offset = Number(cursorText);
      // إزالة نسخ الصور المكرَّرة (نفس الهوية عبر `assetImageDedupeKeyMongoExpr`) قبل الترتيب/الترقيم،
      // حتى يتطابق العدّ المعروض هنا تماماً مع عدد الصور داخل ملف تنزيل الصور (`getProjectAssetImagesZip`).
      const dedupeStage = { $set: { __mvDedupeKey: assetImageDedupeKeyMongoExpr() } };
      const [files, total] = await Promise.all([
        collection
          .aggregate<AssetFileRow>([
            { $match: filter },
            dedupeStage,
            { $sort: { uploadDate: 1, _id: 1 } },
            { $group: { _id: "$__mvDedupeKey", doc: { $first: "$$ROOT" } } },
            { $replaceRoot: { newRoot: "$doc" } },
            {
              $set: {
                __mvOrderMissing: {
                  $cond: [{ $isNumber: "$metadata.displayOrder" }, 0, 1],
                },
                __mvPath: {
                  $ifNull: ["$metadata.relativePath", { $ifNull: ["$filename", ""] }],
                },
              },
            },
            {
              $sort: {
                __mvOrderMissing: 1,
                "metadata.displayOrder": 1,
                __mvPath: 1,
                uploadDate: 1,
                _id: 1,
              },
            },
            { $skip: offset },
            { $limit: limit },
          ], { allowDiskUse: true })
          .toArray(),
        collection
          .aggregate<{ total: number }>([
            { $match: filter },
            dedupeStage,
            { $group: { _id: "$__mvDedupeKey" } },
            { $count: "total" },
          ], { allowDiskUse: true })
          .toArray()
          .then((rows) => rows[0]?.total ?? 0),
      ]);
      const nextOffset = offset + files.length;
      const hasMore = nextOffset < total;
      return {
        items: files.map((file) => mapStoredFileDoc(file)),
        nextCursor: hasMore ? String(nextOffset) : null,
        hasMore,
        total,
      };
    }

    const files = dedupeAssetImageFileDocs(await collection.find(filter as never).toArray());

    files.sort(compareAssetImageGridDocs);
    return files.map((file) => mapStoredFileDoc(file));
  }

  async getProjectAssetImagesZip(
    projectId: string,
    ctx: MvAccessContext,
    requestedDownloadId?: string,
  ) {
    const db = await getMongoDb();
    const pid = toId(projectId);
    const project = await this.loadProjectLightForAccess(db, pid, ctx, { name: 1 });
    const downloadId =
      typeof requestedDownloadId === "string" && /^[a-zA-Z0-9-]{8,80}$/.test(requestedDownloadId)
        ? requestedDownloadId
        : undefined;
    if (downloadId) {
      this.trimAssetImagesDownloadJobs();
      this.assetImagesDownloadJobs.set(downloadId, {
        id: downloadId,
        projectId: pid.toString(),
        phase: "preparing",
        folderTotal: 0,
        foldersCompleted: 0,
        imageTotal: 0,
        imagesCompleted: 0,
        bytesTotal: 0,
        bytesProcessed: 0,
        percent: 1,
        currentFileName: null,
        error: null,
        updatedAt: Date.now(),
      });
    }
    await runAssetImageBackfill(db, pid, { force: true });

    const photosRoot = await this.ensurePhotosRootFolder(db, pid);
    const liveFilesFilter = await liveAssetImageFilesFilter(db, pid);
    const [itemFolders, picFolders, assetFiles] = await Promise.all([
      db
        .collection<MvItemDoc>(MV_ITEMS_COLLECTION)
        .find({ projectId: pid })
        .toArray(),
      db
        .collection<AssetDoc>(ASSETS_COLLECTION)
        .find({ projectId: pid, ...MV_PHOTO_FOLDER_FILTER })
        .toArray(),
      db
        .collection<{
          _id: ObjectId;
          filename?: string;
          length?: number;
          uploadDate?: Date;
          metadata?: MvStoredFileMetadata;
        }>(MV_FILES_FILES_COLLECTION)
        .find(liveFilesFilter as never)
        .toArray(),
    ]);
    const dedupedAssetFiles = dedupeAssetImageFileDocs(assetFiles);

    const itemById = new Map(itemFolders.map((item) => [item._id.toString(), item]));
    const picById = new Map(picFolders.map((pic) => [pic._id.toString(), pic]));
    const itemPathCache = new Map<string, string[] | null>();
    const picPathCache = new Map<string, string[] | null>();
    const rootId = photosRoot._id.toString();
    const uniqueItemNameById = new Map<string, string>();
    const uniquePicNameById = new Map<string, string>();

    const assignUniqueSiblingNames = <
      T extends {
        _id: ObjectId;
        parent?: ObjectId | null;
        name?: string | null;
        createdAt?: Date | null;
        updatedAt?: Date | null;
      },
    >(
      rows: T[],
      fallback: string,
      target: Map<string, string>,
    ) => {
      const byParent = new Map<string, T[]>();
      for (const row of rows) {
        const parentKey = row.parent?.toString?.() ?? "__root__";
        const group = byParent.get(parentKey) ?? [];
        group.push(row);
        byParent.set(parentKey, group);
      }

      for (const group of byParent.values()) {
        const usedNames = new Set<string>();
        group
          .slice()
          .sort((a, b) => {
            const an = sanitizeZipPathPart(a.name, fallback);
            const bn = sanitizeZipPathPart(b.name, fallback);
            const nameCmp = an.localeCompare(bn, "ar", { numeric: true, sensitivity: "base" });
            if (nameCmp !== 0) return nameCmp;
            const at = a.createdAt instanceof Date ? a.createdAt.getTime() : 0;
            const bt = b.createdAt instanceof Date ? b.createdAt.getTime() : 0;
            if (at !== bt) return at - bt;
            return a._id.toString().localeCompare(b._id.toString());
          })
          .forEach((row) => {
            const base = sanitizeZipPathPart(row.name, fallback);
            target.set(row._id.toString(), uniqueZipChildName(base, usedNames));
          });
      }
    };

    assignUniqueSiblingNames(itemFolders, "مجلد", uniqueItemNameById);
    assignUniqueSiblingNames(picFolders as Array<AssetDoc & { parent?: ObjectId | null }>, "أصل", uniquePicNameById);

    const itemPath = (id: ObjectId | string | null | undefined, seen = new Set<string>()): string[] | null => {
      const key = typeof id === "string" ? id : id?.toString();
      if (!key) return null;
      if (key === rootId) return [];
      if (itemPathCache.has(key)) return itemPathCache.get(key) ?? null;
      if (seen.has(key)) return null;
      seen.add(key);
      const item = itemById.get(key);
      if (!item) return null;
      const parent = item.parent ? itemPath(item.parent, seen) : null;
      if (!parent) {
        itemPathCache.set(key, null);
        return null;
      }
      const out = [...parent, uniqueItemNameById.get(key) ?? sanitizeZipPathPart(item.name, "مجلد")];
      itemPathCache.set(key, out);
      return out;
    };

    const picPath = (id: ObjectId | string | null | undefined, seen = new Set<string>()): string[] | null => {
      const key = typeof id === "string" ? id : id?.toString();
      if (!key) return null;
      if (picPathCache.has(key)) return picPathCache.get(key) ?? null;
      if (seen.has(key)) return null;
      seen.add(key);
      const pic = picById.get(key);
      if (!pic) return null;
      const parentSegments = itemPath(pic.parent, new Set(seen));
      if (!parentSegments) {
        picPathCache.set(key, null);
        return null;
      }
      const out = [
        ...parentSegments,
        uniquePicNameById.get(key) ?? sanitizeZipPathPart(picAssetLabel(pic), "أصل"),
      ];
      picPathCache.set(key, out);
      return out;
    };

    const rootFolderName = "صور الأصول";
    const directoryPaths = new Set<string>([rootFolderName]);
    for (const item of itemFolders) {
      const path = itemPath(item._id);
      if (path && path.length > 0) directoryPaths.add(joinZipPath([rootFolderName, ...path]));
    }
    for (const pic of picFolders) {
      const path = picPath(pic._id);
      if (path && path.length > 0) directoryPaths.add(joinZipPath([rootFolderName, ...path]));
    }

    const imageFiles = dedupedAssetFiles
      .filter((file) =>
        isLikelyImageUpload(
          file.metadata?.originalFileName || file.filename || "file",
          file.metadata?.mimeType,
        ),
      )
      .sort(compareAssetImageGridDocs);

    const zipFileName = sanitizeZipFileName(
      `${rootFolderName}-${project.name || projectId}.zip`,
      "asset-images.zip",
    );
    const sortedDirectoryPaths = [...directoryPaths].sort((a, b) =>
      a.localeCompare(b, "ar", { numeric: true }),
    );
    const bytesTotal = imageFiles.reduce((sum, file) => sum + Math.max(0, file.length ?? 0), 0);
    this.updateAssetImagesDownloadJob(downloadId, {
      folderTotal: sortedDirectoryPaths.length,
      imageTotal: imageFiles.length,
      bytesTotal,
      phase: "folders",
      percent: 3,
    });

    const out = new PassThrough({ highWaterMark: 1024 * 1024 });
    const archive = new ZipStream({ forceZip64: true, store: true });
    archive.pipe(out);
    out.on("close", () => {
      if (!out.writableEnded) {
        archive.destroy();
        const currentJob = downloadId ? this.assetImagesDownloadJobs.get(downloadId) : undefined;
        if (currentJob?.phase !== "failed") {
          this.updateAssetImagesDownloadJob(downloadId, {
            phase: "failed",
            currentFileName: null,
            error: "تم إلغاء التنزيل أو انقطع الاتصال.",
          });
        }
      }
    });

    void (async () => {
      const usedZipPaths = new Set<string>();
      let foldersCompleted = 0;
      let imagesCompleted = 0;
      let bytesProcessed = 0;
      try {
        for (const dir of sortedDirectoryPaths) {
          const normalized = uniqueZipPath(`${dir.replace(/\/+$/, "")}/`, usedZipPaths);
          await addZipStreamEntry(archive, null, {
            name: normalized,
            type: "directory",
            date: new Date(),
          });
          foldersCompleted += 1;
          this.updateAssetImagesDownloadJob(downloadId, {
            foldersCompleted,
            percent: Math.min(
              10,
              3 + Math.round((foldersCompleted / Math.max(1, sortedDirectoryPaths.length)) * 7),
            ),
          });
        }

        this.updateAssetImagesDownloadJob(downloadId, { phase: "images", percent: 10 });
        for (const file of imageFiles) {
          const meta = file.metadata;
          const rawName =
            meta?.originalFileName ||
            file.filename ||
            String(meta?.relativePath ?? "").split(/[\\/]/).filter(Boolean).pop() ||
            "image";
          const fileName = sanitizeZipFileName(rawName, "image");
          const picId = meta?.picAssetId?.toString?.();
          const picSegments = picId ? picPath(picId) : null;
          let zipPath: string;
          if (picSegments && picSegments.length > 0) {
            zipPath = joinZipPath([rootFolderName, ...picSegments, fileName]);
          } else {
            const relative = sanitizeUploadedRelativePath(meta?.relativePath || rawName, fileName);
            const parts = relative
              .split("/")
              .filter(Boolean)
              .map((part, index, arr) =>
                index === arr.length - 1
                  ? sanitizeZipFileName(part, fileName)
                  : sanitizeZipPathPart(part, "مجلد"),
              );
            if (parts[0] === rootFolderName) parts.shift();
            zipPath = joinZipPath([rootFolderName, ...parts]);
          }

          const stream = await this.openStoredProjectFileStream(db, file);
          const meter = new PassThrough({ highWaterMark: 1024 * 1024 });
          stream.on("error", (error) => meter.destroy(error));
          meter.on("data", (chunk: Buffer) => {
            bytesProcessed += chunk.length;
            const ratio = bytesTotal > 0
              ? bytesProcessed / bytesTotal
              : imagesCompleted / Math.max(1, imageFiles.length);
            this.updateAssetImagesDownloadJob(downloadId, {
              bytesProcessed,
              percent: Math.min(98, 10 + Math.round(Math.min(1, ratio) * 88)),
            });
          });
          stream.pipe(meter);
          this.updateAssetImagesDownloadJob(downloadId, { currentFileName: fileName });
          await addZipStreamEntry(archive, meter, {
            name: uniqueZipPath(zipPath, usedZipPaths),
            type: "file",
            date: meta?.updatedAt instanceof Date ? meta.updatedAt : file.uploadDate,
          });
          imagesCompleted += 1;
          this.updateAssetImagesDownloadJob(downloadId, { imagesCompleted });
        }

        this.updateAssetImagesDownloadJob(downloadId, {
          phase: "finalizing",
          currentFileName: null,
          percent: 99,
        });
        archive.once("end", () => {
          this.updateAssetImagesDownloadJob(downloadId, {
            phase: "completed",
            foldersCompleted: sortedDirectoryPaths.length,
            imagesCompleted: imageFiles.length,
            bytesProcessed: bytesTotal,
            currentFileName: null,
            percent: 100,
          });
        });
        archive.finalize();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(`Asset images ZIP failed: ${message}`);
        this.updateAssetImagesDownloadJob(downloadId, {
          phase: "failed",
          currentFileName: null,
          error: message,
        });
        archive.destroy(error instanceof Error ? error : new Error(message));
        out.destroy(error instanceof Error ? error : new Error(message));
      }
    })();

    return {
      stream: out,
      fileName: zipFileName,
      imageCount: imageFiles.length,
      folderCount: sortedDirectoryPaths.length,
      downloadId,
    };
  }

  /** يُحدِّث ‎displayOrder‎ لجميع صور مسار واحد وفقًا للترتيب المطلوب. */
  async reorderProjectAssetImageFiles(
    projectId: string,
    ctx: MvAccessContext,
    folderPathInput: string,
    orderedFileIds: string[],
    picAssetFolderIdInput?: unknown,
  ) {
    if (!Array.isArray(orderedFileIds) || orderedFileIds.length === 0) {
      throw new BadRequestException("orderedFileIds مطلوب.");
    }

    const db = await getMongoDb();
    const pid = toId(projectId);
    await this.loadProjectLightForAccess(db, pid, ctx);

    const picAssetFolderId =
      typeof picAssetFolderIdInput === "string" && picAssetFolderIdInput.trim()
        ? toId(picAssetFolderIdInput.trim())
        : null;
    if (picAssetFolderId) {
      const picFolder = await db.collection<AssetDoc>(ASSETS_COLLECTION).findOne({
        _id: picAssetFolderId,
        projectId: pid,
        ...MV_PHOTO_FOLDER_FILTER,
      });
      if (!picFolder) throw new BadRequestException("Target asset folder not found.");
    }

    const normalizedFolder = normalizeMvAssetFolderPath(folderPathInput ?? "");
    const folderClause = assetImageFolderMongoFilter(normalizedFolder);
    const col = db.collection<{
      _id: ObjectId;
      metadata?: MvStoredFileMetadata;
    }>(MV_FILES_FILES_COLLECTION);

    const baseFilter = {
      "metadata.projectId": pid,
      "metadata.scope": "asset-images",
      ...(picAssetFolderId
        ? { "metadata.picAssetId": picAssetFolderId }
        : { "metadata.picAssetId": { $exists: false } }),
      ...folderClause,
    };

    const existing = await col.find(baseFilter).toArray();
    if (existing.length !== orderedFileIds.length) {
      throw new BadRequestException(
        "عدد الصور في الطلب لا يطابق هذا المجلد أو تكرار أو نقص.",
      );
    }

    const idSet = new Set(existing.map((d) => d._id.toString()));
    const orderedObjectIds: ObjectId[] = [];
    const requestedIds = new Set<string>();
    for (const id of orderedFileIds) {
      const oid = tryParseObjectId(id);
      const normalizedId = oid?.toString();
      if (!oid || !normalizedId || !idSet.has(normalizedId) || requestedIds.has(normalizedId)) {
        throw new BadRequestException("معرف ملف غير صالح أو لا ينتمي لهذا المجلد.");
      }
      requestedIds.add(normalizedId);
      orderedObjectIds.push(oid);
    }

    const now = new Date();
    await Promise.all(
      orderedObjectIds.map((fid, i) =>
        col.updateOne(
          { _id: fid, ...baseFilter },
          {
            $set: {
              "metadata.displayOrder": i,
              "metadata.folderPath": normalizedFolder,
              "metadata.updatedAt": now,
            },
          },
        ),
      ),
    );

    return this.listProjectAssetImageFiles(projectId, ctx, "skip-backfill");
  }

  /**
   * نقل أو إعادة ترتيب ملف واحد بين مجلدات صور الأصول، مع اعتماد ‎displayOrder‎ من جديد لهذا المسار وجبرة المسار السابق بعد النقل بين المجلدات.
   */
  async placeProjectAssetImageFile(
    projectId: string,
    ctx: MvAccessContext,
    fileIdInput: string,
    targetFolderPathRaw: unknown,
    insertBeforeFileIdRaw: unknown,
    targetPicAssetFolderIdRaw?: unknown,
  ) {
    const fileIdTrim = typeof fileIdInput === "string" ? fileIdInput.trim() : "";
    const oidMoving = tryParseObjectId(fileIdTrim);
    if (!oidMoving) throw new BadRequestException("معرف الملف مطلوب وصالح.");

    const insertBeforeTrim =
      typeof insertBeforeFileIdRaw === "string" ? insertBeforeFileIdRaw.trim() : "";

    const targetFolderNormalized = normalizeMvAssetFolderPath(
      typeof targetFolderPathRaw === "string" ? targetFolderPathRaw : "",
    );

    const db = await getMongoDb();
    const pid = toId(projectId);
    await this.loadProjectLightForAccess(db, pid, ctx);

    const col = db.collection<{
      _id: ObjectId;
      metadata?: MvStoredFileMetadata;
      uploadDate?: Date;
    }>(MV_FILES_FILES_COLLECTION);

    const moveDoc = await col.findOne({
      _id: oidMoving,
      "metadata.projectId": pid,
      "metadata.scope": "asset-images",
    });
    if (!moveDoc?.metadata) {
      throw new NotFoundException("ملف صورة الأصول غير موجود.");
    }

    const oldRelativePath = String(
      moveDoc.metadata.relativePath || moveDoc.metadata.originalFileName || "file",
    ).replace(/\\/g, "/");
    const oldBasename = sanitizeUploadedFileName(oldRelativePath.split("/").pop() || "file");

    const sourceFolderNormalized = normalizeMvAssetFolderPath(
      String(
        moveDoc.metadata.folderPath ??
          folderPathFromRelativePath(moveDoc.metadata.relativePath || moveDoc.metadata.originalFileName || ""),
      ),
    );
    const sourcePicOid = moveDoc.metadata.picAssetId ?? null;

    const crossFolderMove = sourceFolderNormalized !== targetFolderNormalized;

    const targetPicTrim =
      typeof targetPicAssetFolderIdRaw === "string" ? targetPicAssetFolderIdRaw.trim() : "";
    const targetPicOid = targetPicTrim ? tryParseObjectId(targetPicTrim) : null;
    if (targetPicTrim && !targetPicOid) {
      throw new BadRequestException("معرف مجلد الأصل المستهدف غير صالح.");
    }

    const picAssetScopeFilter = (picOid: ObjectId | null) =>
      picOid
        ? { "metadata.picAssetId": picOid }
        : { "metadata.picAssetId": { $exists: false } };

    const siblingDocsForFolder = async (folderNorm: string, picOid: ObjectId | null) =>
      col
        .find({
          "metadata.projectId": pid,
          "metadata.scope": "asset-images",
          ...picAssetScopeFilter(picOid),
          ...assetImageFolderMongoFilter(folderNorm),
          _id: { $ne: oidMoving },
        })
        .toArray();

    if (targetPicOid) {
      const picFolder = await db.collection<AssetDoc>(ASSETS_COLLECTION).findOne({
        _id: targetPicOid,
        projectId: pid,
        ...MV_PHOTO_FOLDER_FILTER,
      });
      if (!picFolder) {
        throw new BadRequestException("Target asset folder not found.");
      }
      const photosRoot = await this.ensurePhotosRootFolder(db, pid);
      await this.assertPicAssetFolderCanReceiveImages(
        db,
        pid,
        photosRoot._id,
        picFolder as PicAssetMongoDoc,
      );
    }

    /**
     * وضع الملف داخل مجلد أصل (‎targetPicOid‎): ننقل المحتوى إلى ‎assets.images‎ (رابط DigitalOcean)
     * ونحذف السجل من ‎mv_files.files‎ — نفس تمثيل الصور التي تُرفع مباشرةً من صفحة صور الأصول،
     * بحيث لا تبقى صورة مرتبطة بأصل داخل ‎mv_files‎ فقط دون ظهورها في مصفوفة ‎images‎.
     */
    if (targetPicOid) {
      if (!this.inspectorSpaces.isReady()) {
        throw new BadRequestException("DigitalOcean Spaces غير مهيأ لرفع صور الأصول.");
      }

      const existingSpacesKey =
        moveDoc.metadata?.storage === "digitalocean" ? moveDoc.metadata.spacesKey?.trim() : "";
      let imageUrl: string;
      let imageKey: string;
      if (existingSpacesKey) {
        imageUrl = this.inspectorSpaces.publicUrlForKey(existingSpacesKey);
        imageKey = existingSpacesKey;
      } else {
        const bucket = this.getFilesBucket(db);
        const chunks: Buffer[] = [];
        for await (const chunk of bucket.openDownloadStream(oidMoving) as AsyncIterable<Buffer | Uint8Array>) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const data = Buffer.concat(chunks);
        const imageId = new ObjectId();
        let uploaded: { key: string; url: string };
        try {
          uploaded = await this.inspectorSpaces.uploadAssetImage({
            projectId,
            assetId: targetPicOid.toString(),
            imageId: imageId.toString(),
            fileName: oldBasename,
            buffer: data,
            contentType: moveDoc.metadata?.mimeType || "application/octet-stream",
          });
        } catch (err) {
          this.logger.error(
            `placeProjectAssetImageFile Spaces: ${err instanceof Error ? err.message : String(err)}`,
          );
          throw new BadRequestException("فشل رفع صورة الأصل إلى DigitalOcean Spaces.");
        }
        imageUrl = uploaded.url;
        imageKey = uploaded.key;
      }

      const now = new Date();
      const imageDoc = {
        _id: new ObjectId(),
        url: imageUrl,
        publicId: imageKey,
        createdAt: now,
        mediaType: "image",
        mimeType: moveDoc.metadata?.mimeType || "application/octet-stream",
        includeInReport: moveDoc.metadata?.includeInReport !== false,
      };
      await db.collection<AssetDoc>(ASSETS_COLLECTION).updateOne(
        { _id: targetPicOid, projectId: pid, ...MV_PHOTO_FOLDER_FILTER },
        buildAppendPicAssetImageUpdate(null, imageDoc, now) as never,
      );

      if (existingSpacesKey) {
        await col.deleteOne({ _id: oidMoving });
      } else {
        await this.getFilesBucket(db).delete(oidMoving);
      }

      if (sourcePicOid) {
        const restSource = (await siblingDocsForFolder(sourceFolderNormalized, sourcePicOid)).sort(
          compareAssetImageGridDocs,
        );
        await Promise.all(
          restSource.map((d, i) =>
            col.updateOne(
              { _id: d._id },
              {
                $set: {
                  "metadata.displayOrder": i,
                  "metadata.folderPath": sourceFolderNormalized,
                  "metadata.updatedAt": now,
                },
              },
            ),
          ),
        );
      }

      return this.listProjectAssetImageFiles(projectId, ctx, "skip-backfill");
    }

    let insertBeforeOid: ObjectId | null = null;
    if (insertBeforeTrim) {
      insertBeforeOid = tryParseObjectId(insertBeforeTrim);
      if (!insertBeforeOid) {
        throw new BadRequestException("معرف موضع الإدراج غير صالح.");
      }
      if (insertBeforeOid.equals(oidMoving)) {
        return this.listProjectAssetImageFiles(projectId, ctx, "skip-backfill");
      }
      const anchor = await col.findOne({
        _id: insertBeforeOid,
        "metadata.projectId": pid,
        "metadata.scope": "asset-images",
      });
      if (!anchor?.metadata) {
        throw new BadRequestException("الصورة المرجعية لهذا الموضع غير موجودة.");
      }
      const anchorFp = normalizeMvAssetFolderPath(
        String(
          anchor.metadata.folderPath ??
            folderPathFromRelativePath(
              anchor.metadata.relativePath || anchor.metadata.originalFileName || "",
            ),
        ),
      );
      if (anchorFp !== targetFolderNormalized) {
        throw new BadRequestException("موضع الإدراج يجب أن يكون ضمن المجلد المستهدف.");
      }
      const anchorPicOid = anchor.metadata.picAssetId ?? null;
      if (anchorPicOid) {
        throw new BadRequestException("موضع الإدراج لا ينتمي لنفس مجلد صور الأصول.");
      }
    }

    /** targetPicOid دائمًا null هنا — حالة الانتقال إلى مجلد أصل يُعالَج ويُنهى مسبقًا أعلاه. */
    const siblingsSorted = (await siblingDocsForFolder(targetFolderNormalized, null)).sort(compareAssetImageGridDocs);

    let idsOrdered: ObjectId[];
    if (insertBeforeOid) {
      const idxBefore = siblingsSorted.findIndex((d) => d._id.equals(insertBeforeOid));
      if (idxBefore < 0) {
        throw new BadRequestException("الصورة المرجعية ليست في المجلد المستهدف.");
      }
      idsOrdered = [
        ...siblingsSorted.slice(0, idxBefore).map((d) => d._id),
        oidMoving,
        ...siblingsSorted.slice(idxBefore).map((d) => d._id),
      ];
    } else {
      idsOrdered = [...siblingsSorted.map((d) => d._id), oidMoving];
    }

    const now = new Date();

    if (crossFolderMove) {
      const uniq = await this.uniqueRelativePathForAssetImageFolder(db, pid, oidMoving, {
        folderPathNorm: targetFolderNormalized,
        preferredBasename: oldBasename,
      });
      const setMeta: Record<string, unknown> = {
        "metadata.relativePath": uniq.relativePath,
        "metadata.folderPath": uniq.folderPath,
        "metadata.updatedAt": now,
      };
      const unsetMeta: Record<string, ""> = {};
      if (sourcePicOid) {
        unsetMeta["metadata.picAssetId"] = "";
      }
      const updatePayload: Record<string, unknown> = { $set: setMeta };
      if (Object.keys(unsetMeta).length > 0) updatePayload.$unset = unsetMeta;
      await col.updateOne(
        { _id: oidMoving, "metadata.projectId": pid, "metadata.scope": "asset-images" },
        updatePayload,
      );
    }

    if (!crossFolderMove && sourcePicOid) {
      await col.updateOne(
        { _id: oidMoving, "metadata.projectId": pid, "metadata.scope": "asset-images" },
        { $set: { "metadata.updatedAt": now }, $unset: { "metadata.picAssetId": "" } },
      );
    }

    await Promise.all(
      idsOrdered.map((fid, i) =>
        col.updateOne(
          { _id: fid, "metadata.projectId": pid, "metadata.scope": "asset-images" },
          {
            $set: {
              "metadata.displayOrder": i,
              "metadata.folderPath": targetFolderNormalized,
              "metadata.updatedAt": now,
            },
          },
        ),
      ),
    );

    if (crossFolderMove) {
      const restSource = (await siblingDocsForFolder(sourceFolderNormalized, sourcePicOid)).sort(compareAssetImageGridDocs);
      await Promise.all(
        restSource.map((d, i) =>
          col.updateOne(
            { _id: d._id },
            {
              $set: {
                "metadata.displayOrder": i,
                "metadata.folderPath": sourceFolderNormalized,
                "metadata.updatedAt": now,
              },
            },
          ),
        ),
      );
    }

    return this.listProjectAssetImageFiles(projectId, ctx, "skip-backfill");
  }

  async updateProjectAssetImageReportSelection(
    projectId: string,
    ctx: MvAccessContext,
    fileIdsInput: string[],
    includeInReport: boolean,
  ) {
    const fileIds = Array.from(
      new Set((Array.isArray(fileIdsInput) ? fileIdsInput : []).map((id) => String(id ?? "").trim()).filter(Boolean)),
    );
    if (fileIds.length === 0) {
      throw new BadRequestException("fileIds مطلوب.");
    }

    const ids: ObjectId[] = [];
    for (const id of fileIds) {
      const oid = tryParseObjectId(id);
      if (!oid) throw new BadRequestException("معرف ملف غير صالح.");
      ids.push(oid);
    }

    const db = await getMongoDb();
    const pid = toId(projectId);
    await this.loadProjectLightForAccess(db, pid, ctx);

    const col = db.collection<{ _id: ObjectId; metadata?: MvStoredFileMetadata }>(MV_FILES_FILES_COLLECTION);
    const now = new Date();
    const result = await col.updateMany(
      {
        _id: { $in: ids },
        "metadata.projectId": pid,
        "metadata.scope": "asset-images",
      },
      {
        $set: {
          "metadata.includeInReport": includeInReport,
          "metadata.updatedAt": now,
        },
      },
    );

    // نحدّث المطابق فقط؛ بعض fileId قد تكون روابط عرض بلا سجل GridFS بعد
    if (result.matchedCount === 0 && ids.length > 0) {
      this.logger.warn(
        `updateProjectAssetImageReportSelection: no GridFS matches for ${ids.length} id(s) in project ${projectId}`,
      );
    }

    // مزامنة عكسية: GridFS → assets.images حتى لا يمسح دمج التقرير التحديد
    try {
      await syncPicImagesIncludeInReportFromGridFsIds(db, pid, ids, includeInReport);
    } catch (err) {
      this.logger.warn(
        `syncPicImagesIncludeInReportFromGridFsIds failed for project ${projectId}: ${(err as Error).message}`,
      );
    }

    return this.listProjectAssetImageFiles(projectId, ctx, "skip-backfill");
  }

  private async uniqueRelativePathForAssetImageFolder(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    pid: ObjectId,
    excludeFileId: ObjectId,
    params: { folderPathNorm: string; preferredBasename: string },
  ): Promise<{ relativePath: string; folderPath: string }> {
    const col = db.collection<{ _id: ObjectId; metadata?: MvStoredFileMetadata }>(MV_FILES_FILES_COLLECTION);
    const folderPathNorm = params.folderPathNorm;
    let base = sanitizeUploadedFileName(params.preferredBasename);

    for (let n = 0; n < 5000; n++) {
      const relativePathCandidate =
        sanitizeUploadedRelativePath(folderPathNorm ? `${folderPathNorm}/${base}` : base, base) || base;

      const clash = await col.findOne({
        _id: { $ne: excludeFileId },
        "metadata.projectId": pid,
        "metadata.scope": "asset-images",
        "metadata.relativePath": relativePathCandidate,
      });

      if (!clash) {
        return {
          relativePath: relativePathCandidate,
          folderPath: folderPathNorm,
        };
      }

      const stemDot = base.lastIndexOf(".");
      const stem = stemDot > 0 ? base.slice(0, stemDot) : base;
      const ext = stemDot > 0 ? base.slice(stemDot) : "";
      base = sanitizeUploadedFileName(`${stem} (${n + 1})${ext}`);
    }

    throw new BadRequestException("تعذّر إيجاد مسار ملف متاح.");
  }

  private async buildDisplayOrdersForIncomingAssetImages(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    pid: ObjectId,
    files: Express.Multer.File[],
    options: MvUploadProjectFilesOptions,
  ): Promise<Map<number, number>> {
    const assignments = new Map<number, number>();
    const sequence: Array<{ idx: number; fp: string }> = [];

    for (let index = 0; index < files.length; index++) {
      const file = files[index];
      if (!file) continue;
      const decodedOriginalName = decodeUploadFilename(file.originalname || "file");
      const fileName = sanitizeUploadedFileName(decodedOriginalName);
      if (options.imageOnly && !isLikelyImageUpload(fileName, file.mimetype)) {
        continue;
      }
      const relativePath = sanitizeUploadedRelativePath(
        decodeUploadFilename(options.relativePaths?.[index] || decodedOriginalName),
        fileName,
      );
      const folderPath = folderPathFromRelativePath(relativePath);
      sequence.push({ idx: index, fp: folderPath });
    }

    if (sequence.length === 0) return assignments;

    const allExisting = await db
      .collection<{ metadata?: MvStoredFileMetadata }>(MV_FILES_FILES_COLLECTION)
      .find({ "metadata.projectId": pid, "metadata.scope": "asset-images" })
      .project({ metadata: 1 })
      .toArray();

    const maxByFolder = new Map<string, number>();
    for (const doc of allExisting) {
      const fp = doc.metadata?.folderPath ?? "";
      const ord = doc.metadata?.displayOrder;
      if (typeof ord === "number") {
        maxByFolder.set(fp, Math.max(maxByFolder.get(fp) ?? Number.NEGATIVE_INFINITY, ord));
      }
    }

    const nextVal = new Map<string, number>();
    for (const { idx, fp } of sequence) {
      if (!nextVal.has(fp)) {
        nextVal.set(fp, (maxByFolder.get(fp) ?? -1) + 1);
      }
      const v = nextVal.get(fp)!;
      nextVal.set(fp, v + 1);
      assignments.set(idx, v);
    }

    return assignments;
  }

  async uploadProjectFiles(
    projectId: string,
    files: Express.Multer.File[],
    ctx: MvAccessContext,
    subProjectId?: string,
    options: MvUploadProjectFilesOptions = {},
  ) {
    if (!Array.isArray(files) || files.length === 0) {
      throw new BadRequestException("At least one file is required");
    }
    if (options.uploadKeys?.length && (options.uploadKeys.length !== files.length ||
      options.uploadKeys.some(key => !/^[a-zA-Z0-9-]{16,80}$/.test(key)))) {
      throw new BadRequestException("Invalid upload keys");
    }

    const db = await getMongoDb();
    const pid = toId(projectId);
    const sid =
      subProjectId && subProjectId.trim().length > 0
        ? toId(subProjectId)
        : undefined;

    await this.assertSubProjectContext(db, pid, sid, ctx);
    const picAssetFolder = sid
      ? ((await db
          .collection<AssetDoc>(ASSETS_COLLECTION)
          .findOne({ _id: sid, projectId: pid, ...MV_PHOTO_FOLDER_FILTER })) as PicAssetMongoDoc | null)
      : null;
    const folderIsPicAsset = picAssetFolder != null;
    if (picAssetFolder) {
      if (options.scope !== "asset-images" || options.imageOnly !== true) {
        throw new BadRequestException("الأصل يقبل صور الأصول فقط.");
      }
      if (!this.inspectorSpaces.isReady()) {
        throw new BadRequestException("DigitalOcean Spaces غير مهيأ لرفع صور الأصول.");
      }
      const photosRoot = await this.ensurePhotosRootFolder(db, pid);
      await this.assertPicAssetFolderCanReceiveImages(db, pid, photosRoot._id, picAssetFolder);
    }
    const bucket = this.getFilesBucket(db);
    const displayOrderByFileIndex =
      options.scope === "asset-images"
        ? await this.buildDisplayOrdersForIncomingAssetImages(db, pid, files, options)
        : new Map<number, number>();

    const tasks = files.map(
      (file, index): (() => Promise<ReturnType<typeof mapStoredFileDoc> | null>) =>
        async () => {
          if (!file) return null;

          let data: Buffer | undefined = file.buffer;
          if (!data || data.length === 0) {
            const diskPath = (file as Express.Multer.File & { path?: string }).path;
            if (diskPath) {
              try {
                data = await readFile(diskPath);
              } catch {
                data = undefined;
              }
            }
          }
          if (!data || data.length === 0) return null;

          const decodedOriginalName = decodeUploadFilename(file.originalname || "file");
          const fileName = sanitizeUploadedFileName(decodedOriginalName);
          if (options.imageOnly && !isLikelyImageUpload(fileName, file.mimetype)) {
            return null;
          }

          const relativePath = sanitizeUploadedRelativePath(
            decodeUploadFilename(options.relativePaths?.[index] || decodedOriginalName),
            fileName,
          );
          const folderPath = folderPathFromRelativePath(relativePath);
          const assignedOrder = displayOrderByFileIndex.get(index);
          const now = new Date();
          const metadata: MvStoredFileMetadata = {
            projectId: pid,
            ...(sid
              ? folderIsPicAsset
                ? { picAssetId: sid }
                : { subProjectId: sid }
              : {}),
            ...(options.scope ? { scope: options.scope } : {}),
            relativePath,
            folderPath,
            mimeType: file.mimetype || "application/octet-stream",
            extension: extractFileExtension(fileName),
            originalFileName: fileName,
            updatedAt: now,
            includeInReport: true,
            ...(typeof assignedOrder === "number" ? { displayOrder: assignedOrder } : {}),
          };

          if (folderIsPicAsset && sid) {
            const uploadKey = options.uploadKeys?.[index];
            const imageId = uploadKey
              ? assetUploadImageId(projectId, sid.toString(), ctx.userId ?? "", uploadKey)
              : new ObjectId();
            const existingImage = uploadKey
              ? flattenPicAssetImagesRaw(picAssetFolder?.images).find(image =>
                  image && typeof image === "object" &&
                  String((image as { _id?: unknown })._id) === imageId.toString()) as
                    { url?: string; publicId?: string; createdAt?: Date } | undefined
              : undefined;
            if (existingImage?.url) {
              return mapStoredFileDoc({
                _id: imageId, filename: fileName, length: data.length,
                uploadDate: existingImage.createdAt ?? now,
                metadata: { ...metadata, storage: "digitalocean", spacesKey: existingImage.publicId, sourceUrl: existingImage.url },
              });
            }
            let uploaded: { key: string; url: string };
            try {
              uploaded = await this.inspectorSpaces.uploadAssetImage({
                projectId,
                assetId: sid.toString(),
                imageId: imageId.toString(),
                fileName,
                buffer: data,
                contentType: file.mimetype || "application/octet-stream",
              });
            } catch (err) {
              this.logger.error(
                `uploadProjectFiles Spaces (asset image): ${err instanceof Error ? err.message : String(err)}`,
              );
              throw new ServiceUnavailableException("فشل رفع صورة الأصل إلى DigitalOcean Spaces. ستتم إعادة المحاولة.");
            }

            const imageDoc = {
              _id: imageId,
              url: uploaded.url,
              publicId: uploaded.key,
              createdAt: now,
              mediaType: "image",
              mimeType: metadata.mimeType,
              includeInReport: true,
            };
            const append = buildAppendPicAssetImageUpdate(null, imageDoc, now);
            const fields = append[0].$set as Record<string, unknown>;
            // Atomic guard also covers concurrent retries after a lost HTTP response.
            fields.images = { $cond: [mongoAssetHasImage(imageId), "$images", fields.images] };
            const saved = await db.collection<AssetDoc>(ASSETS_COLLECTION).updateOne(
              { _id: sid, projectId: pid, ...MV_PHOTO_FOLDER_FILTER }, append as never,
            );
            if (!saved.matchedCount) throw new NotFoundException("Upload asset no longer exists");

            return mapStoredFileDoc({
              _id: imageId,
              filename: fileName,
              length: data.length,
              uploadDate: now,
              metadata: {
                ...metadata,
                storage: "digitalocean",
                spacesKey: uploaded.key,
                /** لا يوجد سجل حقيقي في ‎mv_files‎ لهذه الصورة — الواجهة تعتمد على ‎sourceUrl‎
                 * لعرضها فورًا بدل محاولة تنزيلها عبر ‎/files/:id/download‎ غير الموجود. */
                sourceUrl: uploaded.url,
              },
            });
          }

          const useSpaces =
            options.preferDigitalOcean === true &&
            !sid &&
            !folderIsPicAsset &&
            this.inspectorSpaces.isReady();

          if (useSpaces) {
            const fileId = new ObjectId();
            let uploaded: { key: string };
            try {
              uploaded = await this.inspectorSpaces.uploadInspectorFile({
                projectId,
                entryId: fileId.toString(),
                fileName,
                buffer: data,
                contentType: file.mimetype || "application/octet-stream",
              });
            } catch (err) {
              this.logger.error(
                `uploadProjectFiles Spaces (valuation): ${err instanceof Error ? err.message : String(err)}`,
              );
              throw new BadRequestException("فشل رفع الملف إلى DigitalOcean Spaces.");
            }
            const metadataDo: MvStoredFileMetadata = {
              ...metadata,
              storage: "digitalocean",
              spacesKey: uploaded.key,
            };
            await db.collection<{
              _id: ObjectId;
              filename?: string;
              length?: number;
              uploadDate?: Date;
              metadata?: MvStoredFileMetadata;
            }>(MV_FILES_FILES_COLLECTION).insertOne({
              _id: fileId,
              filename: fileName,
              length: data.length,
              uploadDate: now,
              metadata: metadataDo,
            });
            return mapStoredFileDoc({
              _id: fileId,
              filename: fileName,
              length: data.length,
              uploadDate: now,
              metadata: metadataDo,
            });
          }

          const fileId = await new Promise<ObjectId>((resolve, reject) => {
            const uploadStream = bucket.openUploadStream(fileName, { metadata });
            uploadStream.on("error", reject);
            uploadStream.on("finish", () => resolve(uploadStream.id as ObjectId));
            uploadStream.end(data);
          });

          return mapStoredFileDoc({
            _id: fileId,
            filename: fileName,
            length: data.length,
            uploadDate: now,
            metadata,
          });
        },
    );

    const batch = await runWithConcurrency(
      tasks,
      MV_GRIDFS_PARALLEL_UPLOAD_LIMIT,
    );
    const uploaded = batch.filter(
      (row): row is NonNullable<(typeof batch)[number]> => row != null,
    );

    if (uploaded.length === 0) {
      throw new BadRequestException(
        "At least one non-empty file is required",
      );
    }

    return uploaded;
  }

  async listAssetImageImportSources(targetProjectId: string, ctx: MvAccessContext) {
    if (!ctx.userId || ctx.userRole === "inspector") throw new ForbiddenException("غير مصرح باستيراد صور المشاريع.");
    const db = await getMongoDb();
    const targetId = toId(targetProjectId);
    const target = await this.loadProjectLightForAccess(db, targetId, ctx);
    if (!target.companyId) return [];
    const projectRows = await db.collection<MvProjectDoc>(MV_PROJECTS_COLLECTION)
      .find({ ...this.buildProjectsVisibleToCompanyFilter(String(target.companyId)), _id: { $ne: targetId }, deletedAt: null })
      .project<{ _id: ObjectId; name: string; referenceNumber?: string | null; displayNumber?: number | null;
        reportData?: { clientName?: string | null }; createdAt?: Date }>({
        name: 1, referenceNumber: 1, displayNumber: 1, "reportData.clientName": 1, createdAt: 1,
      })
      .sort({ createdAt: -1 }).toArray();
    if (projectRows.length === 0) return [];
    const ids = projectRows.map(project => project._id);
    const [items, subs, assets, files] = await Promise.all([
      db.collection<MvItemDoc>(MV_ITEMS_COLLECTION).find({ projectId: { $in: ids } }).toArray(),
      db.collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION).find({ projectId: { $in: ids } }).toArray(),
      db.collection<AssetDoc>(ASSETS_COLLECTION).find({ projectId: { $in: ids }, ...MV_PHOTO_FOLDER_FILTER }).toArray(),
      db.collection<{ _id: ObjectId; metadata?: MvStoredFileMetadata }>(MV_FILES_FILES_COLLECTION)
        .find({ "metadata.projectId": { $in: ids }, "metadata.scope": "asset-images" }).toArray(),
    ]);
    const roots = new Map<string, string>();
    for (const row of [...subs, ...items]) {
      if (row.name === DEFAULT_PHOTOS_SUBFOLDER_NAME && !getParentIdFromDoc(row as MvSubProjectMongoDoc)) {
        roots.set(row.projectId.toString(), row._id.toString());
      }
    }
    const children = new Map<string, Array<{ id: ObjectId; asset?: AssetDoc }>>();
    const addChild = (projectId: ObjectId, parent: ObjectId | null | undefined,
      child: { id: ObjectId; asset?: AssetDoc }) => {
      if (!parent) return;
      const key = `${projectId}:${parent}`;
      children.set(key, [...(children.get(key) ?? []), child]);
    };
    for (const row of [...items, ...subs]) addChild(row.projectId,
      getParentIdFromDoc(row as MvSubProjectMongoDoc), { id: row._id });
    for (const row of assets) addChild(row.projectId, row.parent, { id: row._id, asset: row });
    const filesByProject = new Map<string, typeof files>();
    for (const file of files) {
      const pid = file.metadata?.projectId.toString();
      if (!pid) continue;
      filesByProject.set(pid, [...(filesByProject.get(pid) ?? []), file]);
    }
    return projectRows.map(project => {
      const pid = project._id.toString();
      const rootId = roots.get(pid);
      const seen = new Set<string>(rootId ? [rootId] : []);
      const queue = rootId ? [...(children.get(`${pid}:${rootId}`) ?? [])] : [];
      const reachableAssets: AssetDoc[] = [];
      let folderCount = 0;
      while (queue.length > 0) {
        const node = queue.shift()!;
        const id = node.id.toString();
        if (seen.has(id)) continue;
        seen.add(id);
        folderCount += 1;
        if (node.asset) reachableAssets.push(node.asset);
        queue.push(...(children.get(`${pid}:${id}`) ?? []));
      }
      const assetIds = new Set(reachableAssets.map(asset => asset._id.toString()));
      const imageUrls = new Set<string>();
      const imageIds = new Set<string>();
      let imageCount = 0;
      for (const asset of reachableAssets) {
        for (const image of assetImageImportLeaves(asset.images)) {
          imageCount += 1;
          if (image instanceof ObjectId) imageIds.add(image.toString());
          else if (typeof image === "string") {
            if (ObjectId.isValid(image)) imageIds.add(image);
            else imageUrls.add(image);
          } else if (image && typeof image === "object") {
            const ref = image as { _id?: unknown; url?: unknown };
            if (ref._id) imageIds.add(String(ref._id));
            if (typeof ref.url === "string") imageUrls.add(ref.url);
          }
        }
      }
      for (const file of filesByProject.get(pid) ?? []) {
        const meta = file.metadata;
        if (meta?.picAssetId && !assetIds.has(meta.picAssetId.toString())) continue;
        if (meta?.sourceUrl && imageUrls.has(meta.sourceUrl)) continue;
        if (imageIds.has(file._id.toString())) continue;
        if (meta?.subProjectId && !seen.has(meta.subProjectId.toString())) continue;
        imageCount += 1;
      }
      return { _id: pid, name: project.name, referenceNumber: trimReferenceNumber(project.referenceNumber),
        displayNumber: project.displayNumber ?? null, reportData: { clientName: project.reportData?.clientName ?? null },
        folderCount, imageCount };
    });
  }

  async startAssetImageImport(
    targetProjectId: string,
    sourceProjectId: string,
    mode: "copy" | "move",
    ctx: MvAccessContext,
  ) {
    if (!ctx.userId || ctx.userRole === "inspector") throw new ForbiddenException("غير مصرح باستيراد صور المشاريع.");
    if (mode !== "copy" && mode !== "move") throw new BadRequestException("اختر النسخ أو النقل.");
    const targetId = toId(targetProjectId);
    const sourceId = toId(sourceProjectId);
    if (targetId.equals(sourceId)) throw new BadRequestException("اختر مشروعاً آخر للاستيراد.");
    const db = await getMongoDb();
    const [target, source] = await Promise.all([
      this.loadProjectLightForAccess(db, targetId, ctx),
      this.loadProjectLightForAccess(db, sourceId, ctx),
    ]);
    if (!source.companyId || !target.companyId || String(source.companyId) !== String(target.companyId)) {
      throw new ForbiddenException("يمكن الاستيراد بين مشاريع الشركة نفسها فقط.");
    }

    const sourceRoot = await this.ensurePhotosRootFolder(db, sourceId);
    const [items, subs, assets, allFiles] = await Promise.all([
      db.collection<MvItemDoc>(MV_ITEMS_COLLECTION).find({ projectId: sourceId }).toArray(),
      db.collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION).find({ projectId: sourceId }).toArray(),
      db.collection<AssetDoc>(ASSETS_COLLECTION).find({ projectId: sourceId, ...MV_PHOTO_FOLDER_FILTER }).toArray(),
      db.collection<{ _id: ObjectId; filename?: string; length?: number; metadata?: MvStoredFileMetadata }>(MV_FILES_FILES_COLLECTION)
        .find({ "metadata.projectId": sourceId, "metadata.scope": "asset-images" }).toArray(),
    ]);
    type ImportNode = { id: ObjectId; parent: ObjectId | null; name: string; kind: "folder" | "asset"; asset?: AssetDoc };
    const allNodes: ImportNode[] = [
      ...items.filter(row => !row._id.equals(sourceRoot._id)).map(row => ({
        id: row._id, parent: getParentIdFromDoc(row as MvSubProjectMongoDoc) ?? null, name: row.name, kind: "folder" as const,
      })),
      ...subs.filter(row => !row._id.equals(sourceRoot._id)).map(row => ({
        id: row._id, parent: getParentIdFromDoc(row as MvSubProjectMongoDoc) ?? null, name: row.name, kind: "folder" as const,
      })),
      ...assets.map(row => ({ id: row._id, parent: row.parent ?? null, name: row.name ?? "", kind: "asset" as const, asset: row })),
    ];
    const children = new Map<string, ImportNode[]>();
    for (const node of allNodes) {
      if (!node.parent) continue;
      const key = node.parent.toString();
      children.set(key, [...(children.get(key) ?? []), node]);
    }
    const nodes: ImportNode[] = [];
    const seen = new Set<string>([sourceRoot._id.toString()]);
    const queue = [...(children.get(sourceRoot._id.toString()) ?? [])];
    while (queue.length > 0) {
      const node = queue.shift()!;
      if (seen.has(node.id.toString())) continue;
      seen.add(node.id.toString());
      nodes.push(node);
      queue.push(...(children.get(node.id.toString()) ?? []));
    }
    const sourceAssetIds = new Set(nodes.filter(node => node.kind === "asset").map(node => node.id.toString()));
    const sourceImageUrls = new Set<string>();
    const sourceImageIds = new Set<string>();
    let assetImageCount = 0;
    for (const node of nodes) {
      if (!node.asset) continue;
      for (const image of assetImageImportLeaves(node.asset.images)) {
        if (image == null) continue;
        assetImageCount += 1;
        if (image instanceof ObjectId) sourceImageIds.add(image.toString());
        else if (typeof image === "string") {
          if (ObjectId.isValid(image)) sourceImageIds.add(image);
          else sourceImageUrls.add(image);
        } else if (typeof image === "object") {
          const ref = image as { _id?: unknown; url?: unknown };
          if (ref._id) sourceImageIds.add(String(ref._id));
          if (typeof ref.url === "string") sourceImageUrls.add(ref.url);
        }
      }
    }
    const files = allFiles.filter(file => {
      const meta = file.metadata;
      if (meta?.picAssetId && !sourceAssetIds.has(meta.picAssetId.toString())) return false;
      if (meta?.sourceUrl && sourceImageUrls.has(meta.sourceUrl)) return false;
      if (sourceImageIds.has(file._id.toString())) return false;
      return !meta?.subProjectId || seen.has(meta.subProjectId.toString());
    });
    if (nodes.length === 0 && files.length === 0) {
      throw new BadRequestException("لا توجد مجلدات أصول أو صور في المشروع المصدر.");
    }
    if (assetImageCount > 0 && !this.inspectorSpaces.isReady()) {
      throw new ServiceUnavailableException("تخزين صور الأصول غير متاح حالياً.");
    }
    const job = {
      id: randomUUID(), sourceProjectId, targetProjectId, userId: ctx.userId,
      mode, state: "running" as const, foldersTotal: nodes.length, foldersDone: 0,
      imagesTotal: assetImageCount + files.length, imagesDone: 0, updatedAt: Date.now(),
    };
    for (const [key, previous] of this.assetImageImportJobs) {
      if (previous.updatedAt < Date.now() - 24 * 60 * 60 * 1000) this.assetImageImportJobs.delete(key);
    }
    this.assetImageImportJobs.set(job.id, job);
    void this.runAssetImageImport(job, source.name || "مشروع", sourceRoot._id, nodes, files, ctx)
      .catch(error => {
        this.logger.error(`asset image import ${job.id}: ${error instanceof Error ? error.message : String(error)}`);
        Object.assign(job, { state: "failed", error: error instanceof Error ? error.message : "تعذر استيراد الصور.", updatedAt: Date.now() });
      });
    return job;
  }

  async getAssetImageImport(targetProjectId: string, jobId: string, ctx: MvAccessContext) {
    const job = this.assetImageImportJobs.get(jobId);
    if (!job || job.targetProjectId !== targetProjectId || !ctx.userId || job.userId !== ctx.userId) {
      throw new NotFoundException("عملية الاستيراد غير موجودة.");
    }
    await this.loadProjectLightForAccess(await getMongoDb(), toId(targetProjectId), ctx);
    return job;
  }

  private async runAssetImageImport(
    job: { id: string; sourceProjectId: string; targetProjectId: string; userId: string;
      mode: "copy" | "move"; state: "running" | "completed" | "failed";
      foldersTotal: number; foldersDone: number; imagesTotal: number; imagesDone: number;
      error?: string; updatedAt: number },
    sourceName: string,
    sourceRootId: ObjectId,
    nodes: Array<{ id: ObjectId; parent: ObjectId | null; name: string; kind: "folder" | "asset"; asset?: AssetDoc }>,
    files: Array<{ _id: ObjectId; filename?: string; length?: number; metadata?: MvStoredFileMetadata }>,
    ctx: MvAccessContext,
  ) {
    const db = await getMongoDb();
    const sourceId = toId(job.sourceProjectId);
    const targetId = toId(job.targetProjectId);
    const targetRoot = await this.ensurePhotosRootFolder(db, targetId);
    const [targetItems, targetSubs, targetAssets] = await Promise.all([
      db.collection<MvItemDoc>(MV_ITEMS_COLLECTION)
        .find({ projectId: targetId, parent: targetRoot._id }).project({ name: 1 }).toArray(),
      db.collection<MvSubProjectDoc>(MV_SUBPROJECTS_COLLECTION)
        .find({ projectId: targetId, parent: targetRoot._id }).project({ name: 1 }).toArray(),
      db.collection<AssetDoc>(ASSETS_COLLECTION)
        .find({ projectId: targetId, parent: targetRoot._id, ...MV_PHOTO_FOLDER_FILTER }).project({ name: 1 }).toArray(),
    ]);
    const usedNames = new Set([...targetItems, ...targetSubs, ...targetAssets].map(row => row.name));
    const baseName = `صور من ${sourceName}`;
    let containerName = baseName;
    for (let n = 2; usedNames.has(containerName); n++) containerName = `${baseName} (${n})`;
    const container = await this.createSubProject(job.targetProjectId, containerName, ctx, targetRoot._id.toString(), { kind: "folder" });
    const mappedIds = new Map<string, string>([[sourceRootId.toString(), container._id]]);
    const copiedSourceKeys = new Set<string>();
    const createdTargetKeys = new Set<string>();
    let sourceCleanupStarted = false;
    const markImage = () => { job.imagesDone += 1; job.updatedAt = Date.now(); };
    const readGridImage = async (imageId: ObjectId) => {
      const file = await db.collection<{ _id: ObjectId; metadata?: MvStoredFileMetadata }>(MV_FILES_FILES_COLLECTION)
        .findOne({ _id: imageId, "metadata.projectId": sourceId });
      if (!file) return null;
      const stream = await this.openStoredProjectFileStream(db, file);
      const chunks: Buffer[] = [];
      for await (const chunk of stream as AsyncIterable<Buffer | Uint8Array>) chunks.push(Buffer.from(chunk));
      return { data: Buffer.concat(chunks), mimeType: file.metadata?.mimeType || "image/jpeg" };
    };
    const copyImage = async (image: unknown, targetAssetId: string, index: number, folderName: string): Promise<unknown> => {
      const raw = image && typeof image === "object" && !(image instanceof ObjectId)
        ? image as Record<string, unknown> : {};
      const url = typeof image === "string" && !ObjectId.isValid(image) ? image : typeof raw.url === "string" ? raw.url : "";
      const sourceKey = typeof raw.publicId === "string" ? raw.publicId : "";
      // An image document's _id identifies the image record, not necessarily a GridFS file.
      const oldId = image instanceof ObjectId ? image : typeof image === "string" && ObjectId.isValid(image)
        ? new ObjectId(image) : tryParseObjectId(String(raw.fileId ?? raw.gridFsFileId ?? raw._id ?? ""));
      const imageId = new ObjectId();
      let urlFileName = "";
      try { if (url) urlFileName = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? ""); }
      catch { urlFileName = ""; }
      const mimeExtension = imageExtensionFromMimeType(String(raw.mimeType ?? "image/jpeg")) ?? "jpg";
      const fileName = sanitizeUploadedFileName(urlFileName || `${folderName}-${index}.${mimeExtension}`);
      let uploaded: { key: string; url: string };
      let mimeType = typeof raw.mimeType === "string" ? raw.mimeType : "image/jpeg";
      if (sourceKey && url === this.inspectorSpaces.publicUrlForKey(sourceKey)) {
        uploaded = await this.inspectorSpaces.copyAssetImage({ sourceKey, projectId: job.targetProjectId,
          assetId: targetAssetId, imageId: imageId.toString(), fileName });
        copiedSourceKeys.add(sourceKey);
      } else {
        const fetched = (url ? await fetchExternalAssetImageBuffer(url) : null)
          ?? (oldId ? await readGridImage(oldId) : null);
        if (!fetched) throw new BadRequestException("تعذر قراءة إحدى صور المشروع المصدر.");
        mimeType = fetched.mimeType;
        uploaded = await this.inspectorSpaces.uploadAssetImage({ projectId: job.targetProjectId,
          assetId: targetAssetId, imageId: imageId.toString(), fileName, buffer: fetched.data, contentType: mimeType });
      }
      createdTargetKeys.add(uploaded.key);
      markImage();
      const { fileId: _sourceFileId, gridFsFileId: _sourceGridFsFileId, ...imageMetadata } = raw;
      return { ...imageMetadata, _id: imageId, url: uploaded.url, publicId: uploaded.key,
        mimeType, createdAt: raw.createdAt ?? new Date(),
        ...(raw.thumbnailUrl ? { thumbnailUrl: null } : {}) };
    };
    const copyImages = async (raw: unknown, targetAssetId: string, folderName: string): Promise<unknown> => {
      let index = 0;
      const visit = async (value: unknown): Promise<unknown> => {
        if (Array.isArray(value)) {
          const copied: unknown[] = [];
          for (const entry of value) copied.push(await visit(entry));
          return copied;
        }
        if (value && typeof value === "object" && !(value instanceof ObjectId) &&
          !("url" in value) && !("fileId" in value) && !("_id" in value)) {
          const result: Record<string, unknown> = {};
          for (const [key, entry] of Object.entries(value)) result[key] = await visit(entry);
          return result;
        }
        if (value == null) return value;
        index += 1;
        return copyImage(value, targetAssetId, index, folderName);
      };
      return visit(raw);
    };

    try {
    for (const node of nodes) {
      const parentId = mappedIds.get(node.parent?.toString() ?? "");
      if (!parentId) throw new BadRequestException("تعذر إنشاء شجرة مجلدات الصور.");
      const created = await this.createSubProject(job.targetProjectId, node.name, ctx, parentId, { kind: node.kind });
      mappedIds.set(node.id.toString(), created._id);
      if (node.asset) {
        const images = await copyImages(node.asset.images, created._id, node.name);
        const targetAssetId = toId(created._id);
        const shell = await db.collection<AssetDoc>(ASSETS_COLLECTION).findOne(
          { _id: targetAssetId, projectId: targetId, ...MV_PHOTO_FOLDER_FILTER },
        );
        if (!shell) throw new BadRequestException("تعذر إنشاء الأصل في المشروع الحالي.");
        // Keep the source asset's business data while assigning project-local IDs and ancestry.
        const cloned: AssetDoc = {
          ...node.asset,
          _id: targetAssetId,
          assetId: targetAssetId.toString(),
          val_tech_id: shell.val_tech_id ?? null,
          projectId: targetId,
          parent: toId(parentId),
          name: node.name,
          images,
          updatedAt: new Date(),
        };
        // These references belong to the source project's spreadsheet/tree.
        delete cloned.importId;
        delete (cloned as AssetDoc & { subProjectId?: ObjectId }).subProjectId;
        await db.collection<AssetDoc>(ASSETS_COLLECTION).replaceOne(
          { _id: targetAssetId, projectId: targetId, ...MV_PHOTO_FOLDER_FILTER }, cloned,
        );
      }
      job.foldersDone += 1;
      job.updatedAt = Date.now();
    }

    const targetBucket = this.getFilesBucket(db);
    for (const file of files) {
      const sourceMeta = file.metadata ?? { projectId: sourceId };
      const targetPicId = sourceMeta.picAssetId ? mappedIds.get(sourceMeta.picAssetId.toString()) : undefined;
      const targetSubId = sourceMeta.subProjectId ? mappedIds.get(sourceMeta.subProjectId.toString()) : undefined;
      const oldPath = sourceMeta.relativePath || file.filename || "image";
      const relativePath = sanitizeUploadedRelativePath(`${containerName}/${oldPath}`, file.filename || "image");
      const metadata: MvStoredFileMetadata = {
        ...sourceMeta, projectId: targetId, scope: "asset-images", relativePath,
        folderPath: folderPathFromRelativePath(relativePath), updatedAt: new Date(),
        ...(targetPicId ? { picAssetId: toId(targetPicId) } : {}),
        ...(!targetPicId ? { subProjectId: toId(targetSubId ?? container._id) } : {}),
      };
      delete metadata.storage;
      delete metadata.spacesKey;
      delete metadata.sourceUrl;
      if (!targetPicId) delete metadata.picAssetId;
      if (targetPicId) delete metadata.subProjectId;
      const sourceStream = await this.openStoredProjectFileStream(db, file);
      await new Promise<void>((resolve, reject) => {
        const upload = targetBucket.openUploadStream(file.filename || "image", { metadata });
        sourceStream.on("error", reject);
        upload.on("error", reject);
        upload.on("finish", () => resolve());
        sourceStream.pipe(upload);
      });
      markImage();
    }

    if (job.mode === "move") {
      sourceCleanupStarted = true;
      if (files.length > 0) await this.deleteStoredFiles(db, {
        _id: { $in: files.map(file => file._id) }, "metadata.projectId": sourceId,
      });
      const nodeIds = new Set(nodes.map(node => node.id.toString()));
      for (const node of nodes.filter(node => !node.parent || !nodeIds.has(node.parent.toString()))) {
        // نقل وليس حذفاً: المحتوى صار في المشروع الهدف، فلا يُسجَّل في السلة.
        await this.deleteSubProject(job.sourceProjectId, node.id.toString(), ctx, { hard: true });
      }
      for (const key of copiedSourceKeys) {
        try { await this.inspectorSpaces.deleteObject(key); }
        catch (error) { this.logger.warn(`asset image import cleanup: ${error instanceof Error ? error.message : String(error)}`); }
      }
    }
    job.state = "completed";
    job.updatedAt = Date.now();
    } catch (error) {
      if (!sourceCleanupStarted) {
        try { await this.deleteSubProject(job.targetProjectId, container._id, ctx, { hard: true }); }
        catch (cleanupError) {
          this.logger.warn(`asset image import rollback: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
        }
        for (const key of createdTargetKeys) {
          try { await this.inspectorSpaces.deleteObject(key); }
          catch (cleanupError) {
            this.logger.warn(`asset image import object rollback: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
          }
        }
      }
      throw error;
    }
  }

  private async openStoredProjectFileStream(
    db: Awaited<ReturnType<typeof getMongoDb>>,
    file: {
      _id: ObjectId;
      metadata?: MvStoredFileMetadata;
    },
  ): Promise<NodeJS.ReadableStream> {
    const spacesKey =
      file.metadata?.storage === "digitalocean" ? file.metadata.spacesKey?.trim() : undefined;
    const bucket = spacesKey ? null : this.getFilesBucket(db);
    const maxAttempts = 4;
    const self = this;

    async function* readWithResume(): AsyncGenerator<Buffer> {
      let offset = 0;
      let attempt = 0;
      for (;;) {
        attempt += 1;
        let source: NodeJS.ReadableStream;
        try {
          if (spacesKey) {
            const object = await self.inspectorSpaces.getObjectStream(
              spacesKey,
              offset > 0 ? { rangeHeader: `bytes=${offset}-` } : undefined,
            );
            source = object.stream;
          } else {
            source = bucket!.openDownloadStream(file._id, offset > 0 ? { start: offset } : undefined);
          }

          for await (const rawChunk of source as AsyncIterable<Buffer | Uint8Array>) {
            const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
            if (chunk.length === 0) continue;
            offset += chunk.length;
            yield chunk;
          }
          return;
        } catch (error) {
          const errName =
            error && typeof error === "object" && "name" in error
              ? String((error as { name?: unknown }).name || "")
              : "";
          const errCode =
            error && typeof error === "object" && "Code" in error
              ? String((error as { Code?: unknown }).Code || "")
              : "";
          const httpStatus =
            error &&
            typeof error === "object" &&
            "$metadata" in error &&
            (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
          // الملف غير موجود في Spaces — لا جدوى من إعادة المحاولة
          if (errName === "NoSuchKey" || errCode === "NoSuchKey" || httpStatus === 404) {
            throw new NotFoundException("ملف التخزين غير موجود أو تم حذفه.");
          }
          if (attempt >= maxAttempts) throw error;
          await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
        }
      }
    }

    return Readable.from(readWithResume(), { highWaterMark: 1024 * 1024 });
  }

  async getProjectFileDownload(projectId: string, fileId: string, ctx: MvAccessContext) {
    const db = await getMongoDb();
    const pid = toId(projectId);
    await this.loadProjectLightForAccess(db, pid, ctx);
    const fid = toId(fileId);
    const file = await this.getStoredFileDoc(db, pid, fid);

    return {
      file: mapStoredFileDoc(file),
      stream: await this.openStoredProjectFileStream(db, file),
    };
  }

  async deleteProjectFile(projectId: string, fileId: string, ctx: MvAccessContext) {
    const db = await getMongoDb();
    const pid = toId(projectId);
    const project = await this.loadProjectForAccess(db, pid, ctx);
    const fid = toId(fileId);
    let file: Awaited<ReturnType<typeof this.getStoredFileDoc>> | null = null;
    try {
      file = await this.getStoredFileDoc(db, pid, fid);
    } catch (err) {
      // حذف متساهل: الملف غير موجود أصلاً = نجاح (يتجنب فشل الواجهة بعد حذف متفائل/مكرر)
      if (err instanceof NotFoundException) {
        return { ok: true, alreadyGone: true };
      }
      throw err;
    }
    const pa = db.collection<AssetDoc>(ASSETS_COLLECTION);
    const folders = await pa
      .find({
        projectId: pid,
        ...MV_PHOTO_FOLDER_FILTER,
        ...picAssetImagesExistFilter(),
      })
      .project({ images: 1 })
      .toArray();
    const now = new Date();
    const ops: AnyBulkWriteOperation<AssetDoc>[] = [];
    const mediaRefs: Array<{ role: string; doc: unknown }> = [];
    // حذف نسخة معاينة يعني حذف صورتها: لو بقي رابطها داخل الأصل لعادت للظهور مع أول تصدير.
    const mirrorOf =
      file.metadata?.scope === "asset-images" &&
      file.metadata.picAssetId &&
      typeof file.metadata.sourceUrl === "string" &&
      file.metadata.sourceUrl.trim()
        ? assetImageMirrorKey(file.metadata.picAssetId, file.metadata.sourceUrl)
        : null;
    for (const folder of folders) {
      const matches = (image: unknown) => {
        if (picAssetImageMatchesFileId(image, fid)) return true;
        const external = mirrorOf ? picAssetExternalImageUrl(image) : null;
        return external != null && assetImageMirrorKey(folder._id, external.url) === mirrorOf;
      };
      const { next, changed } = removePicAssetImagesWhere(folder.images, matches);
      if (!changed) continue;
      for (const placement of locatePicAssetMedia(folder.images, matches)) {
        mediaRefs.push({ role: "mediaRef", doc: { picAssetId: folder._id, field: "images", ...placement } });
      }
      ops.push({
        updateOne: {
          filter: { _id: folder._id, projectId: pid },
          update: { $set: { images: next as never, updatedAt: now } },
        },
      });
    }

    // نقل إلى السلة بدل الإتلاف: الملف يُفصل عن المشروع ومراجعه داخل الأصول تُحفظ بمواضعها.
    // إن كانت الصورة نفسها أُزيلت للتو من قائمة الأصل (طلب سابق) يُلحق الملف بسجلها ليستعادا معاً.
    const meta = file.metadata;
    const isAssetImage = meta?.scope === "asset-images";
    const sibling = isAssetImage
      ? await db.collection<MvTrashEntry>(MV_TRASH_COLLECTION).findOne({
        projectId: pid, kind: "assetImage", "data.fileId": fid, hasFiles: { $ne: true },
      })
      : null;
    let trashId = sibling?._id;
    if (sibling) {
      await db.collection<MvTrashEntry>(MV_TRASH_COLLECTION).updateOne({ _id: sibling._id }, { $set: { hasFiles: true } });
    } else {
      trashId = new ObjectId();
      const picAssetId = tryCoerceToObjectId(meta?.picAssetId) ?? null;
      const folderId = picAssetId ? null : tryCoerceToObjectId(meta?.subProjectId) ?? null;
      await createMvTrashEntry(db, ctx, {
        _id: trashId,
        kind: isAssetImage ? "assetImage" : "projectFile",
        label: file.filename || meta?.relativePath || "file",
        location: (await this.folderNodeName(db, pid, picAssetId ?? folderId)) ?? (meta?.folderPath?.trim() || null),
        ...this.projectTrashScope(project),
        data: { fileId: fid, picAssetId, folderId },
        payload: mediaRefs,
        hasFiles: true,
      });
    }
    await detachMvFilesToTrash(db, trashId!, { _id: fid, "metadata.projectId": pid });
    if (ops.length > 0) {
      await pa.bulkWrite(ops, { ordered: false });
    }
    return { ok: true };
  }

  async listSheets(projectId: string, ctx: MvAccessContext, subProjectId?: string) {
    const db = await getMongoDb();
    const pid = toId(projectId);
    await this.loadProjectLightForAccess(db, pid, ctx);
    const filter: Record<string, unknown> = { projectId: pid };
    if (subProjectId) filter.subProjectId = toId(subProjectId);
    else filter.subProjectId = { $exists: false };

    const sheets = await db
      .collection<MvSheetDoc>(MV_SHEETS_COLLECTION)
      .aggregate<{
        _id: ObjectId;
        projectId: ObjectId;
        subProjectId?: ObjectId;
        name: string;
        headers: string[];
        sourceType: "file-import" | "manual";
        sourceFileName?: string;
        spreadsheetMeta?: MvSpreadsheetMeta;
        createdAt: Date;
        updatedAt: Date;
        rowCount: number;
      }>([
        { $match: filter },
        { $sort: { createdAt: -1 } },
        {
          $project: {
            projectId: 1,
            subProjectId: 1,
            name: 1,
            headers: 1,
            sourceType: 1,
            sourceFileName: 1,
            spreadsheetMeta: 1,
            createdAt: 1,
            updatedAt: 1,
            rowCount: {
              $cond: {
                if: { $gt: [mongoSafeArraySize("$rowValues"), 0] },
                then: mongoSafeArraySize("$rowValues"),
                else: mongoSafeArraySize("$rows"),
              },
            },
          },
        },
      ])
      .toArray();

    return sheets.map((s) => ({
      _id: s._id.toString(),
      projectId: s.projectId.toString(),
      subProjectId: s.subProjectId?.toString(),
      name: s.name,
      headers: s.headers,
      rows: [] as Record<string, string | number | null>[],
      rowCount: s.rowCount,
      sourceType: s.sourceType,
      sourceFileName: s.sourceFileName,
      spreadsheetMeta: s.spreadsheetMeta,
      createdAt: s.createdAt.toISOString(),
      updatedAt: s.updatedAt.toISOString(),
    }));
  }

  async getSheet(id: string, ctx: MvAccessContext) {
    const db = await getMongoDb();
    const _id = toId(id);
    const s = await db.collection<MvSheetDoc>(MV_SHEETS_COLLECTION).findOne({ _id });
    if (!s) throw new NotFoundException("Sheet not found");
    await this.loadProjectLightForAccess(db, s.projectId, ctx);

    const rows =
      s.rowValues && s.rowValues.length > 0
        ? rowValuesToRecords(s.headers, s.rowValues)
        : (s.rows ?? []);

    const rowCount = rows.length;

    return {
      _id: s._id.toString(),
      projectId: s.projectId.toString(),
      subProjectId: s.subProjectId?.toString(),
      name: s.name,
      headers: s.headers,
      rows,
      rowCount,
      sourceType: s.sourceType,
      sourceFileName: s.sourceFileName,
      spreadsheetMeta: s.spreadsheetMeta,
      createdAt: s.createdAt.toISOString(),
      updatedAt: s.updatedAt.toISOString(),
    };
  }

  async createSheet(
    body: {
      projectId: string;
      subProjectId?: string;
      name: string;
      headers: string[];
      rows: Record<string, string | number | null>[];
      sourceType: "file-import" | "manual";
      sourceFileName?: string;
      spreadsheetMeta?: MvSpreadsheetMeta;
    },
    ctx: MvAccessContext,
  ) {
    // مدخلات غير صحيحة: ‎400‎ لا ‎500‎
    if (typeof body.name !== "string" || !body.name.trim()) throw new BadRequestException("Sheet name required");
    if (typeof body.projectId !== "string") throw new BadRequestException("projectId required");
    if (body.subProjectId != null && typeof body.subProjectId !== "string") throw new BadRequestException("Invalid subProjectId");
    if (body.headers != null && !Array.isArray(body.headers)) throw new BadRequestException("Invalid headers");
    if (body.rows != null && !Array.isArray(body.rows)) throw new BadRequestException("Invalid rows");
    const db = await getMongoDb();
    const projectOid = toId(body.projectId);
    await this.loadProjectLightForAccess(db, projectOid, ctx);
    // المجلد الفرعي لازم يكون تبع نفس المشروع
    if (body.subProjectId) {
      const subOid = toId(body.subProjectId);
      const owned =
        (await db.collection(MV_SUBPROJECTS_COLLECTION).findOne({ _id: subOid, projectId: projectOid }, { projection: { _id: 1 } })) ??
        (await db.collection(MV_ITEMS_COLLECTION).findOne({ _id: subOid, projectId: projectOid }, { projection: { _id: 1 } })) ??
        (await db.collection(ASSETS_COLLECTION).findOne({ _id: subOid, projectId: projectOid, ...MV_PHOTO_FOLDER_FILTER }, { projection: { _id: 1 } }));
      if (!owned) throw new NotFoundException("Sub-project not found");
    }
    const now = new Date();
    const headers = body.headers || [];
    const rowValues = recordsToRowValues(headers, body.rows || []);
    const spreadsheetMeta = sanitizeSpreadsheetMeta(
      body.spreadsheetMeta,
      rowValues.length,
      headers.length,
    );
    const doc: Omit<MvSheetDoc, "_id"> = {
      projectId: projectOid,
      ...(body.subProjectId ? { subProjectId: toId(body.subProjectId) } : {}),
      name: body.name.trim(),
      headers,
      rowValues,
      sourceType: body.sourceType || "manual",
      sourceFileName: body.sourceFileName,
      ...(spreadsheetMeta ? { spreadsheetMeta } : {}),
      createdAt: now,
      updatedAt: now,
    };
    const { insertedId } = await db.collection(MV_SHEETS_COLLECTION).insertOne(doc as MvSheetDoc);
    return {
      _id: insertedId.toString(),
      projectId: doc.projectId.toString(),
      subProjectId: (doc.subProjectId as ObjectId | undefined)?.toString(),
      name: doc.name,
      headers: doc.headers,
      rows: [] as Record<string, string | number | null>[],
      rowCount: rowValues.length,
      sourceType: doc.sourceType,
      sourceFileName: doc.sourceFileName,
      spreadsheetMeta: doc.spreadsheetMeta,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
  }

  async updateSheet(
    id: string,
    body: {
      name?: string;
      headers?: string[];
      rows?: Record<string, string | number | null>[];
      spreadsheetMeta?: MvSpreadsheetMeta;
    },
    ctx: MvAccessContext,
  ) {
    const db = await getMongoDb();
    const _id = toId(id);
    const existingSheet = await db.collection<MvSheetDoc>(MV_SHEETS_COLLECTION).findOne({ _id });
    if (!existingSheet) throw new NotFoundException("Sheet not found");
    await this.loadProjectLightForAccess(db, existingSheet.projectId, ctx);
    const now = new Date();
    const $set: Record<string, unknown> = { updatedAt: now };
    const $unset: Record<string, "" | 1> = {};
    if (body.name) $set.name = body.name.trim();
    if (body.headers) $set.headers = body.headers;
    if (body.rows && body.headers) {
      $set.rowValues = recordsToRowValues(body.headers, body.rows);
      $unset.rows = "";
    } else if (body.rows && !body.headers) {
      const h = existingSheet.headers;
      $set.rowValues = recordsToRowValues(h, body.rows);
      $unset.rows = "";
    }

    if (body.spreadsheetMeta !== undefined) {
      const metaHeaders = body.headers;
      const metaRows = body.rows;
      let headerCount = metaHeaders?.length;
      let rowCount = metaRows?.length;
      if (headerCount === undefined || rowCount === undefined) {
        headerCount ??= existingSheet.headers.length;
        rowCount ??= existingSheet.rowValues?.length ?? existingSheet.rows?.length ?? 0;
      }
      const spreadsheetMeta = sanitizeSpreadsheetMeta(
        body.spreadsheetMeta,
        rowCount,
        headerCount,
      );
      if (spreadsheetMeta) $set.spreadsheetMeta = spreadsheetMeta;
      else $unset.spreadsheetMeta = "";
    }

    const updatePayload: Record<string, unknown> = { $set };
    if (Object.keys($unset).length) {
      updatePayload.$unset = $unset;
    }

    // حذف عمود = رؤوس جديدة كلها من القديمة مع نقص: الأعمدة المحذوفة تنتقل إلى السلة بقيمها.
    const previousHeaders = existingSheet.headers ?? [];
    if (body.headers && body.headers.length < previousHeaders.length &&
        body.headers.every((header) => previousHeaders.includes(header))) {
      const project = await this.loadProjectForAccess(db, existingSheet.projectId, ctx);
      const previousRows = existingSheet.rowValues ??
        recordsToRowValues(previousHeaders, existingSheet.rows ?? []);
      for (const [index, header] of previousHeaders.entries()) {
        if (body.headers.includes(header)) continue;
        await createMvTrashEntry(db, ctx, {
          kind: "sheetColumn",
          label: header,
          location: existingSheet.name,
          ...this.projectTrashScope(project),
          data: { sheetId: _id, header, index },
          payload: [{ role: "column", doc: { values: previousRows.map((row) => row[index] ?? null) } }],
        });
      }
    }

    const updated = await db
      .collection<MvSheetDoc>(MV_SHEETS_COLLECTION)
      .findOneAndUpdate({ _id }, updatePayload as never, { returnDocument: "after" });
    if (!updated) throw new NotFoundException("Sheet not found");

    const rowCount =
      updated.rowValues?.length ?? updated.rows?.length ?? 0;

    return {
      _id: updated._id.toString(),
      projectId: updated.projectId.toString(),
      subProjectId: updated.subProjectId?.toString(),
      name: updated.name,
      headers: updated.headers,
      rows: [] as Record<string, string | number | null>[],
      rowCount,
      sourceType: updated.sourceType,
      sourceFileName: updated.sourceFileName,
      spreadsheetMeta: updated.spreadsheetMeta,
      createdAt: updated.createdAt.toISOString(),
      updatedAt: updated.updatedAt.toISOString(),
    };
  }

  async deleteSheet(id: string, ctx: MvAccessContext) {
    const db = await getMongoDb();
    const _id = toId(id);
    const sheet = await db.collection<MvSheetDoc>(MV_SHEETS_COLLECTION).findOne({ _id });
    if (!sheet) throw new NotFoundException("Sheet not found");
    const project = await this.loadProjectForAccess(db, sheet.projectId, ctx);
    await createMvTrashEntry(db, ctx, {
      kind: "sheet",
      label: sheet.name,
      location: await this.folderNodeName(db, sheet.projectId, sheet.subProjectId),
      ...this.projectTrashScope(project),
      data: { folderId: sheet.subProjectId ?? null },
      docs: [{ collection: MV_SHEETS_COLLECTION, doc: sheet }],
    });
    const del = await db.collection(MV_SHEETS_COLLECTION).deleteOne({ _id });
    if (del.deletedCount === 0) throw new NotFoundException("Sheet not found");
    return { ok: true };
  }

  /** Delete every sheet for the project (root) or for one sub-project when subProjectId is set */
  async deleteAllSheets(projectId: string, ctx: MvAccessContext, subProjectId?: string) {
    const db = await getMongoDb();
    const pid = toId(projectId);
    const project = await this.loadProjectForAccess(db, pid, ctx);
    const filter: Record<string, unknown> = { projectId: pid };
    if (subProjectId) filter.subProjectId = toId(subProjectId);
    else filter.subProjectId = { $exists: false };

    const sheets = await db.collection<MvSheetDoc>(MV_SHEETS_COLLECTION).find(filter).toArray();
    if (sheets.length > 0) {
      const folderId = subProjectId ? toId(subProjectId) : null;
      await createMvTrashEntry(db, ctx, {
        kind: "sheet",
        label: sheets.length === 1 ? sheets[0]!.name : sheets.map((sheet) => sheet.name).join("، "),
        location: await this.folderNodeName(db, pid, folderId),
        ...this.projectTrashScope(project),
        count: sheets.length,
        data: { folderId },
        docs: sheets.map((doc) => ({ collection: MV_SHEETS_COLLECTION, doc })),
      });
    }
    const result = await db.collection(MV_SHEETS_COLLECTION).deleteMany(filter);
    return { ok: true, deletedCount: result.deletedCount };
  }

  /* ───────── Header Options ───────── */

  listProjectWorkflowStatuses() {
    return MV_PROJECT_WORKFLOW_STATUSES.map((value) => ({
      value,
      labelAr: MV_PROJECT_WORKFLOW_STATUS_META[value].labelAr,
      labelEn: MV_PROJECT_WORKFLOW_STATUS_META[value].labelEn,
    }));
  }

  async listHeaderOptions() {
    const db = await getMongoDb();
    const options = await db
      .collection<MvHeaderOptionDoc>(MV_HEADER_OPTIONS_COLLECTION)
      .find({})
      .sort({ name: 1 })
      .toArray();
    return options.map((o) => ({ _id: o._id.toString(), name: o.name }));
  }

  async addHeaderOption(name: string) {
    const n = name?.trim();
    if (!n) throw new BadRequestException("Header name is required");
    const db = await getMongoDb();
    const existing = await db
      .collection<MvHeaderOptionDoc>(MV_HEADER_OPTIONS_COLLECTION)
      .findOne({ name: n });
    if (existing) return { _id: existing._id.toString(), name: existing.name };

    const { insertedId } = await db
      .collection(MV_HEADER_OPTIONS_COLLECTION)
      .insertOne({ name: n } as unknown as MvHeaderOptionDoc);
    return { _id: insertedId.toString(), name: n };
  }
}
