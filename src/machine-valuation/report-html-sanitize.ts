import createDOMPurify, { type DOMPurify } from "dompurify";
import { JSDOM } from "jsdom";

/**
 * تنظيف حقول النص المنسّق في بيانات التقرير قبل الحفظ، بنفس قواعد الواجهة
 * (‎Spark-Vision/src/lib/report-html-sanitize.ts‎): إعدادات ‎DOMPurify‎ الافتراضية، فيبقى التنسيق
 * (عريض، مائل، قوائم، جداول، ألوان، محاذاة، صور) ويُحذف السكربت ومعالجات الأحداث وروابط ‎javascript:‎.
 */
let purifier: DOMPurify | null = null;

export function sanitizeReportHtml(html: string): string {
  if (!html || !/[<&]/.test(html)) return html;
  purifier ??= createDOMPurify(new JSDOM("").window as unknown as Parameters<typeof createDOMPurify>[0]);
  return purifier.sanitize(html);
}
