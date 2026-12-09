import { Injectable, Logger, OnModuleDestroy, ServiceUnavailableException, BadRequestException } from "@nestjs/common";
import { GoogleGenerativeAI, SchemaType, type ResponseSchema } from "@google/generative-ai";
import sharp from "sharp";
import Tesseract = require("tesseract.js");
import path from "node:path";
import { createHash } from "node:crypto";
import { DATA_EXTRACTION_DEFAULT_MODEL } from "./data-extraction.service";

/** حقول لوحة البيانات المدعومة — المفاتيح نفسها المستخدمة في جدول المواصفات بصفحة «تقييم الأصول». */
export const NAMEPLATE_FIELD_KEYS = [
  "maker",
  "model",
  "serial",
  "year",
  "power",
  "volt",
  "weight",
  "dims",
  "origin",
] as const;
export type NameplateFieldKey = (typeof NAMEPLATE_FIELD_KEYS)[number];

export interface NameplateOcrField {
  key: NameplateFieldKey;
  value: string;
}

export interface NameplateOcrResult {
  engine: "ai" | "ocr";
  fields: NameplateOcrField[];
  /** بيانات أخرى مقروءة من اللوحة لا تقابل عمودًا معروفًا. */
  extra: Array<{ label: string; value: string }>;
  /** النص الكامل كما قُرئ من اللوحة. */
  text: string;
}

/** النموذج الاحتياطي عند فشل النموذج الأساسي (مهلة، ازدحام، ردّ مقطوع) قبل اللجوء إلى OCR المحلي. */
export const NAMEPLATE_DEFAULT_FALLBACK_MODEL = "gemini-3.7-flash";

/** أقصى ضلع لصورة اللوحة المرسلة للنموذج: النموذج يعيد تحجيم الصور الأكبر داخليًا، فالأكبر يبطئ الرفع فقط. */
const AI_IMAGE_EDGE = 2048;
/** OCR المحلي يحتاج دقة أعلى قليلًا للأحرف الصغيرة. */
const OCR_IMAGE_EDGE = 2400;
const OCR_WORKER_IDLE_MS = 3 * 60_000;

const NAMEPLATE_SCHEMA: ResponseSchema = {
  type: SchemaType.OBJECT,
  properties: {
    isNameplate: { type: SchemaType.BOOLEAN },
    maker: { type: SchemaType.STRING },
    model: { type: SchemaType.STRING },
    serial: { type: SchemaType.STRING },
    year: { type: SchemaType.STRING },
    power: { type: SchemaType.STRING },
    volt: { type: SchemaType.STRING },
    weight: { type: SchemaType.STRING },
    dims: { type: SchemaType.STRING },
    origin: { type: SchemaType.STRING },
    extra: {
      type: SchemaType.ARRAY,
      items: {
        type: SchemaType.OBJECT,
        properties: { label: { type: SchemaType.STRING }, value: { type: SchemaType.STRING } },
        required: ["label", "value"],
      },
    },
    text: { type: SchemaType.STRING },
  },
  required: ["isNameplate", "text"],
};

const NAMEPLATE_PROMPT = [
  "You read equipment nameplates (rating plates / data plates / VIN plates) for an asset valuation report.",
  "The photo may be angled, worn, dirty, embossed, stamped, reflective or partly covered. Read it carefully, character by character.",
  "Transcribe exactly what is printed. Never guess or invent values; leave a field empty when it is not printed or not legible.",
  "Distinguish look-alike characters by context (0/O, 1/I/l, 5/S, 8/B, 2/Z) — serial and model codes are usually upper-case letters and digits.",
  "Fields:",
  "- maker: manufacturer / brand name as printed (not the distributor or the certification body).",
  "- model: model or type designation (Model, Type, Typ, M/N, Model No.). Not the part / product code.",
  "- serial: serial number (S/N, Serial No., No., Fabr.-Nr., Machine No., VIN, Chassis No.). Not the part / product code.",
  "- year: year of manufacture as 4 digits only (Year, Date, MFG, Built, Baujahr, Prod. date). Use the year part of a printed date. Leave empty if no manufacturing year/date is printed.",
  "- power: rated power or capacity with its unit (kW, HP, PS, kVA, tons, kg lifting capacity, m³/h, L/min, bar…). Do NOT put current (A) here. When the plate lists several ratings (e.g. per voltage/frequency row), give the main one first then the others joined with ' · '.",
  "- volt: rated voltage with phase / frequency when printed (e.g. 380V 3Ph 60Hz). Several rows joined with ' · '.",
  "- weight: weight / mass with unit.",
  "- dims: dimensions with unit.",
  "- origin: country of manufacture (Made in …, Country of origin), written in Arabic when the country is clear.",
  "- extra: every other labelled value on the plate as {label, value}: rated current (A), frequency, speed (rpm), capacity, pressure, IP rating, insulation class, duty, part / product code, standards… Label in Arabic when you can translate it, value exactly as printed.",
  "- text: the full plate text line by line, as printed.",
  "Set isNameplate=false only when the picture clearly is not a nameplate/data plate (keep text empty then).",
  "Keep digits as Western digits (0-9) and keep units as printed.",
].join("\n");

const clean = (value: unknown, max = 160) =>
  String(value ?? "")
    .replace(/[\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** يقرأ لوحة بيانات أصل من صورتها: نموذج رؤية (Gemini) عند توفر المفتاح، وإلا OCR محلي مع استنتاج الحقول. */
@Injectable()
export class NameplateOcrService implements OnModuleDestroy {
  private readonly logger = new Logger(NameplateOcrService.name);
  private readonly apiKey =
    process.env.MV_NAMEPLATE_AI_KEY?.trim() ||
    process.env.MV_DATA_EXTRACTION_AI_KEY?.trim() ||
    process.env.GEMINI_API_KEY?.trim() ||
    "";
  private readonly modelName =
    process.env.MV_NAMEPLATE_AI_MODEL?.trim() ||
    process.env.MV_DATA_EXTRACTION_AI_MODEL?.trim() ||
    DATA_EXTRACTION_DEFAULT_MODEL;
  private readonly fallbackModelName =
    process.env.MV_NAMEPLATE_AI_FALLBACK_MODEL?.trim() || NAMEPLATE_DEFAULT_FALLBACK_MODEL;
  private readonly aiTimeoutMs = Math.max(10_000, Number(process.env.MV_NAMEPLATE_AI_TIMEOUT_MS) || 30_000);

  /** قراءة الصورة نفسها مرتين في وقت واحد (نقرتان، تبويبان) تشترك في طلب واحد. */
  private readonly inFlight = new Map<string, Promise<NameplateOcrResult & { isNameplate: boolean }>>();
  /** عامل OCR محلي يبقى جاهزًا بين الطلبات بدل تحميل نماذج اللغة في كل قراءة. */
  private ocrWorker: Promise<Tesseract.Worker> | null = null;
  private ocrIdleTimer: NodeJS.Timeout | null = null;

  async read(image: Buffer): Promise<NameplateOcrResult & { isNameplate: boolean }> {
    const id = createHash("sha1").update(image).digest("hex");
    const pending = this.inFlight.get(id);
    if (pending) return pending;
    const task = this.readOnce(image).finally(() => this.inFlight.delete(id));
    this.inFlight.set(id, task);
    return task;
  }

  async onModuleDestroy() {
    await this.releaseOcrWorker();
  }

  private async readOnce(image: Buffer): Promise<NameplateOcrResult & { isNameplate: boolean }> {
    const started = Date.now();
    let source: sharp.Sharp;
    try {
      source = sharp(image, { failOn: "none" }).rotate();
      await source.metadata();
    } catch {
      throw new BadRequestException("ملف صورة اللوحة غير صالح.");
    }
    if (this.apiKey) {
      const prepared = await source
        .clone()
        .resize({ width: AI_IMAGE_EDGE, height: AI_IMAGE_EDGE, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 90, chromaSubsampling: "4:4:4", mozjpeg: true })
        .toBuffer();
      const models = Array.from(new Set([this.modelName, this.fallbackModelName].filter(Boolean)));
      for (const modelName of models) {
        try {
          const result = await this.readWithAi(prepared, modelName);
          this.logger.log(`nameplate read by ${modelName} in ${Date.now() - started}ms`);
          return result;
        } catch (error) {
          this.logger.warn(`nameplate AI read with ${modelName} failed: ${errorText(error)}`);
        }
      }
    }
    const prepared = await source
      .clone()
      .resize({ width: OCR_IMAGE_EDGE, height: OCR_IMAGE_EDGE, fit: "inside", withoutEnlargement: true })
      .grayscale()
      .normalize()
      .sharpen()
      .png()
      .toBuffer();
    const result = await this.readWithOcr(prepared);
    this.logger.log(`nameplate read by local OCR in ${Date.now() - started}ms`);
    return result;
  }

  private async readWithAi(image: Buffer, modelName: string) {
    const model = new GoogleGenerativeAI(this.apiKey).getGenerativeModel({
      model: modelName,
      generationConfig: {
        responseMimeType: "application/json",
        responseSchema: NAMEPLATE_SCHEMA,
        ...(/^models\/gemini-[3-9]|^gemini-[3-9]/.test(modelName)
          ? { thinkingConfig: { thinkingLevel: "low" } }
          : { temperature: 0 }),
        maxOutputTokens: 8192,
      },
    } as Parameters<GoogleGenerativeAI["getGenerativeModel"]>[0]);
    const result = await model.generateContent(
      [NAMEPLATE_PROMPT, { inlineData: { data: image.toString("base64"), mimeType: "image/jpeg" } }],
      { timeout: this.aiTimeoutMs },
    );
    const finish = result.response.candidates?.[0]?.finishReason;
    if (finish && finish !== "STOP") throw new Error(`incomplete response (${finish})`);
    const raw = JSON.parse(result.response.text()) as Record<string, unknown>;
    const fields: NameplateOcrField[] = [];
    for (const key of NAMEPLATE_FIELD_KEYS) {
      let value = clean(raw[key]);
      if (key === "year") value = (value.match(/(19|20)\d{2}/) ?? [""])[0];
      if (value) fields.push({ key, value });
    }
    const extra = (Array.isArray(raw.extra) ? raw.extra : [])
      .map((row) => ({ label: clean((row as { label?: unknown }).label, 60), value: clean((row as { value?: unknown }).value) }))
      .filter((row) => row.label && row.value)
      .slice(0, 30);
    return {
      engine: "ai" as const,
      isNameplate: raw.isNameplate !== false,
      fields,
      extra,
      text: String(raw.text ?? "").slice(0, 4000).trim(),
    };
  }

  private getOcrWorker(): Promise<Tesseract.Worker> {
    if (!this.ocrWorker) {
      this.ocrWorker = (async () => {
        const worker = await Tesseract.createWorker(["eng", "ara"], Tesseract.OEM.LSTM_ONLY, {
          langPath: path.resolve(process.cwd(), "assets/ocr"),
          cachePath: path.resolve(process.cwd(), "assets/ocr"),
          cacheMethod: "readOnly",
          gzip: false,
          logger: () => undefined,
          errorHandler: () => undefined,
        });
        await worker.setParameters({ tessedit_pageseg_mode: Tesseract.PSM.AUTO, preserve_interword_spaces: "1" });
        return worker;
      })();
      this.ocrWorker.catch(() => {
        this.ocrWorker = null;
      });
    }
    return this.ocrWorker;
  }

  private scheduleOcrRelease() {
    if (this.ocrIdleTimer) clearTimeout(this.ocrIdleTimer);
    this.ocrIdleTimer = setTimeout(() => void this.releaseOcrWorker(), OCR_WORKER_IDLE_MS);
    this.ocrIdleTimer.unref?.();
  }

  private async releaseOcrWorker() {
    if (this.ocrIdleTimer) clearTimeout(this.ocrIdleTimer);
    this.ocrIdleTimer = null;
    const pending = this.ocrWorker;
    this.ocrWorker = null;
    if (pending) await pending.then((worker) => worker.terminate()).catch(() => undefined);
  }

  private async readWithOcr(image: Buffer) {
    try {
      const worker = await this.getOcrWorker();
      const text = (await worker.recognize(image)).data.text.replace(/[ \t]+/g, " ").trim();
      return { engine: "ocr" as const, isNameplate: text.length > 0, ...parseNameplateText(text), text: text.slice(0, 4000) };
    } catch (error) {
      this.logger.error(`nameplate OCR failed: ${errorText(error)}`);
      await this.releaseOcrWorker();
      throw new ServiceUnavailableException("تعذّرت قراءة صورة اللوحة حاليًا.");
    } finally {
      if (this.ocrWorker) this.scheduleOcrRelease();
    }
  }
}

/** يستنتج حقول اللوحة من نص OCR خام (عند غياب نموذج الرؤية). */
export function parseNameplateText(text: string): { fields: NameplateOcrField[]; extra: Array<{ label: string; value: string }> } {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const found = new Map<NameplateFieldKey, string>();
  const rules: Array<[NameplateFieldKey, RegExp]> = [
    ["serial", /\b(?:s\s*\/\s*n|serial(?:\s*no\.?)?|ser\.?\s*no\.?|fabr\.?-?nr\.?)\s*[:.#-]?\s*([A-Z0-9][A-Z0-9\-\/.]{2,})/i],
    ["model", /\b(?:model|type|typ|m\s*\/\s*n)\s*[:.#-]?\s*([A-Z0-9][A-Z0-9\-\/. ]{1,30})/i],
    ["year", /\b(?:year|yr|mfg|date|baujahr)\b[^0-9]{0,12}((?:19|20)\d{2})/i],
    ["volt", /\b(\d{2,4}\s*(?:v|volt)s?\b(?:[^\n]{0,24}?\d{2}\s*hz)?)/i],
    ["power", /\b(\d+(?:[.,]\d+)?\s*(?:kw|kva|hp|ps)\b)/i],
    ["weight", /\b(?:weight|wt|masse|gewicht)\s*[:.]?\s*(\d+(?:[.,]\d+)?\s*(?:kg|t|ton|lbs?))/i],
    ["origin", /\bmade\s+in\s+([A-Za-z ]{3,30})/i],
  ];
  for (const line of lines) {
    for (const [key, rule] of rules) {
      if (found.has(key)) continue;
      const match = line.match(rule);
      if (match?.[1]) found.set(key, clean(match[1], 80));
    }
  }
  if (!found.has("year")) {
    const year = text.match(/\b(19[5-9]\d|20[0-4]\d)\b/);
    if (year) found.set("year", year[1]!);
  }
  if (!found.has("maker")) {
    // أول سطر يشبه اسم شركة: حروف لاتينية بالأساس، قصير، بلا أرقام طويلة.
    const maker = lines.slice(0, 4).find((line) => /^[A-Za-z][A-Za-z0-9 &.\-]{1,29}$/.test(line) && !/\d{3,}/.test(line));
    if (maker) found.set("maker", clean(maker, 60));
  }
  const extra = lines
    .map((line) => line.match(/^([^:]{2,30}):\s*(.{1,80})$/))
    .filter((match): match is RegExpMatchArray => Boolean(match))
    .map((match) => ({ label: clean(match[1], 30), value: clean(match[2], 80) }))
    .slice(0, 20);
  return {
    fields: NAMEPLATE_FIELD_KEYS.filter((key) => found.has(key)).map((key) => ({ key, value: found.get(key)! })),
    extra,
  };
}
