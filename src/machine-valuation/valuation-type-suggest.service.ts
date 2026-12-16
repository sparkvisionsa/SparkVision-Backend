import { BadRequestException, Injectable, Logger, UnauthorizedException } from "@nestjs/common";
import { GoogleGenerativeAI, SchemaType, type ResponseSchema } from "@google/generative-ai";
import { DATA_EXTRACTION_DEFAULT_MODEL } from "./data-extraction.service";
import type { MvAccessContext } from "./types";

/**
 * اقتراحات «إعدادات التقييم» بالذكاء الاصطناعي:
 * - أشهر 5 أنواع أصول لفئة جديدة (مثال: «معدات طبية» ← جهاز أشعة، سرير طبي، جهاز تنفس…)،
 * - أو أشهر 5 فئات غير موجودة لدى المستخدم، وفي كل منها أشهر 5 أنواع.
 * كل نوع أصل واحد بعينه باسمه الأشهر — لا تجميع لأصلين في عنصر واحد — مع أقرب قالب أعمدة
 * من القوالب التي يرسلها المتصفح.
 */
export interface ValuationTypeSuggestion {
  engine: "ai" | "none";
  types: string[];
  /** معرف أقرب قالب أعمدة (من القوالب المرسلة) أو null. */
  template: string | null;
}

export interface ValuationCategorySuggestion {
  engine: "ai" | "none";
  categories: Array<{ name: string; types: string[]; template: string | null }>;
}

type Template = { id: string; name: string };

const MAX_TYPES = 5;
const MAX_CATEGORIES = 5;
const CACHE_LIMIT = 300;
/** نموذج خفيف: الاقتراح نص قصير والسرعة أهم (أقل من ثانية تقريبًا). */
export const TYPE_SUGGEST_DEFAULT_MODEL = "gemini-3.5-flash-lite";

const TYPES_SCHEMA: ResponseSchema = {
  type: SchemaType.OBJECT,
  properties: {
    types: { type: SchemaType.ARRAY, items: { type: SchemaType.STRING } },
    template: { type: SchemaType.STRING },
  },
  required: ["types", "template"],
};

const CATEGORIES_SCHEMA: ResponseSchema = {
  type: SchemaType.OBJECT,
  properties: {
    categories: {
      type: SchemaType.ARRAY,
      items: {
        type: SchemaType.OBJECT,
        properties: {
          name: { type: SchemaType.STRING },
          types: { type: SchemaType.ARRAY, items: { type: SchemaType.STRING } },
          template: { type: SchemaType.STRING },
        },
        required: ["name", "types", "template"],
      },
    },
  },
  required: ["categories"],
};

/** قواعد أسماء الأنواع — مشتركة بين اقتراح الأنواع واقتراح الفئات. */
const TYPE_RULES = [
  "كل نوع = أصل واحد محدد باسمه الأشهر بصيغة المفرد: كلمة واحدة، وكلمتان فقط إن كانت الكلمة وحدها عامة لا تدل على أصل بعينه (مثل «جهاز أشعة» لا «جهاز»، و«سرير طبي» لا «سرير»). لا تضف كلمة ثانية إن كانت الأولى تكفي («راوتر» لا «راوتر شبكة»). لا كلمات عامة وحدها مثل جهاز، معدة، آلة، كرسي، طاولة، شاشة.",
  "ممنوع الجمع بين أصلين في نوع واحد: لا «مكاتب وطاولات» بل «مكتب»، ولا «خزائن ودواليب» بل «دولاب»، ولا «/» ولا «أو».",
  `الأنواع الـ${MAX_TYPES} مختلفة بوضوح، لا مترادفات ولا متشابهات (لا «دولاب» و«خزانة» معًا، ولا «سنترال» و«مقسم» معًا).`,
  "بلا علامات تجارية أو موديلات أو مقاسات، ولا تكرر اسم الفئة.",
];

const clean = (value: unknown, max: number) =>
  String(value ?? "")
    .replace(/[\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

/** احتياط: إن جمع النموذج أصلين («مكتب / طاولة»، «مكتب أو طاولة»، «مكتب، طاولة») نبقي الأول. */
const firstAsset = (value: unknown) => clean(String(value ?? "").split(/\s*[/|،,؛;]\s*|\s+(?:أو|او)\s+/)[0], 40);

/** أنواع نظيفة: أصل واحد لكل عنصر، بلا تكرار ولا اسم الفئة نفسه. */
function cleanTypes(raw: unknown, category: string) {
  const seen = new Set<string>([category]);
  const types: string[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const name = firstAsset(item);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    types.push(name);
    if (types.length === MAX_TYPES) break;
  }
  return types;
}

const templateLine = (templates: Template[], what: string) =>
  templates.length
    ? `template ${what}: معرّف أقرب قالب أعمدة من: ${templates.map((t) => `${t.id} (${t.name})`).join("، ")}. إن لم يقترب أي منها فاختر ${templates[0]!.id}.`
    : 'template: "".';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

@Injectable()
export class ValuationTypeSuggestService {
  private readonly logger = new Logger(ValuationTypeSuggestService.name);
  private readonly apiKey =
    process.env.MV_TYPE_SUGGEST_AI_KEY?.trim() ||
    process.env.MV_DATA_EXTRACTION_AI_KEY?.trim() ||
    process.env.GEMINI_API_KEY?.trim() ||
    "";
  private readonly modelName = process.env.MV_TYPE_SUGGEST_AI_MODEL?.trim() || TYPE_SUGGEST_DEFAULT_MODEL;
  /** احتياطي عند فشل النموذج الخفيف. */
  private readonly fallbackModelName = DATA_EXTRACTION_DEFAULT_MODEL;
  private readonly timeoutMs = Math.max(3_000, Number(process.env.MV_TYPE_SUGGEST_AI_TIMEOUT_MS) || 12_000);
  /** الفئات تُطلب بضغطة زر مرة واحدة: الجودة أهم من ثانية إضافية، فالنموذج الأقوى أولًا. */
  private readonly categoriesModels = [
    process.env.MV_CATEGORY_SUGGEST_AI_MODEL?.trim() || DATA_EXTRACTION_DEFAULT_MODEL,
    this.modelName,
  ];
  /** نفس الفئة تُقترح مرة واحدة فقط (حتى إعادة تشغيل الخادم). */
  private readonly cache = new Map<string, Promise<ValuationTypeSuggestion>>();

  /* ── أنواع فئة واحدة ── */

  async suggest(context: MvAccessContext, body: unknown): Promise<ValuationTypeSuggestion> {
    const input = this.input(context, body);
    const category = clean(input.category, 80);
    if (!category) throw new BadRequestException("اكتب اسم الفئة أولًا.");
    const templates = this.templates(input.templates);
    if (!this.apiKey) return { engine: "none", types: [], template: null };

    const key = `${category.toLowerCase()}|${templates.map((t) => t.id).join(",")}`;
    const cached = this.cache.get(key);
    if (cached) return cached;
    const task = this.askTypes(category, templates);
    this.cache.set(key, task);
    if (this.cache.size > CACHE_LIMIT) this.cache.delete(this.cache.keys().next().value!);
    const result = await task;
    // لا نحفظ الفشل: المحاولة التالية تسأل النموذج من جديد
    if (result.engine === "none") this.cache.delete(key);
    return result;
  }

  private async askTypes(category: string, templates: Template[]): Promise<ValuationTypeSuggestion> {
    const prompt = [
      `قائمة منسدلة «نوع الأصل» لتقييم الأصول. الفئة: «${category}».`,
      `أعطني أشهر ${MAX_TYPES} أنواع أصول داخلها.`,
      ...TYPE_RULES,
      templateLine(templates, "للفئة"),
    ].join("\n");
    const raw = await this.generate(prompt, TYPES_SCHEMA, 512, "types");
    if (!raw) return { engine: "none", types: [], template: null };
    const types = cleanTypes(raw.types, category);
    if (!types.length) return { engine: "none", types: [], template: null };
    const tpl = clean(raw.template, 40);
    return { engine: "ai", types, template: templates.some((t) => t.id === tpl) ? tpl : null };
  }

  /* ── فئات كاملة بأنواعها ── */

  async suggestCategories(context: MvAccessContext, body: unknown): Promise<ValuationCategorySuggestion> {
    const input = this.input(context, body);
    const templates = this.templates(input.templates);
    // الفئات الموجودة: أسماء فقط أو { name, types } — الأنواع تمنع اقتراح فئة تتداخل معها
    const current = (Array.isArray(input.existing) ? input.existing : [])
      .map((row) => {
        const r = (row && typeof row === "object" ? row : { name: row }) as { name?: unknown; types?: unknown };
        const types = (Array.isArray(r.types) ? r.types : []).map((t) => clean(t, 40)).filter(Boolean).slice(0, 12);
        return { name: clean(r.name, 80), types };
      })
      .filter((r) => r.name)
      .slice(0, 60);
    const existing = current.map((r) => r.name);
    if (!this.apiKey) return { engine: "none", categories: [] };

    const prompt = [
      "قوائم منسدلة لمقيّم أصول (آلات ومعدات ومنقولات): «الفئة» وداخل كل فئة «نوع الأصل».",
      `أعطني أشهر ${MAX_CATEGORIES} فئات أصول يحتاجها المقيّم عادة، وفي كل فئة أشهر وأوضح ${MAX_TYPES} أنواع.`,
      current.length
        ? `الفئات الموجودة لديه بأنواعها — لا تقترحها ولا فئة يرادف اسمها أو تتداخل أنواعها معها، ولا تكرر أنواعها: ${current
            .map((r) => (r.types.length ? `${r.name} (${r.types.join("، ")})` : r.name))
            .join("؛ ")}.`
        : "",
      "اسم الفئة قصير وواضح بلا «ال» التعريف مثل الموجودة (مثال: «معدات طبية» لا «المعدات الطبية»)، والفئات مختلفة بوضوح عن بعضها وعن الموجودة، ولا يتكرر نوع في فئتين.",
      "الأنواع أصول ثابتة تُقيَّم (آلات، أجهزة، معدات، مركبات، أثاث) لا مستهلكات ولا ملابس ولا أدوات صغيرة.",
      ...TYPE_RULES,
      templateLine(templates, "لكل فئة"),
    ]
      .filter(Boolean)
      .join("\n");
    const raw = await this.generate(prompt, CATEGORIES_SCHEMA, 2048, "categories", this.categoriesModels);
    const taken = new Set(existing.map((n) => n.toLowerCase()));
    const usedTypes = new Set<string>(current.flatMap((r) => r.types));
    const categories: ValuationCategorySuggestion["categories"] = [];
    for (const row of Array.isArray(raw?.categories) ? raw.categories : []) {
      const r = (row ?? {}) as { name?: unknown; types?: unknown; template?: unknown };
      const name = clean(r.name, 60);
      if (!name || taken.has(name.toLowerCase())) continue;
      const types = cleanTypes(r.types, name).filter((t) => !usedTypes.has(t));
      if (!types.length) continue;
      taken.add(name.toLowerCase());
      types.forEach((t) => usedTypes.add(t));
      const tpl = clean(r.template, 40);
      categories.push({ name, types, template: templates.some((t) => t.id === tpl) ? tpl : null });
      if (categories.length === MAX_CATEGORIES) break;
    }
    return categories.length ? { engine: "ai", categories } : { engine: "none", categories: [] };
  }

  /* ── مشترك ── */

  private input(context: MvAccessContext, body: unknown) {
    if (!context.userId) throw new UnauthorizedException("يجب تسجيل الدخول.");
    return body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  }

  private templates(raw: unknown): Template[] {
    return (Array.isArray(raw) ? raw : [])
      .map((t) => ({
        id: clean((t as { id?: unknown })?.id, 40),
        name: clean((t as { name?: unknown })?.name, 60),
      }))
      .filter((t) => /^[\w-]+$/.test(t.id) && t.name)
      .slice(0, 20);
  }

  /** يسأل النموذج الخفيف ثم الاحتياطي، ويعيد JSON الرد أو null. */
  private async generate(
    prompt: string,
    schema: ResponseSchema,
    maxOutputTokens: number,
    label: string,
    order: string[] = [this.modelName, this.fallbackModelName],
  ): Promise<Record<string, unknown> | null> {
    const models = Array.from(new Set(order.filter(Boolean)));
    for (const modelName of models) {
      try {
        const started = Date.now();
        const model = new GoogleGenerativeAI(this.apiKey).getGenerativeModel({
          model: modelName,
          generationConfig: {
            responseMimeType: "application/json",
            responseSchema: schema,
            // النماذج الخفيفة بلا إعداد تفكير؛ الكاملة بأقل مستوى
            ...(/lite/.test(modelName)
              ? {}
              : /^models\/gemini-[3-9]|^gemini-[3-9]/.test(modelName)
                ? { thinkingConfig: { thinkingLevel: "low" } }
                : { temperature: 0.2 }),
            maxOutputTokens,
          },
        } as Parameters<GoogleGenerativeAI["getGenerativeModel"]>[0]);
        const result = await model.generateContent(prompt, { timeout: this.timeoutMs });
        const finish = result.response.candidates?.[0]?.finishReason;
        if (finish && finish !== "STOP") throw new Error(`incomplete response (${finish})`);
        const raw = JSON.parse(result.response.text()) as Record<string, unknown>;
        this.logger.log(`${label} suggestion by ${modelName} in ${Date.now() - started}ms`);
        return raw;
      } catch (error) {
        this.logger.warn(`${label} suggestion with ${modelName} failed: ${errorText(error)}`);
      }
    }
    return null;
  }
}
