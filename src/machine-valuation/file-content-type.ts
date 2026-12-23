import { closeSync, openSync, readSync } from "node:fs";
import type { Response } from "express";

/**
 * نوع الملف المرفوع من محتواه لا مما يقوله المتصفح، وعرضه بأمان من نفس النطاق.
 *
 * - الأنواع التي تُعرض في الصفحة (‎inline‎): الصور العادية وPDF، والصوت والفيديو (لا تنفّذ سكربتًا،
 *   وتُعرض في المعرض كما هي اليوم). كل ما عداها يُنزَّل (‎attachment‎).
 * - ‎SVG‎ و‎HTML‎ وما يشبهها لا تُعرض أبدًا: تُخزَّن وتُرسَل ‎application/octet-stream‎.
 */

const OCTET = "application/octet-stream";

const INLINE_TYPES = new Set([
  "image/jpeg", "image/png", "image/gif", "image/webp", "image/bmp", "image/avif",
  "application/pdf",
]);

/** نصوص تنفّذ سكربتًا إن فُتحت صفحةً. */
function isActiveType(type: string): boolean {
  return /html|xml|svg|script|ecmascript|multipart\/x-mixed-replace/.test(type);
}

function isInlineType(type: string): boolean {
  return INLINE_TYPES.has(type) || type.startsWith("video/") || type.startsWith("audio/");
}

const ascii = (head: Buffer, start: number, end: number) => head.subarray(start, end).toString("latin1");

/** النوع من أول بايتات الملف، أو ‎null‎ إن لم يكن من الأنواع المعروفة هنا. */
export function sniffContentType(head: Buffer): string | null {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (ascii(head, 0, 4) === "GIF8") return "image/gif";
  if (ascii(head, 0, 4) === "RIFF" && ascii(head, 8, 12) === "WEBP") return "image/webp";
  if (ascii(head, 0, 4) === "RIFF" && ascii(head, 8, 12) === "WAVE") return "audio/wav";
  if (ascii(head, 0, 2) === "BM" && head.length >= 14) return "image/bmp";
  if (ascii(head, 0, 4) === "II*\0" || ascii(head, 0, 4) === "MM\0*") return "image/tiff";
  if (ascii(head, 0, 5) === "%PDF-") return "application/pdf";
  if (ascii(head, 0, 4) === "OggS") return "audio/ogg";
  if (ascii(head, 0, 3) === "ID3") return "audio/mpeg";
  if (ascii(head, 0, 4) === "fLaC") return "audio/flac";
  if (ascii(head, 0, 5) === "#!AMR") return "audio/amr";
  if (head.length >= 2 && head[0] === 0xff && (head[1]! & 0xf6) === 0xf0) return "audio/aac";
  if (head.length >= 2 && head[0] === 0xff && (head[1]! & 0xe0) === 0xe0) return "audio/mpeg";
  if (head.length >= 4 && head.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return "video/webm";
  if (ascii(head, 4, 8) === "ftyp") {
    const brand = ascii(head, 8, 12).toLowerCase();
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (["heic", "heix", "hevc", "hevx", "mif1", "msf1"].includes(brand)) return "image/heic";
    if (brand.startsWith("m4a")) return "audio/mp4";
    if (brand === "qt  ") return "video/quicktime";
    return "video/mp4";
  }
  return null;
}

function readHead(file: { buffer?: Buffer; path?: string }): Buffer {
  if (file.buffer?.length) return file.buffer.subarray(0, 64);
  if (!file.path) return Buffer.alloc(0);
  const head = Buffer.alloc(64);
  const fd = openSync(file.path, "r");
  try {
    return head.subarray(0, readSync(fd, head, 0, head.length, 0));
  } finally {
    closeSync(fd);
  }
}

/**
 * النوع الذي يُحفظ للملف: المكتشف من محتواه إن عُرف. وإلا يبقى نوع المتصفح إلا إن كان صورة أو PDF
 * أو صوتًا أو فيديو لا يطابقه المحتوى، أو نوعًا نشطًا (‎HTML/SVG/XML‎): فيُحفظ ‎application/octet-stream‎.
 */
export function uploadedContentType(head: Buffer, claimed: string | null | undefined): string {
  const sniffed = sniffContentType(head);
  const type = String(claimed ?? "").split(";")[0]!.trim().toLowerCase();
  const valid = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(type) && !isActiveType(type);
  if (sniffed) {
    // نفس العائلة (صورة/صورة، صوت/فيديو بنفس الحاوية): يبقى نوع المتصفح كما هو اليوم (‎audio/webm‎ مثلًا).
    return valid && family(type) === family(sniffed) ? type : sniffed;
  }
  if (!valid) return OCTET;
  // صورة أو PDF لا يطابقه المحتوى: لا يُعرض. الصوت والفيديو بصيغ غير مكتشفة هنا يبقيان (لا ينفّذان سكربتًا).
  if (type.startsWith("image/") || type === "application/pdf") return OCTET;
  return type;
}

function family(type: string): string {
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("audio/") || type.startsWith("video/")) return "media";
  return type;
}

/** يصحح ‎mimetype‎ الملفات المرفوعة في مكانها (قبل تمريرها للخدمات التي تخزنه). */
export function normalizeUploadedFileTypes<T extends { mimetype: string; buffer?: Buffer; path?: string }>(
  files: T | T[] | null | undefined,
): void {
  for (const file of Array.isArray(files) ? files : files ? [files] : []) {
    file.mimetype = uploadedContentType(readHead(file), file.mimetype);
  }
}

/** ‎Content-Disposition‎ بالاسم الأصلي (ASCII احتياطي + ‎UTF-8‎). */
function disposition(kind: "inline" | "attachment", fileName: string): string {
  return `${kind}; filename="file"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

/**
 * رؤوس عرض ملف مخزن: ‎inline‎ للأنواع الآمنة فقط، و‎nosniff‎ دائمًا، و‎CSP sandbox‎ لكل ما ليس PDF
 * (‎Chrome‎ يرفض عرض PDF داخل مستند ‎sandbox‎).
 */
export function setStoredFileHeaders(
  res: Response,
  storedType: string | null | undefined,
  fileName: string,
  options: { attachment?: boolean } = {},
): void {
  const raw = String(storedType ?? "").split(";")[0]!.trim().toLowerCase();
  const type = !raw || isActiveType(raw) ? OCTET : raw;
  const inline = !options.attachment && isInlineType(type);
  res.setHeader("Content-Type", type);
  res.setHeader("Content-Disposition", disposition(inline ? "inline" : "attachment", fileName));
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (type !== "application/pdf") {
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox",
    );
  }
}
