/** نسخة مطابقة لـ ‎mv-arabic-number-words.ts‎ في الواجهة: نفس التفقيط المستخدم في صفحة بيانات التقرير. */
const ONES = [
  "",
  "واحد",
  "اثنان",
  "ثلاثة",
  "أربعة",
  "خمسة",
  "ستة",
  "سبعة",
  "ثمانية",
  "تسعة",
] as const;

const TEENS = [
  "عشرة",
  "أحد عشر",
  "اثنا عشر",
  "ثلاثة عشر",
  "أربعة عشر",
  "خمسة عشر",
  "ستة عشر",
  "سبعة عشر",
  "ثمانية عشر",
  "تسعة عشر",
] as const;

const TENS = [
  "",
  "",
  "عشرون",
  "ثلاثون",
  "أربعون",
  "خمسون",
  "ستون",
  "سبعون",
  "ثمانون",
  "تسعون",
] as const;

const HUNDREDS = [
  "",
  "مائة",
  "مائتان",
  "ثلاثمائة",
  "أربعمائة",
  "خمسمائة",
  "ستمائة",
  "سبعمائة",
  "ثمانمائة",
  "تسعمائة",
] as const;

/** الأعداد مع المعدود المؤنث («هللة»): 3–10 بلا تاء، ومعها 1 و2 للمركّب والمعطوف. */
const FEMININE_ONES = [
  "",
  "إحدى",
  "اثنتان",
  "ثلاث",
  "أربع",
  "خمس",
  "ست",
  "سبع",
  "ثماني",
  "تسع",
] as const;

type Scale = {
  /** 1، و100 وما شابه («مائة ألف»): ألف / مليون / مليار */
  singular: string;
  /** 2: ألفان / مليونان / ملياران */
  dual: string;
  /** 2 مباشرة قبل «ريال» (مضاف): ألفا / مليونا / مليارا */
  dualBeforeNoun: string;
  /** 3–10: آلاف / ملايين / مليارات */
  plural: string;
  /** 11–99 يتبعها عدد آخر: ألفًا / مليونًا / مليارًا (وقبل «ريال» مباشرة: ‎singular‎) */
  accusative: string;
};

const SCALES: Scale[] = [
  { singular: "", dual: "", dualBeforeNoun: "", plural: "", accusative: "" },
  { singular: "ألف", dual: "ألفان", dualBeforeNoun: "ألفا", plural: "آلاف", accusative: "ألفًا" },
  { singular: "مليون", dual: "مليونان", dualBeforeNoun: "مليونا", plural: "ملايين", accusative: "مليونًا" },
  { singular: "مليار", dual: "ملياران", dualBeforeNoun: "مليارا", plural: "مليارات", accusative: "مليارًا" },
  { singular: "تريليون", dual: "تريليونان", dualBeforeNoun: "تريليونا", plural: "تريليونات", accusative: "تريليونًا" },
];

/** أكبر مبلغ يُكتب بالحروف في التقرير و«قيمة» (حتى المليار). ما فوقه لا يُكتب جزئيًا: يرجع التفقيط نصًا فارغًا. */
export const ARABIC_RIYAL_WORDS_MAX = 999_999_999_999;

/** أكبر مبلغ في أداة «المبلغ بالحروف» (15 رقمًا كما يسمح الحقل، حتى التريليون). */
export const ARABIC_RIYAL_WORDS_TOOL_MAX = 999_999_999_999_999;

/** المبلغ بالهللات (مقرّبًا لهللة): الريالات الكاملة والهللات المتبقية. */
function splitHalalas(value: number): { riyals: number; halalas: number } {
  const cents = Math.round(Math.abs(value) * 100);
  return { riyals: Math.floor(cents / 100), halalas: cents % 100 };
}

/** هل المبلغ أكبر من أن يُكتب بالحروف؟ */
export function arabicRiyalWordsOverLimit(value: number | null | undefined): boolean {
  return value != null && Number.isFinite(value) && splitHalalas(value).riyals > ARABIC_RIYAL_WORDS_MAX;
}

/**
 * «ريال» تطابق العدد (آخر رقمين من المبلغ): 3–10 «ريالات سعودية»، 11–99 «ريالًا سعوديًا»،
 * وغير ذلك (مائة، ألف، مليون…) «ريال سعودي». الواحد والاثنان لهما صيغتهما في ‎riyalWordsFromParts‎.
 */
function riyalNoun(riyals: number): string {
  const lastTwo = riyals % 100;
  if (lastTwo >= 3 && lastTwo <= 10) return "ريالات سعودية";
  if (lastTwo >= 11) return "ريالًا سعوديًا";
  return "ريال سعودي";
}

/**
 * «هللة» تطابق العدد بنفس قواعد الريال: 1 «هللة واحدة»، 2 «هللتان»، 3–10 «هللات»، 11–99 «هللة».
 * في 1 و2 الصيغة هي الكلمة كلها بلا عدد قبلها.
 */
export function halalaNoun(count: number): string {
  if (count === 1) return "هللة واحدة";
  if (count === 2) return "هللتان";
  if (count >= 3 && count <= 10) return "هللات";
  return "هللة";
}

/** العدد 3–99 مع معدود مؤنث: ثلاث، عشر، إحدى عشرة، اثنتا عشرة، خمس وعشرون، خمسون. */
function feminineBelowHundredToWords(value: number): string {
  if (value < 10) return FEMININE_ONES[value] ?? "";
  if (value === 10) return "عشر";
  if (value === 12) return "اثنتا عشرة";
  if (value < 20) return `${FEMININE_ONES[value - 10]} عشرة`;
  const ones = value % 10;
  const tens = Math.floor(value / 10);
  if (ones === 0) return TENS[tens] ?? "";
  return `${FEMININE_ONES[ones]} و${TENS[tens]}`;
}

/** الهللات (1–99) بالحروف: «هللة واحدة»، «هللتان»، «خمس هللات»، «خمسون هللة». */
function halalasToWords(halalas: number): string {
  if (halalas <= 2) return halalaNoun(halalas);
  return `${feminineBelowHundredToWords(halalas)} ${halalaNoun(halalas)}`;
}

function belowHundredToWords(value: number): string {
  if (value < 10) return ONES[value] ?? "";
  if (value < 20) return TEENS[value - 10] ?? "";
  const ones = value % 10;
  const tens = Math.floor(value / 10);
  if (ones === 0) return TENS[tens] ?? "";
  return `${ONES[ones]} و${TENS[tens]}`;
}

function belowThousandToWords(value: number): string {
  if (value < 100) return belowHundredToWords(value);
  const hundreds = Math.floor(value / 100);
  const rest = value % 100;
  const head = HUNDREDS[hundreds] ?? "";
  if (rest === 0) return head;
  return `${head} و${belowHundredToWords(rest)}`;
}

/** «مائتان» تُضاف إلى ما بعدها فتصير «مائتا» (مائتا ألف). */
function hundredsBeforeScale(hundreds: number): string {
  return hundreds === 2 ? "مائتا" : HUNDREDS[hundreds] ?? "";
}

/** ‎beforeNoun‎: المجموعة آخر ما يُكتب قبل «ريال»، فتُضاف إليه: «ألفا ريال»، «مليونا ريال»، «ثمانية وتسعون ألف ريال». */
function scaleGroupToWords(groupValue: number, scaleIndex: number, beforeNoun: boolean): string {
  if (scaleIndex === 0) return belowThousandToWords(groupValue);
  const scale = SCALES[scaleIndex];
  if (!scale) return belowThousandToWords(groupValue);
  const dual = beforeNoun ? scale.dualBeforeNoun : scale.dual;
  if (groupValue === 1) return scale.singular;
  if (groupValue === 2) return dual;
  const hundreds = Math.floor(groupValue / 100);
  const rest = groupValue % 100;
  // 100، 200، 300… ألف: «مائة ألف»، «مائتا ألف»، «ثلاثمائة ألف»
  if (rest === 0) return `${hundredsBeforeScale(hundreds)} ${scale.singular}`;
  // 101 / 102 ألف: «مائة ألف وألف»، «مائة ألف وألفان»
  if (rest <= 2) {
    return `${hundredsBeforeScale(hundreds)} ${scale.singular} و${rest === 1 ? scale.singular : dual}`;
  }
  // 3–10 (ومعها المئات): «ثلاثة آلاف»، «مائة وثلاثة آلاف»
  if (rest <= 10) return `${belowThousandToWords(groupValue)} ${scale.plural}`;
  // 11–99 (ومعها المئات) آخر ما قبل «ريال»: مفرد مضاف «ثمانية وتسعون ألف ريال»، «أحد عشر مليون ريال»
  if (beforeNoun) return `${belowThousandToWords(groupValue)} ${scale.singular}`;
  // 11–99 (ومعها المئات) يتبعها عدد آخر: «أحد عشر ألفًا»، «مائتان وخمسة وثمانون ألفًا وخمسمائة»
  return `${belowThousandToWords(groupValue)} ${scale.accusative}`;
}

/**
 * التفقيط من ريالات صحيحة وهللات (0–99) منفصلة، بلا حد (المستدعي يتحقق من الحد):
 * 1,500 ← «ألف وخمسمائة ريال سعودي لا غير»،
 * 1,500.75 ← «ألف وخمسمائة ريال سعودي وخمس وسبعون هللة لا غير»، 0.5 ← «خمسون هللة لا غير».
 */
export function riyalWordsFromParts(riyals: number, halalas: number, negative = false): string {
  if (riyals === 0 && halalas === 0) return "صفر ريال سعودي لا غير";
  const sign = negative ? "سالب " : "";
  if (riyals === 0) return `${sign}${halalasToWords(halalas)} لا غير`;
  const halalaText = halalas ? ` و${halalasToWords(halalas)}` : "";
  if (riyals === 1) return `${sign}ريال سعودي واحد${halalaText} لا غير`;
  if (riyals === 2) return `${sign}ريالان سعوديان${halalaText} لا غير`;

  const groups: number[] = [];
  let remaining = riyals;
  while (remaining > 0) {
    groups.push(remaining % 1000);
    remaining = Math.floor(remaining / 1000);
  }
  const lastIndex = groups.findIndex((groupValue) => groupValue !== 0);

  const parts: string[] = [];
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const groupValue = groups[index] ?? 0;
    if (groupValue === 0) continue;
    parts.push(scaleGroupToWords(groupValue, index, index === lastIndex));
  }

  return `${sign}${parts.join(" و")} ${riyalNoun(riyals)}${halalaText} لا غير`;
}

/**
 * المبلغ بالحروف كما هو مخزّن (التقرير و«قيمة»): الريالات والهللات بالحروف، و«ريال» و«هللة» مطابقتان للعدد.
 * فوق المليار (أكبر من ‎ARABIC_RIYAL_WORDS_MAX‎) يرجع نصًا فارغًا ولا يكتب جزءًا من المبلغ؛
 * الواجهة تعرض رسالة واضحة عبر ‎arabicRiyalWordsOverLimit‎.
 */
export function numberToArabicRiyalWords(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "";
  const { riyals, halalas } = splitHalalas(value);
  if (riyals > ARABIC_RIYAL_WORDS_MAX) return "";
  return riyalWordsFromParts(riyals, halalas, value < 0);
}
