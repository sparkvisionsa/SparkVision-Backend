import { BadRequestException, Injectable, NotFoundException, OnModuleDestroy, UnauthorizedException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request } from "express";
import type { MvAccessContext } from "../types";
import { TAQEEM_REPORT_PDF_MAX_BYTES, TaqeemService } from "./taqeem.service";

/**
 * اعتماد ملف PDF «قيمة» على أجزاء، بنفس بروتوكول رفع ملفات الدعم (‎support-files.service.ts‎):
 * طلب كل جزء أقل من حد دالة الواجهة على Vercel (‎4.5‎ ميجا)، فيعتمد ملف أكبر منه من موقع سبارك.
 *  - ‎POST uploads‎ {name, size} → {uploadId, chunkSize}.
 *  - ‎PATCH uploads/:uploadId‎: جزء خام بالترتيب (‎X-Upload-Offset‎ و‎X-Upload-Length‎).
 *  - ‎POST uploads/:uploadId/complete‎ {ageMs | capturedAt}: يجمّع الملف ويعتمده بـ ‎TaqeemService.approveReportPdf‎ نفسه.
 *  - ‎DELETE uploads/:uploadId‎: إلغاء.
 * الجلسة مربوطة بالمستخدم والمشروع، في ذاكرة الخادم (لا وثائق في قاعدة البيانات)، والأجزاء في ملف مؤقت تحت ‎tmpdir‎
 * يُحذف عند الإكمال أو الإلغاء أو بعد ساعة بلا نشاط. المسار القديم (ملف واحد) باقٍ كما هو لفاليو تك.
 */
export const TAQEEM_REPORT_PDF_CHUNK_BYTES = 3 * 1024 * 1024;
export const TAQEEM_REPORT_PDF_TEMP_DIR = join(tmpdir(), "spark-taqeem-report-pdf-uploads");
const UPLOAD_IDLE_MS = 60 * 60_000;
const SWEEP_EVERY_MS = 10 * 60_000;
/** رفع رابع لنفس المستخدم يلغي أقدم رفع مفتوح له، فلا تتراكم ملفات مؤقتة كبيرة. */
const MAX_OPEN_PER_USER = 3;
const UPLOAD_ID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const SIZE_MESSAGE = `حجم الملف يجب أن يكون بين 1 بايت و${Math.round(TAQEEM_REPORT_PDF_MAX_BYTES / 1024 / 1024)} ميجابايت`;

type ReportPdfUpload = {
  id: string; projectId: string; userId: string; name: string; size: number; offset: number; path: string;
  writing: boolean; createdAt: number; expiresAt: number;
};

const projectKey = (projectId: string) => String(projectId ?? "").trim().toLowerCase();
const userKey = (ctx: MvAccessContext) => String(ctx.userId ?? "");

@Injectable()
export class TaqeemReportPdfUploadsService implements OnModuleDestroy {
  private readonly uploads = new Map<string, ReportPdfUpload>();
  private timer?: NodeJS.Timeout;

  constructor(private readonly taqeem: TaqeemService) {}

  /** الجلسات في الذاكرة تضيع مع إيقاف الخادم، فتُحذف ملفاتها المؤقتة معه. */
  async onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await Promise.all([...this.uploads.values()].map((upload) => this.drop(upload)));
  }

  async begin(projectId: string, ctx: MvAccessContext, raw: unknown) {
    if (!userKey(ctx)) throw new UnauthorizedException("يجب تسجيل الدخول.");
    await this.taqeem.assertReportPdfAccess(projectId, ctx);
    const body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const size = Number(body.size);
    if (!Number.isSafeInteger(size) || size < 1 || size > TAQEEM_REPORT_PDF_MAX_BYTES) throw new BadRequestException(SIZE_MESSAGE);
    const name = String(body.name ?? "report.pdf").replace(/[\\/\r\n\u0000-\u001f]/g, "_").slice(0, 160) || "report.pdf";
    this.startSweeping();
    await this.sweep();
    const mine = [...this.uploads.values()].filter((u) => u.userId === userKey(ctx) && !u.writing).sort((a, b) => a.createdAt - b.createdAt);
    for (const old of mine.slice(0, Math.max(0, mine.length - MAX_OPEN_PER_USER + 1))) await this.drop(old);
    const id = randomUUID();
    await mkdir(TAQEEM_REPORT_PDF_TEMP_DIR, { recursive: true });
    const path = join(TAQEEM_REPORT_PDF_TEMP_DIR, `upload-${id}.tmp`);
    const handle = await open(path, "wx");
    await handle.close();
    const now = Date.now();
    this.uploads.set(id, {
      id, projectId: projectKey(projectId), userId: userKey(ctx), name, size, offset: 0, path, writing: false,
      createdAt: now, expiresAt: now + UPLOAD_IDLE_MS,
    });
    return { uploadId: id, chunkSize: TAQEEM_REPORT_PDF_CHUNK_BYTES };
  }

  async append(projectId: string, ctx: MvAccessContext, uploadId: string, req: Request) {
    if (!UPLOAD_ID.test(uploadId)) throw new NotFoundException("جلسة الرفع غير موجودة");
    const length = Number(req.headers["x-upload-length"]);
    const offset = Number(req.headers["x-upload-offset"]);
    if (!Number.isSafeInteger(length) || length < 1 || length > TAQEEM_REPORT_PDF_CHUNK_BYTES || !Number.isSafeInteger(offset) || offset < 0) {
      throw new BadRequestException("جزء الرفع غير صالح");
    }
    const upload = this.find(projectId, ctx, uploadId);
    if (!upload || upload.writing || upload.offset !== offset || upload.expiresAt <= Date.now()) {
      throw new BadRequestException("تعذر متابعة الرفع؛ أعد المحاولة من البداية");
    }
    if (offset + length > upload.size) throw new BadRequestException("حجم أجزاء الملف أكبر من الحجم المعلن");
    upload.writing = true;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    let written = 0;
    try {
      handle = await open(upload.path, "r+");
      for await (const value of req) {
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value as Uint8Array);
        written += chunk.length;
        if (written > length) throw new BadRequestException("حجم جزء الرفع غير صالح");
        await handle.write(chunk, 0, chunk.length, offset + written - chunk.length);
      }
      if (written !== length) throw new BadRequestException("لم يصل جزء الرفع كاملاً");
      upload.offset = offset + written;
      upload.writing = false;
      upload.expiresAt = Date.now() + UPLOAD_IDLE_MS;
      return { offset: upload.offset };
    } catch (error) {
      await handle?.close().catch(() => undefined);
      handle = undefined;
      await this.drop(upload);
      throw error;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  /** يجمّع الملف ويعتمده بالمنطق نفسه للمسار القديم: فحص PDF، وعمر الملف (‎ageMs‎/‎capturedAt‎)، واستبدال النسخة السابقة. */
  async complete(projectId: string, ctx: MvAccessContext, uploadId: string, body: unknown) {
    const upload = UPLOAD_ID.test(uploadId) ? this.find(projectId, ctx, uploadId) : undefined;
    if (!upload || upload.writing || upload.offset !== upload.size) throw new BadRequestException("لم يكتمل رفع الملف");
    this.uploads.delete(upload.id);
    try {
      const buffer = await readFile(upload.path);
      if (buffer.length !== upload.size) throw new BadRequestException("لم يكتمل رفع الملف");
      const file = { buffer, originalname: upload.name, mimetype: "application/pdf", size: buffer.length } as Express.Multer.File;
      return await this.taqeem.approveReportPdf(projectId, ctx, file, body);
    } finally {
      await rm(upload.path, { force: true }).catch(() => undefined);
    }
  }

  async cancel(projectId: string, ctx: MvAccessContext, uploadId: string) {
    const upload = UPLOAD_ID.test(uploadId) ? this.find(projectId, ctx, uploadId) : undefined;
    if (upload) await this.drop(upload);
    return { ok: true };
  }

  private find(projectId: string, ctx: MvAccessContext, uploadId: string): ReportPdfUpload | undefined {
    const upload = this.uploads.get(uploadId.toLowerCase());
    return upload && upload.projectId === projectKey(projectId) && !!upload.userId && upload.userId === userKey(ctx) ? upload : undefined;
  }

  private async drop(upload: ReportPdfUpload) {
    this.uploads.delete(upload.id);
    await rm(upload.path, { force: true }).catch(() => undefined);
  }

  private startSweeping() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.sweep(), SWEEP_EVERY_MS);
    this.timer.unref();
  }

  /** جلسات بلا نشاط ساعة، وملفات مؤقتة يتيمة (من تشغيل سابق للخادم). الملفات المؤقتة فقط: لا قاعدة بيانات. */
  private async sweep() {
    const now = Date.now();
    for (const upload of [...this.uploads.values()]) if (!upload.writing && upload.expiresAt <= now) await this.drop(upload);
    try {
      const live = new Set([...this.uploads.values()].map((upload) => upload.path));
      for (const entry of await readdir(TAQEEM_REPORT_PDF_TEMP_DIR, { withFileTypes: true })) {
        if (!entry.isFile() || !/^upload-[a-f\d-]{36}\.tmp$/i.test(entry.name)) continue;
        const path = join(TAQEEM_REPORT_PDF_TEMP_DIR, entry.name);
        if (!live.has(path) && (await stat(path)).mtimeMs < now - UPLOAD_IDLE_MS) await rm(path, { force: true });
      }
    } catch {
      /* المجلد لم يُنشأ بعد، أو سيُعاد التنظيف في الدورة التالية */
    }
  }
}
