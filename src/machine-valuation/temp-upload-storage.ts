import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { promises as fsp, mkdir } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request, Response } from "express";
import { diskStorage, type StorageEngine } from "multer";
import type { Observable } from "rxjs";

/**
 * رفع الملفات الكبيرة إلى ملفات مؤقتة على القرص بدل الذاكرة: طلب فيه مئات الصور (أو ملف 750 م.ب)
 * لا يُحمَّل كله في الذاكرة مرة واحدة. الخدمات تقرأ كل ملف من ‎file.path‎ عند معالجته.
 * الملفات المؤقتة تُحذف بعد انتهاء الطلب (‎RemoveTempUploadsInterceptor‎)، وما بقي منها بعد توقف
 * مفاجئ يُحذف بعد 6 ساعات.
 */
export const TEMP_UPLOAD_DIR = join(tmpdir(), "spark-vision-uploads");
const ORPHAN_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
let lastSweep = 0;

export function tempUploadStorage(): StorageEngine {
  return diskStorage({
    destination: (_req, _file, cb) => mkdir(TEMP_UPLOAD_DIR, { recursive: true }, (error) => cb(error ?? null, TEMP_UPLOAD_DIR)),
    filename: (_req, _file, cb) => cb(null, `${Date.now()}-${randomUUID()}.upload`),
  });
}

function uploadedFiles(req: Request): Express.Multer.File[] {
  const files = (req as Request & { files?: unknown }).files;
  const list: Express.Multer.File[] = [];
  if (req.file) list.push(req.file);
  if (Array.isArray(files)) list.push(...(files as Express.Multer.File[]));
  else if (files && typeof files === "object") {
    for (const group of Object.values(files as Record<string, Express.Multer.File[]>)) list.push(...group);
  }
  return list;
}

async function sweepOrphans() {
  const now = Date.now();
  if (now - lastSweep < SWEEP_INTERVAL_MS) return;
  lastSweep = now;
  const names = await fsp.readdir(TEMP_UPLOAD_DIR).catch(() => [] as string[]);
  for (const name of names) {
    const path = join(TEMP_UPLOAD_DIR, name);
    const stat = await fsp.stat(path).catch(() => null);
    if (stat?.isFile() && now - stat.mtimeMs > ORPHAN_MAX_AGE_MS) await fsp.unlink(path).catch(() => undefined);
  }
}

/** يحذف ملفات الطلب المؤقتة عند انتهائه (نجح أو فشل أو انقطع). يوضع قبل ‎File(s)Interceptor‎. */
@Injectable()
export class RemoveTempUploadsInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    res.once("close", () => {
      for (const file of uploadedFiles(req)) {
        if (file.path) void fsp.unlink(file.path).catch(() => undefined);
      }
    });
    void sweepOrphans().catch(() => undefined);
    return next.handle();
  }
}

/** محتوى ملف مرفوع، من الذاكرة أو من ملفه المؤقت. */
export async function uploadedFileBuffer(file: Express.Multer.File): Promise<Buffer> {
  if (file.buffer?.length || !file.path) return file.buffer;
  return fsp.readFile(file.path);
}
