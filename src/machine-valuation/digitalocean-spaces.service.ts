import { Injectable, InternalServerErrorException, Logger } from "@nestjs/common";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  HeadObjectCommand,
  ListPartsCommand,
  ListObjectsV2Command,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { Readable } from "node:stream";
import { createReadStream } from "node:fs";
import type { ReadableStream as WebReadableStream } from "node:stream/web";

function env(name: string): string {
  return process.env[name]?.trim() ?? "";
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

function deriveEndpointFromOrigin(originEndpoint: string, bucket: string): string {
  if (!originEndpoint) return "";
  try {
    const url = new URL(originEndpoint);
    const bucketPrefix = `${bucket}.`;
    const host = url.hostname.startsWith(bucketPrefix)
      ? url.hostname.slice(bucketPrefix.length)
      : url.hostname;
    return `${url.protocol}//${host}`;
  } catch {
    return "";
  }
}

function deriveRegionFromEndpoint(endpoint: string): string {
  try {
    const host = new URL(endpoint).hostname;
    const first = host.split(".")[0] ?? "";
    return first || "us-east-1";
  } catch {
    return "us-east-1";
  }
}

function originFromEndpoint(endpoint: string, bucket: string): string {
  try {
    const url = new URL(endpoint);
    return `${url.protocol}//${bucket}.${url.hostname}`;
  } catch {
    return "";
  }
}

function encodeSpacesKey(key: string): string {
  return key
    .split("/")
    .filter((part) => part.length > 0)
    .map((part) => encodeURIComponent(part))
    .join("/");
}

function sanitizeSpacesKeySegment(raw: unknown, fallback: string): string {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/[\u0000-\u001f<>:"\\|?*]+/g, "-")
    .replace(/\//g, "-")
    .replace(/\s+/g, " ")
    .replace(/^\.+$/, "")
    .trim();
  return (cleaned || fallback).slice(0, 180);
}

function toNodeReadable(body: unknown): NodeJS.ReadableStream {
  if (body instanceof Readable) return body;
  if (body && typeof (body as { pipe?: unknown }).pipe === "function") {
    return body as NodeJS.ReadableStream;
  }
  if (
    body &&
    typeof (body as { transformToWebStream?: unknown }).transformToWebStream === "function"
  ) {
    const webStream = (body as { transformToWebStream: () => WebReadableStream<Uint8Array> })
      .transformToWebStream();
    return Readable.fromWeb(webStream);
  }
  if (
    body &&
    typeof (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] === "function"
  ) {
    return Readable.from(body as AsyncIterable<Uint8Array>);
  }
  throw new InternalServerErrorException("Invalid object stream from DigitalOcean Spaces.");
}

function totalBytesFromContentRange(contentRange: string | undefined, fallback: number): number {
  if (!contentRange) return fallback;
  const match = contentRange.match(/\/(\d+)$/);
  if (!match) return fallback;
  const n = Number(match[1]);
  return Number.isFinite(n) ? n : fallback;
}

@Injectable()
export class DigitalOceanSpacesService {
  private readonly logger = new Logger(DigitalOceanSpacesService.name);
  private readonly client: S3Client | null;
  private readonly bucket: string;
  private readonly originEndpoint: string;
  private readonly prefix: string;
  private readonly assetImagesPrefix: string;
  private readonly recordingPrefix: string;

  constructor() {
    const accessKeyId = env("DO_SPACES_ACCESS_KEY_ID");
    const secretAccessKey =
      env("DO_SPACES_SECRET_ACCESS_KEY") || env("DO_SPACES_SECRET_KEY");
    this.bucket = env("DO_SPACES_BUCKET") || env("DO_SPACES_BUCKET_NAME");
    this.prefix = sanitizeSpacesKeySegment(
      env("DO_SPACES_INSPECTOR_PREFIX") || "mv-inspector",
      "mv-inspector",
    );
    this.assetImagesPrefix = sanitizeSpacesKeySegment(
      env("DO_SPACES_ASSET_IMAGES_PREFIX") || "mv-asset-images",
      "mv-asset-images",
    );
    this.recordingPrefix = sanitizeSpacesKeySegment(env("DO_SPACES_RECORDINGS_PREFIX") || "helper-recordings", "helper-recordings");

    const originEndpoint = trimTrailingSlash(env("DO_SPACES_ORIGIN_ENDPOINT"));
    const endpoint = trimTrailingSlash(
      env("DO_SPACES_ENDPOINT") || deriveEndpointFromOrigin(originEndpoint, this.bucket),
    );
    const region = env("DO_SPACES_REGION") || deriveRegionFromEndpoint(endpoint);
    this.originEndpoint =
      originEndpoint || (endpoint && this.bucket ? originFromEndpoint(endpoint, this.bucket) : "");

    if (!accessKeyId || !secretAccessKey || !this.bucket || !endpoint) {
      this.client = null;
      this.logger.warn(
        "DigitalOcean Spaces env is incomplete. Inspector file uploads are disabled.",
      );
      return;
    }

    this.client = new S3Client({
      region,
      endpoint,
      credentials: { accessKeyId, secretAccessKey },
      // مهلة ‎60‎ ثانية لسكوت الاتصال (لا للحجم الكلي): طلب معلّق لا يحجز الخادم للأبد
      requestHandler: { requestTimeout: 60_000, connectionTimeout: 15_000 },
    });
  }

  isReady(): boolean {
    return this.client != null && this.bucket.length > 0;
  }

  buildRecordingKey(recordingId: string, fileName: string, variant = "raw") {
    return [this.recordingPrefix, sanitizeSpacesKeySegment(recordingId, "recording"), sanitizeSpacesKeySegment(variant, "raw"), sanitizeSpacesKeySegment(fileName, "recording.bin")].join("/");
  }

  /** Every object that belongs to one recording lives under this prefix (ends with "/"). */
  recordingBasePrefix(recordingId: string) {
    return `${this.recordingPrefix}/${sanitizeSpacesKeySegment(recordingId, "recording")}/`;
  }

  async createMultipartUpload(key: string, contentType: string) {
    const response = await this.requireClient().send(new CreateMultipartUploadCommand({
      Bucket: this.bucket, Key: key, ContentType: contentType, ACL: "private",
      CacheControl: "private, max-age=0, no-store",
    }));
    if (!response.UploadId) throw new InternalServerErrorException("Spaces did not return a multipart upload id.");
    return response.UploadId;
  }

  async presignUploadPart(key: string, uploadId: string, partNumber: number, expiresIn = 900) {
    return getSignedUrl(this.requireClient() as never, new UploadPartCommand({
      Bucket: this.bucket, Key: key, UploadId: uploadId, PartNumber: partNumber,
    }), { expiresIn });
  }

  async completeMultipartUpload(key: string, uploadId: string, parts: Array<{ PartNumber: number; ETag: string }>) {
    await this.requireClient().send(new CompleteMultipartUploadCommand({
      Bucket: this.bucket, Key: key, UploadId: uploadId,
      MultipartUpload: { Parts: parts.sort((a, b) => a.PartNumber - b.PartNumber) },
    }));
  }

  async listMultipartParts(key: string, uploadId: string) {
    const response = await this.requireClient().send(new ListPartsCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }));
    return (response.Parts ?? []).map((part) => ({ partNumber: part.PartNumber ?? 0, etag: part.ETag ?? "", size: part.Size ?? 0 }));
  }

  async abortMultipartUpload(key: string, uploadId: string) {
    await this.requireClient().send(new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: key, UploadId: uploadId }));
  }

  async presignGet(key: string, expiresIn = 300, downloadName?: string) {
    const signed = await getSignedUrl(this.requireClient() as never, new GetObjectCommand({
      Bucket: this.bucket, Key: key,
      ...(downloadName ? { ResponseContentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}` } : {}),
    }), { expiresIn });
    const cdnEndpoint = trimTrailingSlash(env("DO_SPACES_CDN_ENDPOINT"));
    if (!cdnEndpoint) return signed;
    const signedUrl = new URL(signed);
    const cdnUrl = new URL(cdnEndpoint);
    if (!signedUrl.hostname.startsWith(`${this.bucket}.`)) {
      throw new InternalServerErrorException("Spaces CDN signing requires virtual-hosted-style presigned URLs.");
    }
    signedUrl.host = cdnUrl.host;
    signedUrl.protocol = cdnUrl.protocol;
    return signedUrl.toString();
  }

  async headObject(key: string) {
    const value = await this.requireClient().send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
    return { size: value.ContentLength ?? 0, contentType: value.ContentType ?? "application/octet-stream" };
  }

  async putPrivateObject(key: string, body: Buffer, contentType: string, cacheControl = "private, max-age=300") {
    await this.requireClient().send(new PutObjectCommand({
      Bucket: this.bucket, Key: key, Body: body, ContentType: contentType, ContentLength: body.length,
      ACL: "private", CacheControl: cacheControl,
    }));
  }

  async uploadPrivateFile(key: string, path: string, size: number, contentType: string, cacheControl = "private, max-age=300") {
    await this.requireClient().send(new PutObjectCommand({
      Bucket: this.bucket, Key: key, Body: createReadStream(path), ContentLength: size,
      ContentType: contentType, ACL: "private", CacheControl: cacheControl,
    }));
  }

  private requireClient(): S3Client {
    if (!this.client || !this.bucket) {
      throw new InternalServerErrorException("DigitalOcean Spaces is not configured.");
    }
    return this.client;
  }

  buildInspectorKey(projectId: string, entryId: string, fileName: string): string {
    const projectSegment = sanitizeSpacesKeySegment(projectId, "project");
    const entrySegment = sanitizeSpacesKeySegment(entryId, "file");
    const fileSegment = sanitizeSpacesKeySegment(fileName, "file");
    return [this.prefix, projectSegment, entrySegment, fileSegment].filter(Boolean).join("/");
  }

  buildAssetImageKey(projectId: string, assetId: string, imageId: string, fileName: string): string {
    const projectSegment = sanitizeSpacesKeySegment(projectId, "project");
    const assetSegment = sanitizeSpacesKeySegment(assetId, "asset");
    const imageSegment = sanitizeSpacesKeySegment(imageId, "image");
    const fileSegment = sanitizeSpacesKeySegment(fileName, "image");
    return [this.assetImagesPrefix, projectSegment, assetSegment, imageSegment, fileSegment]
      .filter(Boolean)
      .join("/");
  }

  /** هل المفتاح تحت مجلد صور أصول هذا المشروع (‎mv-asset-images/<projectId>/…‎)؟ */
  isAssetImageKeyOfProject(key: string, projectId: string): boolean {
    const projectPrefix = `${this.assetImagesPrefix}/${sanitizeSpacesKeySegment(projectId, "project")}/`;
    return key.startsWith(projectPrefix) && !key.split("/").includes("..");
  }

  /** هل المفتاح من ملفات هذا المشروع في التخزين (صور الأصول أو ملفات المشروع)؟ */
  isProjectKey(key: string, projectId: string): boolean {
    const projectSegment = sanitizeSpacesKeySegment(projectId, "project");
    if (key.split("/").includes("..")) return false;
    return this.isAssetImageKeyOfProject(key, projectId) || key.startsWith(`${this.prefix}/${projectSegment}/`);
  }

  /** مفتاح التخزين لرابط عام من ‎publicUrlForKey‎، أو ‎null‎ لأي رابط آخر. */
  keyForPublicUrl(url: string): string | null {
    if (!this.originEndpoint || !url.startsWith(`${this.originEndpoint}/`)) return null;
    const rest = url.slice(this.originEndpoint.length + 1).split(/[?#]/)[0]!;
    try {
      const key = rest.split("/").map((segment) => decodeURIComponent(segment)).join("/");
      return key && this.publicUrlForKey(key) === url.split(/[?#]/)[0] ? key : null;
    } catch {
      return null;
    }
  }

  publicUrlForKey(key: string): string {
    if (!this.originEndpoint) return "";
    return `${this.originEndpoint}/${encodeSpacesKey(key)}`;
  }

  async uploadInspectorFile(params: {
    projectId: string;
    entryId: string;
    fileName: string;
    buffer: Buffer;
    contentType: string;
  }): Promise<{ key: string; url: string }> {
    const client = this.requireClient();
    const key = this.buildInspectorKey(params.projectId, params.entryId, params.fileName);
    await client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: params.buffer,
        ContentType: params.contentType || "application/octet-stream",
        ContentLength: params.buffer.length,
      }),
    );
    return { key, url: this.publicUrlForKey(key) };
  }

  async uploadAssetImage(params: {
    projectId: string;
    assetId: string;
    imageId: string;
    fileName: string;
    buffer: Buffer;
    contentType: string;
  }): Promise<{ key: string; url: string }> {
    const client = this.requireClient();
    const key = this.buildAssetImageKey(
      params.projectId,
      params.assetId,
      params.imageId,
      params.fileName,
    );
    await client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: params.buffer,
        ContentType: params.contentType || "application/octet-stream",
        ContentLength: params.buffer.length,
        /** يجب أن يكون الرابط قابلًا للوصول العلني مباشرةً — يُستخدم كما هو داخل ‎assets.images‎
         * من تطبيق خارجي يعرض الصور مباشرة دون المرور بخادمنا. */
        ACL: "public-read",
      }),
    );
    return { key, url: this.publicUrlForKey(key) };
  }

  async deleteObject(key: string): Promise<void> {
    const normalizedKey = key.trim();
    if (!normalizedKey) return;
    const client = this.requireClient();
    await client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: normalizedKey }));
  }

  /** Deletes every object under `prefix`, keeping anything under `keepPrefix` when given. */
  async deletePrefix(prefix: string, keepPrefix?: string): Promise<void> {
    const client = this.requireClient();
    let continuationToken: string | undefined;
    do {
      const page = await client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: continuationToken }));
      const objects = (page.Contents ?? []).flatMap((object) =>
        object.Key && !(keepPrefix && object.Key.startsWith(keepPrefix)) ? [{ Key: object.Key }] : []);
      if (objects.length) await client.send(new DeleteObjectsCommand({ Bucket: this.bucket, Delete: { Objects: objects, Quiet: true } }));
      continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (continuationToken);
  }

  async copyAssetImage(params: {
    sourceKey: string;
    projectId: string;
    assetId: string;
    imageId: string;
    fileName: string;
  }): Promise<{ key: string; url: string }> {
    const client = this.requireClient();
    const key = this.buildAssetImageKey(params.projectId, params.assetId, params.imageId, params.fileName);
    const encodedSource = params.sourceKey.split("/").map(encodeURIComponent).join("/");
    await client.send(new CopyObjectCommand({
      Bucket: this.bucket,
      Key: key,
      CopySource: `${this.bucket}/${encodedSource}`,
      ACL: "public-read",
    }));
    return { key, url: this.publicUrlForKey(key) };
  }

  async getObjectStream(
    key: string,
    opts?: { rangeHeader?: string },
  ): Promise<{
    stream: NodeJS.ReadableStream;
    contentType: string;
    contentLength: number;
    totalBytes: number;
    httpStatus: 200 | 206;
    contentRange?: string;
  }> {
    const normalizedKey = key.trim();
    if (!normalizedKey) {
      throw new InternalServerErrorException("Missing DigitalOcean Spaces object key.");
    }
    const client = this.requireClient();
    const range = opts?.rangeHeader?.trim();
    const response = await client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: normalizedKey,
        ...(range && /^bytes=\d*-\d*$/.test(range) ? { Range: range } : {}),
      }),
    );
    const contentLength = Number(response.ContentLength ?? 0);
    const contentRange = response.ContentRange;
    return {
      stream: toNodeReadable(response.Body),
      contentType: response.ContentType || "application/octet-stream",
      contentLength: Number.isFinite(contentLength) ? contentLength : 0,
      totalBytes: totalBytesFromContentRange(contentRange, contentLength),
      httpStatus: response.$metadata.httpStatusCode === 206 ? 206 : 200,
      contentRange,
    };
  }
}
