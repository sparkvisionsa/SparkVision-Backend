/**
 * عناوين أعمدة فريدة لملف مرفوع: العنوان المكرر لا يمسح عموده السابق في الصف
 * (كان ‎rowObj[header] = value‎ يكتب فوقه). أول ظهور يبقى كما هو، والتكرار يصير «العنوان (2)»، «(3)»…
 * مع تخطي أي اسم موجود أصلاً في الملف. العنوان الفارغ يصير ‎Column N‎ (رقم العمود).
 * يُطبَّق على الرفع الجديد فقط؛ البيانات المحفوظة لا تتغير.
 */
export function uniqueHeaders(headers: readonly string[]): string[] {
  const named = headers.map((header, index) => {
    const text = String(header ?? "").trim();
    return text || `Column ${index + 1}`;
  });
  const taken = new Set(named);
  const seen = new Set<string>();
  return named.map((name) => {
    if (!seen.has(name)) {
      seen.add(name);
      return name;
    }
    let n = 2;
    while (taken.has(`${name} (${n})`)) n += 1;
    const unique = `${name} (${n})`;
    taken.add(unique);
    seen.add(unique);
    return unique;
  });
}
