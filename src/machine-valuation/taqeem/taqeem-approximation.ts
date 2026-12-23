/**
 * تقريب «نوع الأصل» و«الحالة المادية» إلى أقرب قيمة في قوائم منصة «قيمة» عندما لا يوجد مقابل حرفي.
 *
 * - يُستخدم في الرفع فقط: لا يكتب شيئًا في الأصل، فيبقى نوعه وحالته في «تقييم الأصول» كما أدخلهما المستخدم.
 * - قواعد ثابتة بالكلمات (لا ذكاء اصطناعي): نفس البيانات تعطي دائمًا نفس النتيجة، فلا تتغير بصمة الحزمة بين فحصين.
 * - كل تقريب يعود ومعه الكلمة التي بُني عليها، ويظهر للمستخدم تنبيهًا يراجعه أو يغيّره.
 * - ما لا يقترب بوضوح من أي قيمة يعود ‎null‎ ولا يُختار له شيء.
 */
import { TAQEEM_CONDITIONS, TAQEEM_SECTORS, type TaqeemCondition, type TaqeemSector } from "./taqeem-mapping";

/* ───────── تطبيع النص ───────── */

/** أشكال الحروف والتشكيل والهمزات، ثم كلمات منفصلة. */
function normalizeWords(value: unknown): string[] {
  if (typeof value !== "string" && typeof value !== "number") return [];
  return String(value)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u0610-\u061A\u064B-\u065F\u0670\u0640\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/ؤ/g, "و")
    .replace(/ئ/g, "ي")
    .replace(/ء/g, "")
    // «4شعلة» و«10سم»: الرقم الملتصق بالكلمة كلمة منفصلة.
    .replace(/(\p{N})(\p{L})/gu, "$1 $2")
    .replace(/(\p{L})(\p{N})/gu, "$1 $2")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

const ARABIC_PREFIXES = ["وال", "بال", "فال", "كال", "لل", "ال"];

/** الكلمة وأشكالها بلا «و» العطف و«ال» وأخواتها، وبلا جمع الإنجليزية (‎s‎). */
function wordForms(word: string): Set<string> {
  const forms = new Set([word]);
  const base = word.length > 3 && word.startsWith("و") ? word.slice(1) : word;
  forms.add(base);
  for (const candidate of [word, base]) {
    for (const prefix of ARABIC_PREFIXES) {
      if (candidate.startsWith(prefix) && candidate.length - prefix.length >= 3) forms.add(candidate.slice(prefix.length));
    }
  }
  if (/^[a-z]{4,}$/.test(word)) {
    if (word.endsWith("es")) forms.add(word.slice(0, -2));
    if (word.endsWith("s")) forms.add(word.slice(0, -1));
  }
  return forms;
}

interface Phrase<T> {
  value: T;
  /** النص كما كُتب في القاموس، لعرضه للمستخدم. */
  label: string;
  words: string[];
  /** ترتيب القاعدة في القاموس (للتفضيل عند التساوي). */
  rank: number;
}

function compile<T>(rules: ReadonlyArray<readonly [T, ...string[]]>): Phrase<T>[] {
  const phrases: Phrase<T>[] = [];
  rules.forEach(([value, ...labels], rank) => {
    for (const label of labels) {
      const words = normalizeWords(label);
      if (words.length) phrases.push({ value, label, words, rank });
    }
  });
  return phrases;
}

interface Hit<T> {
  phrase: Phrase<T>;
  at: number;
}

/** كل مواضع ظهور عبارات القاموس في النص (العبارة كلمات متتالية كاملة، لا جزء من كلمة). */
function findHits<T>(text: unknown, phrases: readonly Phrase<T>[]): Hit<T>[] {
  const forms = normalizeWords(text).map(wordForms);
  const hits: Hit<T>[] = [];
  for (const phrase of phrases) {
    for (let at = 0; at + phrase.words.length <= forms.length; at += 1) {
      if (phrase.words.every((word, offset) => forms[at + offset]!.has(word))) {
        hits.push({ phrase, at });
        break;
      }
    }
  }
  return hits;
}

/* ───────── نوع الأصل ───────── */

/** يوقف البحث: الأصل معروف ولا يقابله أي قطاع في «قيمة» (مثل طفايات الحريق). */
const NO_SECTOR = null;
/** مثل ‎NO_SECTOR‎ لكن فقط إن لم تدل كلمة أخرى في نفس النص على قطاع («طاولة … شعلة» = مطبخ). */
const WEAK_NO_SECTOR = "weak";
type SectorValue = TaqeemSector | typeof NO_SECTOR | typeof WEAK_NO_SECTOR;
type SectorRule = readonly [SectorValue, ...string[]];

/**
 * قاموس القطاعات. الأطول (عدد كلمات) يغلب، ثم القطاع الأخص (الطب والبحرية والطيران والزراعة)،
 * ثم الكلمة الأسبق في النص — فالاسم العربي يبدأ عادة بنوع الأصل نفسه («مكيف مع شاشة» = مكيف).
 */
const SECTOR_RULES: readonly SectorRule[] = [
  ["المستشفيات والمراكز الطبية",
    "سرير مستشفى", "سرير مريض", "سرير طبي", "سرير كشف", "سلم كشف", "كرسي طبيب", "كراسي طبيب", "كرسي متحرك",
    "كراسي متحركة", "نقالة", "غرفة عمليات", "طاولة عمليات", "عيادة", "مستشفى", "مستوصف", "كشف", "مشاية",
    "hospital bed", "wheelchair", "stretcher", "operating table", "clinic", "hospital"],
  ["الادوية والاجهزة الطبية",
    "طبي", "طبية", "طبيب", "أجهزة طبية", "جهاز طبي", "دواء", "أدوية", "صيدلية", "جهاز ضغط", "مقياس ضغط",
    "سماعة طبية", "سماعة كشف", "ترمومتر", "ميزان حرارة", "أوتوكلاف", "اوتوكلاف", "معقم", "جهاز تعقيم",
    "تخطيط قلب", "أشعة", "سونار", "ألتراساوند", "منظار", "مجهر", "ميكروسكوب", "حاضنة أطفال", "جهاز تنفس",
    "أكسجين", "نبض الجنين", "جنين", "شورت ويف", "علاج طبيعي", "أسنان", "مختبر", "عينات", "محاقن", "إسعاف", "اسعافات", "تحاليل",
    "موجات صوتية", "موجات", "اترا سوند", "التراساوند", "بانوراما", "هرمونات", "تحليل دم", "صورة دم", "كمادات",
    "البشرة", "بشرة",
    "ecg", "ekg", "x-ray", "xray", "ultrasound", "defibrillator", "ventilator", "nebulizer", "stethoscope",
    "autoclave", "sterilizer", "microscope", "centrifuge", "syringe", "medical", "dental", "surgical",
    "biohazard", "laboratory", "pharmacy"],
  ["البحرية",
    "قارب", "قوارب", "يخت", "سفينة", "سفن", "زورق", "لنش", "جت سكي", "دباب بحري", "محرك بحري", "مرسى",
    "boat", "yacht", "ship", "vessel", "jet ski", "marine", "outboard"],
  ["الطيران",
    "طائرة", "طائرات", "طيارة", "هليكوبتر", "مروحية", "درون", "طائرة بدون طيار",
    "aircraft", "airplane", "helicopter", "drone", "uav", "aviation"],
  ["الزراعة",
    "جرار زراعي", "تراكتور", "حراثة", "محراث", "حصادة", "بذارة", "رشاش مبيدات", "مرشة", "بيت محمي",
    "بيوت محمية", "صوبة", "ري بالتنقيط", "منظومة ري", "رشاش محوري", "مضخة ري", "مزرعة", "زراعي", "زراعية",
    "دواجن", "فقاسة", "حاضنة بيض", "علف", "أعلاف",
    "tractor", "harvester", "plough", "plow", "seeder", "irrigation", "greenhouse", "agricultural", "farm",
    "poultry", "sprayer"],
  ["المواصلات",
    "سيارة", "سيارات", "مركبة", "مركبات", "شاحنة", "شاحنات", "تريلا", "تريلة", "تريلر", "حافلة", "حافلات",
    "باص", "باصات", "أتوبيس", "ميكروباص", "ميني باص", "ونيت", "بيك اب", "بيكاب", "جيب", "فان", "دباب",
    "دراجة نارية", "دراجات نارية", "موتوسيكل", "لوري", "صهريج", "قلاب", "سطحة", "ديانا", "هايس", "كوستر",
    "ليموزين", "سيارة إسعاف", "رافعة سيارات", "جنوط", "إطارات",
    "car", "vehicle", "truck", "lorry", "bus", "minibus", "van", "pickup", "suv", "sedan", "trailer",
    "motorcycle", "motorbike", "tanker", "automobile"],
  ["الخدمات اللوجستية",
    "رافعة شوكية", "رافعات شوكية", "شوكية", "فوركلفت", "فورك لفت", "رافعة طبالي", "رافعة بالتات", "جاك طبالي",
    "باليت", "طبلية", "طبالي", "سير ناقل", "ترولي", "عربة يدوية", "رف تخزين", "رفوف تخزين", "أرفف تخزين",
    "ستاكر",
    "forklift", "pallet", "stacker", "conveyor", "trolley", "hand truck", "racking"],
  ["الطباعة",
    "طابعة", "طابعات", "مطبعة", "ماكينة طباعة", "آلة طباعة", "ناسخة", "فوتوكوبي", "آلة تصوير", "ماكينة تصوير",
    "بلوتر", "printer", "copier", "photocopier", "plotter", "printing", "risograph"],
  ["التعبئة والتغليف",
    "تغليف", "تعبئة", "ماكينة تغليف", "ماكينة تعبئة", "خط تعبئة", "شرنك", "ماكينة ليبل",
    "packaging", "packing", "filling machine", "wrapping", "sealing machine", "capping", "labeling machine"],
  ["الغزل والنسيج",
    "ماكينة خياطة", "مكينة خياطة", "خياطة", "نسيج", "غزل", "حياكة", "تطريز", "نول", "أوفرلوك",
    "sewing", "textile", "loom", "knitting", "embroidery", "spinning", "overlock"],
  ["الأغذية والمشروبات",
    "عجانة", "مخبز", "مخابز", "مصنع أغذية", "خط إنتاج غذائي", "بسترة", "تعليب", "عصارة", "معصرة", "مطحنة",
    "محمصة", "ماكينة آيس كريم", "ماكينة عصير",
    "bakery", "dough", "pasteurizer", "juicer", "ice cream", "food processing", "beverage"],
  ["الضيافة",
    "فرن", "أفران", "شواية", "قلاية", "صاج", "مفرمة", "جهاز قهوة", "ماكينة قهوة", "مكينة قهوة", "قهوة",
    "اسبريسو", "ماكينة شاي", "سخان ساندوتش", "حوض سخان", "بوفيه", "هود", "طاولة تحضير", "شعلة", "طباخ", "موقد",
    "مواقد", "بوتاجاز", "جرة فول", "مطبخ", "ثلاجة عرض", "غرفة تبريد", "سرير", "أسرة", "كبسولة نوم", "كنب", "كنبة",
    "كوميدينو", "طاولة طعام", "طاولات طعام", "سفرة", "كرسي طعام", "كراسي بار",
    "صواني", "حماصة", "قدر", "عجن", "تسخين مشروبات", "ميني بار", "مرتبة", "مراتب", "ساونا", "جاكوزي",
    "oven", "grill", "fryer", "griddle", "coffee", "espresso", "kitchen", "buffet", "bed", "sofa", "couch",
    "mattress", "hotel", "stove", "cooker", "sleeping pod", "bar chair", "toaster", "trays", "utensils",
    "plates"],
  ["أعمال البناء",
    "حفار", "حفارة", "بوكلين", "شيول", "لودر", "بلدوزر", "جريدر", "مدحلة", "خلاطة خرسانة", "خلاطة اسمنت",
    "خرسانة", "اسمنت", "أسمنت", "بلكر", "مضخة خرسانة", "مضخة اسمنت", "كرين", "رافعة برجية", "ونش", "رافعة",
    "سقالة", "سقالات", "معدة ثقيلة", "معدات ثقيلة", "هيلتي", "دريل",
    "excavator", "loader", "bulldozer", "grader", "backhoe", "roller compactor", "concrete", "cement", "crane",
    "scaffolding", "construction", "heavy equipment"],
  ["التعدين",
    "كسارة", "منجم", "مناجم", "تعدين", "محجر", "غربال اهتزازي", "mining", "crusher", "quarry", "mine"],
  ["النفط والغاز",
    "نفط", "بترول", "خزان وقود", "خزان ديزل", "خزان غاز", "أسطوانة غاز", "أسطوانات غاز", "غاز طبيعي",
    "محطة غاز", "مضخة وقود", "طلمبة بنزين", "محطة وقود", "وقود", "ديزل",
    "petroleum", "fuel", "diesel", "lpg", "pipeline", "oil well", "gas cylinder", "gas tank"],
  ["الصرف الصحي",
    "صرف صحي", "مجاري", "بيارة", "شفط مجاري", "معالجة صرف", "مضخة صرف", "نفايات", "تفايات", "قمامة",
    "حاوية نفايات", "برميل بلدية", "مخلفات",
    "sewage", "wastewater", "septic", "sanitation", "waste", "garbage", "trash"],
  ["المياه",
    "مياه", "تحلية", "محطة تحلية", "فلتر مياه", "فلاتر مياه", "منقي مياه", "تنقية", "مضخة مياه", "طرمبة مياه",
    "ماتور مياه", "غطاس", "خزان مياه", "ماسورة", "مواسير", "أنابيب", "براد مياه",
    "water", "desalination", "reverse osmosis", "purifier", "water pump", "pipes"],
  ["الكهرباء",
    "مولد", "مولدات", "مولد كهربائي", "محول كهربائي", "محول", "لوحة كهرباء", "لوحة توزيع", "طاقة شمسية",
    "ألواح شمسية", "خلايا شمسية", "انفرتر", "بطارية", "بطاريات", "كابل", "كابلات", "عداد كهرباء", "كهربائي",
    "مكيف", "مكيفات", "تكييف", "سبليت", "اسبلت", "مروحة", "ثلاجة", "ثلاجات", "غسالة", "نشافة", "مجفف",
    "ميكروويف", "مايكرويف", "ميكرويف", "مكنسة", "كشاف", "ستاير هوا", "تشيلر", "chiller",
    "generator", "transformer", "solar", "inverter", "ups", "battery", "cable", "air conditioner", "ac",
    "air curtain", "split", "fridge", "refrigerator", "freezer", "washing machine", "microwave", "fan",
    "electrical"],
  ["الاتصالات",
    "جوال", "جوالات", "هاتف", "هواتف", "تلفون", "تليفون", "سنترال", "مقسم هاتف", "راوتر", "موديم", "سويتش",
    "شبكة", "لاسلكي", "واي فاي", "سيرفر", "خادم", "كمبيوتر", "حاسب", "حاسوب", "حاسب آلي", "لابتوب",
    "محطة عمل", "شاشة", "شاشات", "تلفزيون", "تلفاز", "بروجكتر", "جهاز عرض", "كاميرا", "كاميرات", "بصمة",
    "جهاز بصمة", "باركود", "ماسح ضوئي", "سكانر", "مايكروفون", "مايكرفون", "ميكروفون", "مكبر صوت",
    "مقوي صوت", "إنذار", "جهاز إنذار", "هوائي", "أنتينا", "برج اتصالات", "راديو", "تابلت", "آيباد",
    "كاشير", "نقاط بيع", "انترنت", "إنترنت", "حضور وانصراف",
    "phone", "mobile", "router", "modem", "server", "computer", "pc", "laptop", "desktop", "monitor",
    "screen", "tv", "television", "projector", "camera", "cctv", "scanner", "microphone", "speaker",
    "antenna", "network", "wifi", "telecom", "nvr", "dvr", "fingerprint", "tablet", "ipad", "pos"],
  // معروفة وبلا قطاع مقابل في «قيمة»: توقف البحث حتى لا تقودها كلمة عابرة («مظلة مع ماسورة») إلى قطاع
  // خاطئ، فتأخذ النوع الافتراضي أو يختاره المستخدم.
  [NO_SECTOR,
    "طفاية", "طفايات", "طفاية حريق", "طفايات حريق", "مظلة", "مظلات", "كسارة بلاستيك",
    "fire extinguisher", "umbrella"],
  // الأثاث المكتبي: بلا قطاع، إلا إن دلت كلمة أخرى في الاسم نفسه على قطاع.
  [WEAK_NO_SECTOR,
    "مكتب", "مكاتب", "مكتبي", "مكتبية", "كرسي", "كراسي", "كرسى", "طاولة", "طاولات", "ترابيزة", "طرابيزة",
    "دولاب", "دواليب", "خزانة", "رف", "درج", "أدراج",
    "desk", "chair", "table", "cabinet", "shelf"],
];

/** القطاعات الأخص تغلب العامة عند تساوي طول العبارة. */
const SPECIFIC_SECTORS = new Set<SectorValue>([
  "المستشفيات والمراكز الطبية", "الادوية والاجهزة الطبية", "البحرية", "الطيران", "الزراعة",
]);

const SECTOR_PHRASES = compile<SectorValue>(SECTOR_RULES);

function bestSectorHit(text: unknown): Hit<SectorValue> | null {
  let hits = findHits(text, SECTOR_PHRASES);
  if (hits.some((hit) => hit.phrase.value !== WEAK_NO_SECTOR)) {
    hits = hits.filter((hit) => hit.phrase.value !== WEAK_NO_SECTOR);
  }
  let best: Hit<SectorValue> | null = null;
  const score = (hit: Hit<SectorValue>) =>
    [hit.phrase.words.length, SPECIFIC_SECTORS.has(hit.phrase.value) ? 1 : 0, -hit.at, -hit.phrase.rank];
  for (const hit of hits) {
    if (!best) {
      best = hit;
      continue;
    }
    const [a, b] = [score(hit), score(best)];
    const index = a.findIndex((value, i) => value !== b[i]);
    if (index >= 0 && a[index]! > b[index]!) best = hit;
  }
  return best;
}

/** قالب نوع التقييم في «تقييم الأصول» وتصنيف الأصل في تبويب الأصول: احتياط بعد النصوص. */
const SECTOR_BY_TEMPLATE: Record<string, TaqeemSector> = {
  car: "المواصلات",
  computer: "الاتصالات",
  appliance: "الكهرباء",
};
const TEMPLATE_LABELS: Record<string, string> = { car: "سيارات", computer: "أجهزة حاسب", appliance: "أجهزة كهربائية" };
const SECTOR_BY_CATEGORY: Record<string, TaqeemSector> = {
  vehicle: "المواصلات",
  vehicles: "المواصلات",
  electronics: "الاتصالات",
};
const CATEGORY_LABELS: Record<string, string> = { vehicle: "مركبات", vehicles: "مركبات", electronics: "إلكترونيات" };

export type TaqeemSectorSource = "assetType" | "name" | "typeName" | "description" | "template" | "category";

export interface TaqeemSectorGuess {
  value: TaqeemSector;
  source: TaqeemSectorSource;
  /** الكلمة التي بُني عليها التقريب، كما يراها المستخدم. */
  from: string;
}

export interface TaqeemSectorClues {
  /** «نوع الأصل» المكتوب في «تقييم الأصول». */
  assetType?: unknown;
  name?: unknown;
  /** اسم نوع التقييم الذي أنشأه المستخدم في «تقييم الأصول». */
  typeName?: unknown;
  description?: unknown;
  /** قالب نوع التقييم (‎car، machine، computer…‎). */
  template?: unknown;
  /** تصنيف الأصل في تبويب الأصول (‎vehicle، machinery…‎). */
  category?: unknown;
}

/**
 * أقرب قطاع في «قيمة» من بيانات الأصل نفسه. يبدأ بنوع الأصل المكتوب، ثم الاسم، ثم اسم نوع التقييم، ثم الوصف،
 * وأول مصدر فيه كلمة معروفة يحسم (حتى لو كانت كلمة بلا قطاع مثل «طفاية»)، ثم القالب والتصنيف احتياطًا.
 */
export function guessTaqeemSector(clues: TaqeemSectorClues): TaqeemSectorGuess | null {
  const texts: Array<[TaqeemSectorSource, unknown]> = [
    ["assetType", clues.assetType],
    ["name", clues.name],
    ["typeName", clues.typeName],
    ["description", clues.description],
  ];
  for (const [source, text] of texts) {
    const hit = bestSectorHit(text);
    if (!hit) continue;
    const value = hit.phrase.value;
    return value && value !== WEAK_NO_SECTOR ? { value, source, from: hit.phrase.label } : null;
  }
  const template = typeof clues.template === "string" ? clues.template : "";
  if (SECTOR_BY_TEMPLATE[template]) {
    return { value: SECTOR_BY_TEMPLATE[template], source: "template", from: TEMPLATE_LABELS[template]! };
  }
  const category = typeof clues.category === "string" ? clues.category.trim().toLowerCase() : "";
  if (SECTOR_BY_CATEGORY[category]) {
    return { value: SECTOR_BY_CATEGORY[category], source: "category", from: CATEGORY_LABELS[category]! };
  }
  return null;
}

/* ───────── الحالة المادية ───────── */

/**
 * بالترتيب: الأسوأ أولًا حتى لا تُقرأ «غير صالح» أو «لا يعمل» على أنها «صالح» أو «يعمل»،
 * و«شبه جديد» قبل «جديد»، و«جيد جدًا» و«جيد نوعًا ما» قبل «جيد».
 */
const CONDITION_RULES: ReadonlyArray<readonly [TaqeemCondition, ...string[]]> = [
  ["خردة",
    "سكراب", "سكرب", "اسكراب", "سكراپ", "خردة", "خرده", "هالك", "هالكة", "تالف", "تالفة", "تالف كليا",
    "غير صالح", "غير صالحة", "لا يصلح", "مستهلك بالكامل",
    "scrap", "scrapped", "scrape", "junk", "salvage", "wreck", "wrecked", "totaled", "total loss",
    "write off", "written off", "beyond repair", "unusable", "end of life"],
  ["ضعيف",
    "ضعيف", "ضعيفة", "رديء", "ردئ", "رديئ", "رديئة", "ردي", "سيء", "سيئ", "سيئة", "متهالك", "متهالكة",
    "معطل", "معطلة", "عطلان", "خربان", "خربانة", "مكسور", "مكسورة", "لا يعمل", "لايعمل", "غير شغال",
    "يحتاج صيانة", "يحتاج إصلاح", "بحاجة إلى صيانة", "بحاجة لصيانة", "بحاجة إلى إصلاح", "غير جيد",
    "غير مقبول",
    "poor", "bad", "damaged", "broken", "faulty", "defective", "needs repair", "need repair", "not working",
    "out of order", "worn", "worn out", "inoperative", "not good"],
  ["ممتاز",
    "شبه جديد", "شبه جديدة", "كالجديد", "مثل الجديد", "ممتاز", "ممتازة",
    "like new", "as new", "near new", "almost new", "nearly new", "mint", "excellent"],
  ["جديد",
    "جديد", "جديدة", "لم يستخدم", "غير مستخدم", "بالكرتون", "زيرو", "brand new", "unused", "new"],
  ["جيد جداً",
    "جيد جدا", "جيدة جدا", "very good", "verygood"],
  ["مقبول",
    "جيد نوعا ما", "جيد إلى حد ما", "متوسط", "متوسطة", "عادي", "عادية", "معقول", "معقولة", "مقبول",
    "مقبولة", "fair", "average", "acceptable", "ok", "okay", "moderate", "satisfactory"],
  ["جيد",
    "جيد", "جيدة", "سليم", "سليمة", "شغال", "شغالة", "يعمل", "صالح", "صالحة", "مستعمل", "مستعملة",
    "good", "working", "operational", "functional", "serviceable", "used"],
];

const CONDITION_PHRASES = compile<TaqeemCondition>(CONDITION_RULES);

export interface TaqeemConditionGuess {
  value: TaqeemCondition;
  /** الكلمة التي بُني عليها التقريب. */
  from: string;
}

/** الحالة مكتوبة بنص قائمة «قيمة» نفسه (مثل «ضعيف»): مطابقة لا تقريب. */
export function literalTaqeemCondition(value: unknown): TaqeemCondition | null {
  const text = normalizeWords(value).join(" ");
  return text ? TAQEEM_CONDITIONS.find((condition) => normalizeWords(condition).join(" ") === text) ?? null : null;
}

/** أقرب حالة في «قيمة» لحالة بلا مقابل حرفي (مثل «سكراب» ← خردة، «رديء جدًا» ← ضعيف). */
export function approximateTaqeemCondition(value: unknown): TaqeemConditionGuess | null {
  const hits = findHits(value, CONDITION_PHRASES);
  if (!hits.length) return null;
  // القاعدة الأسبق في الترتيب تغلب، ثم العبارة الأطول («جيد جدًا» قبل «جيد»).
  hits.sort((a, b) => a.phrase.rank - b.phrase.rank || b.phrase.words.length - a.phrase.words.length);
  return { value: hits[0]!.phrase.value, from: hits[0]!.phrase.label };
}

/** للاختبار: كل قطاع في القاموس من قائمة «قيمة» الرسمية. */
export const APPROXIMATION_SECTORS = SECTOR_RULES.map(([sector]) => sector).filter(
  (sector): sector is TaqeemSector => sector !== NO_SECTOR && sector !== WEAK_NO_SECTOR,
);

/** للاختبار: أي قيمة في القاموس ليست من قائمة «قيمة» الرسمية (يجب أن تكون فارغة). */
export const UNKNOWN_APPROXIMATION_SECTORS = APPROXIMATION_SECTORS.filter(
  (sector) => !(TAQEEM_SECTORS as readonly string[]).includes(sector),
);
