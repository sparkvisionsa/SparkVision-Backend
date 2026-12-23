/**
 * صيانة وقت الإقلاع (ترحيلات، فهارس، تنظيف دوري، عامل التسجيلات المدمج).
 * ‎MV_SKIP_STARTUP_MAINTENANCE=1‎ يوقفها، لتشغيل الخادم محليًا على قاعدة الإنتاج دون أي كتابة عند الإقلاع.
 * بلا المتغير (أو بأي قيمة أخرى) يبقى كل شيء كما هو.
 */
export function skipStartupMaintenance(): boolean {
  return process.env.MV_SKIP_STARTUP_MAINTENANCE === "1";
}
