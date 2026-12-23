import assert from "node:assert/strict";
import { test } from "node:test";
import {
  approximateTaqeemCondition,
  guessTaqeemSector,
  literalTaqeemCondition,
  UNKNOWN_APPROXIMATION_SECTORS,
} from "../src/machine-valuation/taqeem/taqeem-approximation";
import { mapCondition, TAQEEM_CONDITIONS } from "../src/machine-valuation/taqeem/taqeem-mapping";

const sectorOf = (name: string) => guessTaqeemSector({ name })?.value ?? null;

test("every approximated sector is from the official Qima list", () => {
  assert.deepEqual(UNKNOWN_APPROXIMATION_SECTORS, []);
});

test("asset names map to the closest Qima sector", () => {
  const cases: Array<[string, string | null]> = [
    ["سيارة هيونداي اكسنت فضي 2017", "المواصلات"],
    ["شاحنة نقل ثقيل", "المواصلات"],
    ["مركبة", "المواصلات"],
    ["Vehicle 862", "المواصلات"],
    ["رافعة شوكية تجريبية", "الخدمات اللوجستية"],
    ["رافعة برجية", "أعمال البناء"],
    ["بلكر اسمنت", "أعمال البناء"],
    ["مضخة اسمنت", "أعمال البناء"],
    ["مكيف سبليت LG", "الكهرباء"],
    ["LG AC", "الكهرباء"],
    ["ثلاجة", "الكهرباء"],
    ["مولد كهربائي", "الكهرباء"],
    ["جهاز كمبيوتر + الملحقات", "الاتصالات"],
    ["حاسب آلي محمول-701334", "الاتصالات"],
    ["جهاز انذار مع حساس وبطاريه داخليه", "الاتصالات"],
    ["طابعة HP", "الطباعة"],
    ["آلة تصوير (ناسخة/فوتوكوبي) Canon", "الطباعة"],
    ["مفرمة لحم ايطالى 1.5 حصان", "الضيافة"],
    ["طاولة استيل كبدة وشكشوكة مع 4شعلة", "الضيافة"],
    ["سرير", "الضيافة"],
    ["سرير كشف", "المستشفيات والمراكز الطبية"],
    ["سلة ستيل للتفايات الطبية", "الادوية والاجهزة الطبية"],
    ["جهاز نبض الجنين هيديكو + الطابعة", "الادوية والاجهزة الطبية"],
    ["أسطوانة أكسجين", "الادوية والاجهزة الطبية"],
    ["أسطوانة غاز حديد", "النفط والغاز"],
    ["خزان غاز 1000 لتر", "النفط والغاز"],
    ["محطة تحلية 200جالون مع خزان 80 لتر", "المياه"],
    ["برميل بلدية مقاس 70", "الصرف الصحي"],
    ["عجانة سورى تصنيع 100 كيلو", "الأغذية والمشروبات"],
    ["مكينة تغليف", "التعبئة والتغليف"],
    ["ماكينة خياطة صناعية", "الغزل والنسيج"],
    ["جرار زراعي", "الزراعة"],
    ["طائرة بدون طيار", "الطيران"],
    ["قارب صيد", "البحرية"],
    ["كسارة حجر", "التعدين"],
    // بلا قطاع مقارب: يبقى للنوع الافتراضي أو لاختيار المستخدم.
    ["كرسي مكتب", null],
    ["دباسة مكتب", null],
    ["طفاية حريق", null],
    ["مظلة مع ماسورة 4 بوصه قماش", null],
    ["كسارة بلاستيك", null],
    ["مضخة هيدروليكية", null],
    ["Asset 084", null],
    ["", null],
  ];
  for (const [name, sector] of cases) assert.equal(sectorOf(name), sector, name);
});

test("words match whole, with Arabic prefixes and spelling variants", () => {
  assert.equal(sectorOf("المكيفات"), "الكهرباء");
  assert.equal(sectorOf("والسيارة"), "المواصلات");
  assert.equal(sectorOf("مغسلة استيل للمطبخ"), "الضيافة");
  assert.equal(sectorOf("براد استيل مياة حار"), "المياه");
  assert.equal(sectorOf("TRUCKS"), "المواصلات");
  assert.equal(sectorOf("بطاقة"), null, "part of a word is not a match");
  assert.equal(sectorOf("scarf"), null, "«car» inside a word is not a match");
});

test("the type written in asset valuation leads, then the name, the valuation type, the description and the template", () => {
  assert.deepEqual(guessTaqeemSector({ assetType: "شاحنة", name: "آلة تصوير" }),
    { value: "المواصلات", source: "assetType", from: "شاحنة" });
  assert.deepEqual(guessTaqeemSector({ name: "كرين", typeName: "سيارات", description: "مكيف" }),
    { value: "أعمال البناء", source: "name", from: "كرين" });
  assert.deepEqual(guessTaqeemSector({ name: "Asset 1", typeName: "معدات ثقيلة" }),
    { value: "أعمال البناء", source: "typeName", from: "معدات ثقيلة" });
  assert.deepEqual(guessTaqeemSector({ name: "Asset 1", description: "رأس تريلا" }),
    { value: "المواصلات", source: "description", from: "تريلا" });
  assert.deepEqual(guessTaqeemSector({ name: "Asset 1", template: "car" }),
    { value: "المواصلات", source: "template", from: "سيارات" });
  assert.deepEqual(guessTaqeemSector({ name: "Asset 1", category: "vehicle" }),
    { value: "المواصلات", source: "category", from: "مركبات" });
  assert.equal(guessTaqeemSector({ name: "Asset 1", template: "machine", category: "other" }), null);
  // كلمة معروفة بلا قطاع في الاسم تمنع التخمين من الوصف أو القالب.
  assert.equal(guessTaqeemSector({ name: "طفاية حريق", description: "شاحنة", template: "car" }), null);
});

test("conditions without an exact match get the closest Qima condition", () => {
  const cases: Array<[string, string | null]> = [
    ["سكراب", "خردة"],
    ["اسكراب حديد", "خردة"],
    ["تالف", "خردة"],
    ["غير صالح للاستخدام", "خردة"],
    ["Scrapped", "خردة"],
    ["رديء جدًا", "ضعيف"],
    ["ردئ جدا", "ضعيف"],
    ["سيء جدا", "ضعيف"],
    ["معطل", "ضعيف"],
    ["لا يعمل", "ضعيف"],
    ["يحتاج صيانة", "ضعيف"],
    ["Damaged", "ضعيف"],
    ["غير جيد", "ضعيف"],
    ["شبه جديد", "ممتاز"],
    ["Like New", "ممتاز"],
    ["ممتاز جدا", "ممتاز"],
    ["جديد لم يستخدم", "جديد"],
    ["بحالة جيدة جدا", "جيد جداً"],
    ["جيد نوعا ما", "مقبول"],
    ["عادي", "مقبول"],
    ["بحالة جيدة", "جيد"],
    ["مستعمل", "جيد"],
    ["Used", "جيد"],
    ["أخرى", null],
    ["", null],
  ];
  for (const [value, condition] of cases) {
    assert.equal(approximateTaqeemCondition(value)?.value ?? null, condition, value);
  }
  assert.ok(TAQEEM_CONDITIONS.every((value) => mapCondition(value) ?? literalTaqeemCondition(value)),
    "Qima's own values are exact, never approximated");
  assert.equal(literalTaqeemCondition("جيد جدا"), "جيد جداً");
});
