import { Injectable, Logger, ServiceUnavailableException } from "@nestjs/common";
import { GoogleGenerativeAI, SchemaType, type ResponseSchema } from "@google/generative-ai";
import sharp from "sharp";
import Tesseract = require("tesseract.js");
import path from "node:path";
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
  "You read equipment nameplates (rating plates / data plates) for an asset valuation report.",
  "Transcribe exactly what is printed. Never guess or invent values; leave a field empty when it is not printed.",
  "Fields:",
  "- maker: manufacturer / brand name.",
  "- model: model or type designation (Model, Type, Typ, M/N).",
  "- serial: serial number (S/N, Serial No., No., Fabr.-Nr.).",
  "- year: year of manufacture as 4 digits only (Year, Date, MFG, Baujahr). Use the year part of a printed date.",
  "- power: rated power / capacity with its unit (kW, HP, kVA, A, t, L/min, bar…). Combine several ratings with ' · '.",
  "- volt: rated voltage / phase / frequency with units (e.g. 380V 3Ph 60Hz).",
  "- weight: weight with unit.",
  "- dims: dimensions with unit.",
  "- origin: country of manufacture (Made in …), written in Arabic when the country is clear.",
  "- extra: every other labelled value on the plate as {label, value}, label in Arabic when you can translate it.",
  "- text: the full plate text line by line, as printed.",
  "Set isNameplate=false when the picture is not a nameplate/data plate (keep text empty then).",
  "Keep digits as Western digits (0-9) and keep units as printed.",
].join("\n");

const clean = (value: unknown, max = 160) =>
  String(value ?? "")
    .replace(/[\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

/** يقرأ لوحة بيانات أصل من صورتها: نموذج رؤية (Gemini) عند توفر المفتاح، وإلا OCR محلي مع استنتاج الحقول. */
@Injectable()
export class NameplateOcrService {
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

  async read(image: Buffer): Promise<NameplateOcrResult & { isNameplate: boolean }> {
    const prepared = await sharp(image, { failOn: "none" })
      .rotate()
      .resize({ width: 2400, height: 2400, fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 90, chromaSubsampling: "4:4:4" })
      .toBuffer();
    if (this.apiKey) {
      try {
        return await this.readWithAi(prepared);
      } catch (error) {
        this.logger.warn(`nameplate AI read failed, falling back to OCR: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return this.readWithOcr(prepared);
  }

  private async readWithAi(image: Buffer) {
    const model = new GoogleGenerativeAI(this.apiKey).getGenerativeModel({
      model: this.modelName,
      generationConfig: {
        responseMimeType: "application/json",
        responseSchema: NAMEPLATE_SCHEMA,
        ...(/^models\/gemini-[3-9]|^gemini-[3-9]/.test(this.modelName)
          ? { thinkingConfig: { thinkingLevel: "low" } }
          : { temperature: 0 }),
        maxOutputTokens: 4096,
      },
    } as Parameters<GoogleGenerativeAI["getGenerativeModel"]>[0]);
    const result = await model.generateContent(
      [NAMEPLATE_PROMPT, { inlineData: { data: image.toString("base64"), mimeType: "image/jpeg" } }],
      { timeout: 45_000 },
    );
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

  private async readWithOcr(image: Buffer) {
    let worker: Tesseract.Worker | null = null;
    try {
      worker = await Tesseract.createWorker(["eng", "ara"], Tesseract.OEM.LSTM_ONLY, {
        langPath: path.resolve(process.cwd(), "assets/ocr"),
        cachePath: path.resolve(process.cwd(), "assets/ocr"),
        cacheMethod: "readOnly",
        gzip: false,
        logger: () => undefined,
        errorHandler: () => undefined,
      });
      await worker.setParameters({ tessedit_pageseg_mode: Tesseract.PSM.AUTO, preserve_interword_spaces: "1" });
      const prepared = await sharp(image).grayscale().normalize().sharpen().toBuffer();
      const text = (await worker.recognize(prepared)).data.text.replace(/[ \t]+/g, " ").trim();
      return { engine: "ocr" as const, isNameplate: text.length > 0, ...parseNameplateText(text), text: text.slice(0, 4000) };
    } catch (error) {
      this.logger.error(`nameplate OCR failed: ${error instanceof Error ? error.message : String(error)}`);
      throw new ServiceUnavailableException("تعذّرت قراءة صورة اللوحة حاليًا.");
    } finally {
      await worker?.terminate().catch(() => undefined);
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
