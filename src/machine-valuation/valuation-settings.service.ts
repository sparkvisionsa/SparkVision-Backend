import { BadRequestException, Injectable, UnauthorizedException } from "@nestjs/common";
import type { ObjectId } from "mongodb";
import { getMongoDb } from "../server/mongodb";
import { cloneMongoSafeJson } from "./machine-valuation.service";
import type { MvAccessContext } from "./types";
import { skipStartupMaintenance } from "@/server/startup-maintenance";

/**
 * «إعدادات التقييم» الخاصة بكل مستخدم: القوائم المنسدلة (الحالات، الفئات، أنواع الأصول)
 * وأعمدة جداول الأصل والمقارنات والتكلفة وعناوينها وشكلها — بدون أي قيم للأصول.
 * تُطبَّق تلقائيًا على المشاريع الجديدة، ويمكن تطبيقها على مشروع قائم من صفحة «تقييم الأصول».
 */
const COLLECTION = "mv_valuation_settings";
const MAX_JSON_CHARS = 1_000_000;
const MAX_SOURCE_CHARS = 200;

type SettingsRecord = {
  _id?: ObjectId;
  ownerId: string;
  companyId: string | null;
  settings: Record<string, unknown>;
  /** من أين حُفظت آخر مرة (اسم المشروع أو «صفحة الإعدادات»). */
  source: string | null;
  createdAt: Date;
  updatedAt: Date;
};

function ownerOf(context: MvAccessContext) {
  if (!context.userId) throw new UnauthorizedException("يجب تسجيل الدخول لاستخدام إعدادات التقييم.");
  return { ownerId: context.userId, companyId: context.companyId ?? null };
}

function sanitizeSettings(raw: unknown): Record<string, unknown> {
  let value = raw;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      throw new BadRequestException("إعدادات التقييم ليست JSON صالحًا.");
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new BadRequestException("إعدادات التقييم يجب أن تكون كائنًا.");
  }
  const cleaned = cloneMongoSafeJson(value) as Record<string, unknown>;
  if (cleaned.v !== 1) throw new BadRequestException("إصدار إعدادات التقييم غير مدعوم.");
  if (JSON.stringify(cleaned).length > MAX_JSON_CHARS) {
    throw new BadRequestException("إعدادات التقييم أكبر من الحد المسموح.");
  }
  return cleaned;
}

@Injectable()
export class ValuationSettingsService {
  private ready?: Promise<void>;

  private async collection() {
    const db = await getMongoDb();
    if (!this.ready) {
      this.ready = skipStartupMaintenance() ? Promise.resolve() : db
        .collection(COLLECTION)
        .createIndex({ ownerId: 1, companyId: 1 }, { unique: true })
        .then(() => undefined)
        .catch((error) => {
          this.ready = undefined;
          throw error;
        });
    }
    await this.ready;
    return db.collection<SettingsRecord>(COLLECTION);
  }

  private dto(record: SettingsRecord | null) {
    if (!record) return { settings: null, source: null, updatedAt: null };
    return {
      settings: record.settings,
      source: record.source ?? null,
      updatedAt: record.updatedAt.toISOString(),
    };
  }

  async get(context: MvAccessContext) {
    const owner = ownerOf(context);
    const record = await (await this.collection()).findOne(owner);
    return this.dto(record);
  }

  async save(context: MvAccessContext, body: unknown) {
    const owner = ownerOf(context);
    const input = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
    const settings = sanitizeSettings(input.settings);
    const source =
      typeof input.source === "string" && input.source.trim() ? input.source.trim().slice(0, MAX_SOURCE_CHARS) : null;
    const now = new Date();
    const record = await (await this.collection()).findOneAndUpdate(
      owner,
      { $set: { settings, source, updatedAt: now }, $setOnInsert: { ...owner, createdAt: now } },
      { upsert: true, returnDocument: "after" },
    );
    return this.dto(record);
  }

  async reset(context: MvAccessContext) {
    const owner = ownerOf(context);
    await (await this.collection()).deleteOne(owner);
    return this.dto(null);
  }
}
