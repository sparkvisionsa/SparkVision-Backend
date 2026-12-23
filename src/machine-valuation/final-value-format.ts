/**
 * القيمة النهائية في دمج Word وPPTX كما هي مخزّنة ومرسلة لـ«قيمة»: بلا كسور إن كانت ريالًا كاملًا،
 * وإلا هللتان (1,500 ← «1,500»، 1,500.75 ← «1,500.75»، 1,500.5 ← «1,500.50»).
 */
export function formatFinalValueNumber(amount: number): string {
  const digits = Math.round(Math.abs(amount) * 100) % 100 === 0 ? 0 : 2;
  return new Intl.NumberFormat("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
    useGrouping: true,
  }).format(amount);
}
