import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from "@nestjs/common";
import { GoogleGenerativeAI, SchemaType, type ResponseSchema } from "@google/generative-ai";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { DATA_EXTRACTION_DEFAULT_MODEL } from "./data-extraction.service";

const execFileAsync = promisify(execFile);

/** أقصى حجم للمقطع الصوتي المقبول للتحويل. */
export const VOICE_TRANSCRIBE_MAX_BYTES = 60 * 1024 * 1024;
/** حد الطلب المضمَّن في Gemini ‎20MB‎ (بعد base64)؛ ما فوقه يُضغط أولًا. */
const INLINE_AUDIO_MAX_BYTES = 14 * 1024 * 1024;
/** النموذج الاحتياطي المخصص للتفريغ الصوتي. */
export const VOICE_DEFAULT_FALLBACK_MODEL = "gemini-3.5-transcribe";

export interface VoiceTranscriptionResult {
  engine: "ai";
  model: string;
  /** هل في المقطع كلام مفهوم. */
  hasSpeech: boolean;
  text: string;
}

const TRANSCRIPT_SCHEMA: ResponseSchema = {
  type: SchemaType.OBJECT,
  properties: {
    hasSpeech: { type: SchemaType.BOOLEAN },
    text: { type: SchemaType.STRING },
  },
  required: ["hasSpeech", "text"],
};

const TRANSCRIBE_PROMPT = [
  "You transcribe field-inspection voice notes recorded by asset valuers while inspecting machinery, equipment, vehicles and furniture.",
  "Write exactly what is said, in the language spoken — usually Arabic (often Saudi / Gulf dialect) mixed with English technical terms. Do not translate, summarize, explain or add anything.",
  "Write Arabic in Arabic script. Write model codes, serial numbers and abbreviations in Latin letters and digits (e.g. C18, 320D, S/N).",
  "Write numbers, years, quantities, hours and measurements with Western digits (0-9), keeping their units.",
  "Add natural punctuation (، . ؟) and split into sentences. No timestamps, speaker labels, notes or quotation marks.",
  "Drop filler sounds (ممم، آآ، إيه) and false starts, but keep every piece of information.",
  "If a word is unclear, write your best reading of it from the audio itself.",
  "Many recordings are empty: silence, wind, engine or background noise, or an accidental tap. Transcribe only words you actually hear spoken clearly; never produce plausible-sounding text that is not in the audio.",
  "If the recording contains no clearly spoken words, set hasSpeech=false and text to an empty string.",
].join("\n");

const FALLBACK_PROMPT =
  "Transcribe this voice note verbatim in the spoken language (usually Arabic). Use Western digits for numbers. " +
  "Output only the transcript text, with punctuation, and nothing else. " +
  "If there are no clearly spoken words (silence or noise only), output nothing at all.";

/** أعلى مستوى صوت (dB) يُعدّ تحته المقطع صامتًا فلا يُرسل للنموذج (يمنع «تخيّل» كلام في مقطع فارغ). */
const SILENCE_MAX_VOLUME_DB = -38;

/** صيغ الصوت التي يقبلها Gemini مباشرة، مستنتجة من أول بايتات الملف (لا من الامتداد أو ترويسة الخادم). */
export function sniffAudioMime(buffer: Buffer): string | null {
  if (buffer.length < 12) return null;
  const ascii = (start: number, end: number) => buffer.toString("latin1", start, end);
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return "audio/wav";
  if (ascii(0, 4) === "OggS") return "audio/ogg";
  if (ascii(0, 4) === "fLaC") return "audio/flac";
  if (ascii(0, 3) === "ID3") return "audio/mpeg";
  if (buffer.readUInt32BE(0) === 0x1a45dfa3) return "audio/webm";
  if (ascii(4, 8) === "ftyp") {
    const brand = ascii(8, 12).toLowerCase();
    // ‎3GP‎ (تسجيلات أندرويد القديمة، غالبًا AMR) لا يدعمه النموذج مباشرة
    if (brand.startsWith("3g")) return null;
    return "audio/mp4";
  }
  if (ascii(0, 4) === "FORM" && (ascii(8, 12) === "AIFF" || ascii(8, 12) === "AIFC")) return "audio/aiff";
  if (buffer[0] === 0xff && (buffer[1]! & 0xf6) === 0xf0) return "audio/aac"; // ADTS
  if (buffer[0] === 0xff && (buffer[1]! & 0xe0) === 0xe0) return "audio/mpeg"; // MPEG frame sync
  return null;
}

function executablePath(configured: string | undefined, fallback: string) {
  const value = configured?.trim();
  if (!value) return fallback;
  if ((value.includes("/") || value.includes("\\")) && !existsSync(value)) return fallback;
  return value;
}

function aiStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** يحوّل الملاحظات الصوتية لأصول المعاينة إلى نص عبر Gemini. */
@Injectable()
export class AssetVoiceTranscriptionService {
  private readonly logger = new Logger(AssetVoiceTranscriptionService.name);
  private readonly apiKey =
    process.env.MV_VOICE_AI_KEY?.trim() ||
    process.env.MV_NAMEPLATE_AI_KEY?.trim() ||
    process.env.MV_DATA_EXTRACTION_AI_KEY?.trim() ||
    process.env.GEMINI_API_KEY?.trim() ||
    "";
  private readonly modelName =
    process.env.MV_VOICE_AI_MODEL?.trim() || process.env.MV_DATA_EXTRACTION_AI_MODEL?.trim() || DATA_EXTRACTION_DEFAULT_MODEL;
  private readonly fallbackModelName = process.env.MV_VOICE_AI_FALLBACK_MODEL?.trim() || VOICE_DEFAULT_FALLBACK_MODEL;
  private readonly inFlight = new Map<string, Promise<VoiceTranscriptionResult>>();

  /** تحويل المقطع نفسه مرتين في وقت واحد يشترك في طلب واحد. */
  async transcribe(audio: Buffer, declaredMime?: string | null): Promise<VoiceTranscriptionResult> {
    if (!audio.length) throw new BadRequestException("المقطع الصوتي فارغ.");
    if (audio.length > VOICE_TRANSCRIBE_MAX_BYTES) throw new BadRequestException("المقطع الصوتي كبير جدًا للتحويل إلى نص.");
    if (!this.apiKey) {
      throw new ServiceUnavailableException("خدمة تحويل الصوت إلى نص غير مهيأة على الخادم (GEMINI_API_KEY).");
    }
    const id = createHash("sha1").update(audio).digest("hex");
    const pending = this.inFlight.get(id);
    if (pending) return pending;
    const task = this.transcribeOnce(audio, declaredMime).finally(() => this.inFlight.delete(id));
    this.inFlight.set(id, task);
    return task;
  }

  private async transcribeOnce(audio: Buffer, declaredMime?: string | null): Promise<VoiceTranscriptionResult> {
    const started = Date.now();
    const input = await this.prepareAudio(audio, declaredMime);
    const peak = await this.peakVolumeDb(input.data);
    if (peak != null && peak < SILENCE_MAX_VOLUME_DB) {
      this.logger.log(`voice note skipped as silent (peak ${peak} dB)`);
      return { engine: "ai", model: "silence", hasSpeech: false, text: "" };
    }
    // مهلة تتناسب مع طول المقطع: ‎~1MB‎ من الصوت المضغوط ≈ دقيقة إلى دقيقتين.
    const timeout = Math.min(240_000, 40_000 + Math.ceil(input.data.length / (1024 * 1024)) * 15_000);
    const models = Array.from(new Set([this.modelName, this.fallbackModelName].filter(Boolean)));
    let lastError: unknown = null;
    for (const [index, modelName] of models.entries()) {
      try {
        const result = index === 0
          ? await this.transcribeStructured(input, modelName, timeout)
          : await this.transcribePlain(input, modelName, timeout);
        this.logger.log(`voice note (${(input.data.length / 1024) | 0}KB ${input.mime}) transcribed by ${modelName} in ${Date.now() - started}ms`);
        return result;
      } catch (error) {
        lastError = error;
        this.logger.warn(`voice transcription with ${modelName} failed: ${errorText(error)}`);
        // مفتاح غير صالح أو بلا صلاحية: لا فائدة من نموذج آخر بالمفتاح نفسه
        if (aiStatus(error) === 401 || aiStatus(error) === 403) break;
      }
    }
    const status = aiStatus(lastError);
    throw new ServiceUnavailableException(
      status === 429
        ? "تم بلوغ حد طلبات خدمة الذكاء الاصطناعي؛ حاول بعد قليل."
        : status === 401 || status === 403
          ? "تعذّر الوصول إلى خدمة الذكاء الاصطناعي؛ راجع صلاحية المفتاح."
          : "تعذّر تحويل المقطع الصوتي إلى نص حاليًا؛ حاول مرة أخرى.",
    );
  }

  private model(modelName: string, structured: boolean) {
    return new GoogleGenerativeAI(this.apiKey).getGenerativeModel({
      model: modelName,
      generationConfig: {
        ...(structured ? { responseMimeType: "application/json", responseSchema: TRANSCRIPT_SCHEMA } : {}),
        ...(/^models\/gemini-[3-9]|^gemini-[3-9]/.test(modelName) && !/transcribe/.test(modelName)
          ? { thinkingConfig: { thinkingLevel: "low" } }
          : { temperature: 0 }),
        maxOutputTokens: 16384,
      },
    } as Parameters<GoogleGenerativeAI["getGenerativeModel"]>[0]);
  }

  private async transcribeStructured(input: { data: Buffer; mime: string }, modelName: string, timeout: number) {
    const result = await this.model(modelName, true).generateContent(
      [TRANSCRIBE_PROMPT, { inlineData: { data: input.data.toString("base64"), mimeType: input.mime } }],
      { timeout },
    );
    const finish = result.response.candidates?.[0]?.finishReason;
    if (finish && finish !== "STOP") throw new Error(`incomplete response (${finish})`);
    const raw = JSON.parse(result.response.text()) as { hasSpeech?: unknown; text?: unknown };
    const text = tidyTranscript(raw.text);
    return { engine: "ai" as const, model: modelName, hasSpeech: raw.hasSpeech !== false && text.length > 0, text };
  }

  private async transcribePlain(input: { data: Buffer; mime: string }, modelName: string, timeout: number) {
    const result = await this.model(modelName, false).generateContent(
      [FALLBACK_PROMPT, { inlineData: { data: input.data.toString("base64"), mimeType: input.mime } }],
      { timeout },
    );
    const finish = result.response.candidates?.[0]?.finishReason;
    if (finish && finish !== "STOP") throw new Error(`incomplete response (${finish})`);
    const text = tidyTranscript(result.response.text());
    return { engine: "ai" as const, model: modelName, hasSpeech: text.length > 0, text };
  }

  /** يمرّر الصيغ المدعومة كما هي، ويضغط غيرها (أو الكبير) إلى ‎Opus‎ أحادي بـFFmpeg عند توفره. */
  private async prepareAudio(audio: Buffer, declaredMime?: string | null): Promise<{ data: Buffer; mime: string }> {
    const sniffed = sniffAudioMime(audio);
    if (sniffed && audio.length <= INLINE_AUDIO_MAX_BYTES) return { data: audio, mime: sniffed };
    try {
      return { data: await this.transcodeToOpus(audio), mime: "audio/ogg" };
    } catch (error) {
      this.logger.warn(`voice note transcode failed: ${errorText(error)}`);
      if (audio.length > INLINE_AUDIO_MAX_BYTES) {
        throw new BadRequestException("المقطع الصوتي طويل جدًا للتحويل حاليًا.");
      }
      const declared = String(declaredMime ?? "").toLowerCase().split(";")[0]!.trim();
      return { data: audio, mime: sniffed || (declared.startsWith("audio/") ? declared : "audio/mpeg") };
    }
  }

  /** أعلى مستوى صوت في المقطع (dB) عبر ‎volumedetect‎؛ ‎null‎ إن تعذّر القياس (بلا FFmpeg مثلًا). */
  private async peakVolumeDb(audio: Buffer): Promise<number | null> {
    const ffmpeg = executablePath(process.env.FFMPEG_PATH, "ffmpeg");
    let dir: string | null = null;
    try {
      dir = await mkdtemp(join(tmpdir(), "spark-voice-"));
      const source = join(dir, "source.bin");
      await writeFile(source, audio);
      const { stderr } = await execFileAsync(
        ffmpeg,
        ["-hide_banner", "-nostats", "-i", source, "-vn", "-af", "volumedetect", "-f", "null", "-"],
        { timeout: 60_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      );
      const match = String(stderr).match(/max_volume:\s*(-?(?:\d+(?:\.\d+)?|inf))\s*dB/);
      if (!match) return null;
      return match[1] === "-inf" ? -Infinity : Number(match[1]);
    } catch {
      return null;
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async transcodeToOpus(audio: Buffer): Promise<Buffer> {
    const ffmpeg = executablePath(process.env.FFMPEG_PATH, "ffmpeg");
    const dir = await mkdtemp(join(tmpdir(), "spark-voice-"));
    try {
      const source = join(dir, "source.bin");
      const output = join(dir, "voice.ogg");
      await writeFile(source, audio);
      await execFileAsync(
        ffmpeg,
        ["-hide_banner", "-loglevel", "error", "-y", "-i", source, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libopus", "-b:a", "24k", output],
        { timeout: 120_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      );
      const data = await readFile(output);
      if (!data.length) throw new Error("empty output");
      if (data.length > INLINE_AUDIO_MAX_BYTES) throw new BadRequestException("المقطع الصوتي طويل جدًا للتحويل حاليًا.");
      return data;
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/** ينظّف ردّ النموذج: يزيل علامات الكود والاقتباس والمقدمات القصيرة إن وُجدت. */
export function tidyTranscript(value: unknown): string {
  let text = String(value ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/^```[a-z]*\n?|```$/gi, "")
    .trim();
  text = text.replace(/^(?:transcript(?:ion)?|النص|التفريغ)\s*[:：]\s*/i, "");
  text = text.replace(/^["“«](.*)["”»]$/s, "$1");
  return text
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, 20_000);
}
