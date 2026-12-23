/**
 * حساب قيمة الأصل على الخادم — نقل حرفي لدوال محرّك «تقييم الأصول» في الواجهة
 * (num، pct، costParts، colsOf، effBasis، basePrice، csum، cadj، adoptedRow، opinionFor، rptAsset)
 * مع ‎fromHost()‎ و‎restore()‎ اللتين تحددان ما يراه المستخدم على الشاشة.
 *
 * اختلاف واحد مقصود: سنة التقييم الفارغة تُؤخذ من تاريخ التقييم بدل السنة الحالية، حتى لا تتغير القيمة
 * المرفوعة بمرور الوقت.
 *
 * مطابق للمحرك أيضًا: «12٫5» والأرقام الفارسية تُقرأ (localized_number_patch)، الكمية حتى 3 منازل عشرية،
 * سنة صنع بعد سنة التقييم ← عمر 0، والقيمة السالبة ← 0 (cost_warn_patch).
 *
 * دوال نقية بلا أي وصول لقاعدة البيانات.
 */

type Dict = Record<string, any>;

export interface ValuationColumn {
  id: string;
  kind?: string;
  hidden: boolean;
  nok: boolean;
  mch: boolean;
}

export interface ValuationType {
  id: string;
  /** الاسم الذي أعطاه المستخدم للنوع في «تقييم الأصول» (إن وُجد). */
  name?: string;
  tpl: string;
  cols: ValuationColumn[];
}

export interface CostShape {
  cScrap: boolean;
  cFunc: boolean;
  cEcon: boolean;
  cDis: boolean;
  useF: boolean;
  rnd: boolean;
}

export interface ValuationConfig {
  types: ValuationType[];
  hidePrice: boolean;
  hideBid: boolean;
  /** أعمدة التكلفة الموحّدة على مستوى المشروع (‎CST‎)؛ ‎null‎ = تُستنتج من أول أصل بأسلوب التكلفة. */
  cost: CostShape | null;
  /** أسماء قائمة «الحالة» في المشروع. */
  conditions: string[];
}

/** حقول الأصل كما تصل للواجهة من ‎serializePicAsset‎. */
export interface ValuationAssetSource {
  quantity?: unknown;
  brand?: unknown;
  model?: unknown;
  manufactureYear?: unknown;
  kilometersDriven?: unknown;
  asset_location?: unknown;
  newAssetLocation?: unknown;
  assetType?: unknown;
  writtenDescription?: unknown;
  valuation?: unknown;
}

export interface ValuationState {
  qty: number;
  desc: string;
  specs: Record<string, string>;
  val: Dict;
}

const ARABIC_DIGITS = "٠١٢٣٤٥٦٧٨٩";
const PERSIAN_DIGITS = "۰۱۲۳۴۵۶۷۸۹";

/** الأرقام العربية والفارسية ← لاتينية (نفس جدول ‎normalize-arabic-search.ts‎ في الواجهة). */
const latinDigits = (text: string): string =>
  text
    .replace(/[٠-٩]/g, (digit) => String(ARABIC_DIGITS.indexOf(digit)))
    .replace(/[۰-۹]/g, (digit) => String(PERSIAN_DIGITS.indexOf(digit)));

/** كما في الواجهة (‎parseLocalizedNumber‎): «٫» فاصلة عشرية، و«٬» و«,» والمسافات فواصل آلاف. */
export const num = (value: unknown): number | null => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const n = parseFloat(
    latinDigits(String(value ?? ""))
      .replace(/٫/g, ".")
      .replace(/[,٬\s]/g, ""),
  );
  return Number.isFinite(n) ? n : null;
};

export const pct = (value: unknown): number | null => {
  const n = num(value);
  return n == null ? null : Math.max(0, Math.min(100, n));
};

export const r2 = (n: number): number => Math.round(n * 100) / 100;

export const cleanYear = (value: unknown): string =>
  latinDigits(String(value ?? ""))
    .replace(/\D/g, "")
    .slice(0, 4);

/* ───────── الإعدادات (asset-valuation-defaults.js) ───────── */

const NOK_DEFAULT = ["atype", "serial", "loc", "vin", "plate"];
const MCH_DEFAULT = ["serial", "vin", "plate"];
const BUILTIN_TYPES = ["general", "car", "machine", "computer", "furniture", "appliance"];
const DEFAULT_CONDITIONS = ["جديد", "ممتاز", "جيد جدًا", "جيد", "مقبول", "رديء", "خردة", "أخرى"];

const column = (id: string, extra: Partial<ValuationColumn> = {}): ValuationColumn => ({
  id,
  hidden: false,
  nok: NOK_DEFAULT.includes(id),
  mch: MCH_DEFAULT.includes(id),
  ...(id === "cond" ? { kind: "cond" } : {}),
  ...extra,
});
const quantityColumn = () => column("qty", { kind: "qty", nok: true, mch: true });

function defaultColumns(template: string): ValuationColumn[] {
  const hidden = { hidden: true };
  if (template === "car") {
    return [
      column("atype"), column("maker"), column("model"), column("year"), column("cond"), quantityColumn(),
      column("odo"), column("vin"), column("plate", hidden), column("color"), column("fuel", hidden),
      column("trans", hidden), column("loc"),
    ];
  }
  const base = [
    column("atype"), column("maker"), column("model"), column("serial"), column("year"), column("cond"),
    quantityColumn(), column("power"),
  ];
  return template === "machine" ? [...base, column("hrs"), column("loc")] : [...base, column("loc")];
}

const builtinType = (id: string, template = id): ValuationType => ({
  id,
  tpl: template,
  cols: defaultColumns(template),
});

const costShapeOf = (value: Dict | null | undefined): CostShape => {
  const v = value ?? {};
  return {
    cScrap: !!v.cScrap,
    cFunc: !!v.cFunc,
    cEcon: !!v.cEcon,
    cDis: !!v.cDis,
    useF: !!v.useF,
    rnd: v.rnd !== false,
  };
};

const isObject = (value: unknown): value is Dict =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** يطبّع ‎assetValuationSettings‎ المحفوظة في المشروع إلى ما يعمل به المحرّك فعلاً. */
export function normalizeValuationConfig(raw: unknown): ValuationConfig {
  let types = BUILTIN_TYPES.map((id) => builtinType(id));
  const config: ValuationConfig = {
    types,
    hidePrice: false,
    hideBid: false,
    cost: null,
    conditions: [...DEFAULT_CONDITIONS],
  };
  if (!isObject(raw) || raw.v !== 1) return config;
  const settings = raw;

  if (Array.isArray(settings.CONDS)) {
    const names = settings.CONDS
      .map((entry: unknown) => (Array.isArray(entry) && typeof entry[0] === "string" ? entry[0].trim() : ""))
      .filter(Boolean);
    if (names.length) config.conditions = names;
  }
  if (isObject(settings.CST)) config.cost = costShapeOf(settings.CST);
  if (isObject(settings.MCO)) {
    if (settings.MCO.hp !== undefined) config.hidePrice = !!settings.MCO.hp;
    if (settings.MCO.hb !== undefined) config.hideBid = !!settings.MCO.hb;
  }

  if (settings.T2 && Array.isArray(settings.TYPES) && settings.TYPES.length) {
    types = settings.TYPES
      .filter((type: Dict) => type && type.id && Array.isArray(type.cols))
      .map((type: Dict) => {
        const id = String(type.id);
        return {
          id,
          ...(typeof type.name === "string" && type.name.trim() ? { name: type.name.trim() } : {}),
          tpl: String(type.tpl || (BUILTIN_TYPES.includes(id) ? id : "general")),
          cols: type.cols
            .filter((col: Dict) => col && col.id)
            .map((col: Dict): ValuationColumn => {
              const colId = String(col.id);
              return {
                id: colId,
                hidden: !!col.hidden,
                nok: col.nok === undefined ? NOK_DEFAULT.includes(colId) : !!col.nok,
                mch: col.mch === undefined ? MCH_DEFAULT.includes(colId) : !!col.mch,
                ...(col.kind ? { kind: String(col.kind) } : {}),
              };
            }),
        };
      });
  } else if (Array.isArray(settings.TYPES)) {
    for (const type of settings.TYPES as Dict[]) {
      if (type && type.id && !BUILTIN_TYPES.includes(type.id)) types.push(builtinType(String(type.id), "general"));
    }
  }
  if (!types.length) types = [builtinType("general")];

  for (const type of types) {
    const quantity = type.cols.find((col) => col.id === "qty");
    if (!quantity) {
      const condition = type.cols.findIndex((col) => col.id === "cond");
      type.cols.splice(condition >= 0 ? condition + 1 : 1, 0, quantityColumn());
    } else {
      Object.assign(quantity, { kind: "qty", hidden: false, mch: true, nok: true });
    }
    if (!type.cols.find((col) => col.id === "atype")) type.cols.unshift(column("atype"));
  }
  if ((Number(settings.TV) || 1) < 2) {
    for (const id of ["computer", "furniture", "appliance"]) {
      if (!types.find((type) => type.id === id)) types.push(builtinType(id));
    }
  }
  if (!settings.T2 && Array.isArray(settings.extra) && settings.extra.length) {
    const general = types.find((type) => type.id === "general") ?? types[0]!;
    for (const entry of settings.extra) {
      const id = Array.isArray(entry) && entry[0] ? String(entry[0]) : "";
      // العمود المضاف بالصيغة القديمة يُنشأ في المحرّك بلا ‎nok/mch‎، فتُحسب نسبته.
      if (id && !general.cols.find((col) => col.id === id)) {
        general.cols.push({ id, hidden: false, nok: false, mch: false });
      }
    }
  }
  config.types = types;
  return config;
}

/* ───────── الأصل كما يعرضه المحرّك (fromHost + restore) ───────── */

const TYPE_BY_ASSET_TYPE: Record<string, string> = {
  vehicles: "car",
  machinery: "machine",
  electronics: "computer",
  furniture: "furniture",
};
const PLACEHOLDER = /^\s*\[[^\]]*\]\s*$/;

export function valuationState(asset: ValuationAssetSource, config: ValuationConfig): ValuationState {
  const stored = isObject(asset.valuation) && isObject(asset.valuation.x) ? asset.valuation.x : {};
  const specs: Record<string, string> = {};
  for (const [key, value] of Object.entries(isObject(stored.specs) ? stored.specs : {})) {
    specs[key] = value == null ? "" : String(value);
  }
  const val: Dict = { price: "", count: "", factor: "", ...(isObject(stored.val) ? stored.val : {}) };

  const quantity = num(asset.quantity);
  // الكمية حتى 3 منازل عشرية (كانت تُقرّب لعدد صحيح)
  const qty = quantity == null ? num(stored.qty) ?? 1 : Math.max(0, Math.round(quantity * 1000) / 1000);

  // الحقول المشتركة مع تبويب الأصول تُقرأ دائماً من وثيقة الأصل نفسها.
  specs.maker = asset.brand == null ? "" : String(asset.brand);
  specs.model = asset.model == null ? "" : String(asset.model);
  specs.year = asset.manufactureYear == null ? "" : String(asset.manufactureYear);
  specs.odo = asset.kilometersDriven == null ? "" : String(asset.kilometersDriven);
  if (!String(specs.loc || "").trim()) {
    const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
    const location = text(asset.newAssetLocation) || text(asset.asset_location);
    if (location) specs.loc = location;
  }
  if (!val.ctype) {
    const type = TYPE_BY_ASSET_TYPE[String(asset.assetType ?? "")];
    if (type && config.types.find((candidate) => candidate.id === type)) val.ctype = type;
  }
  if (val.cScrap === undefined && String(val.res ?? "").trim() !== "") val.cScrap = true;
  for (const key of Object.keys(specs)) {
    if (PLACEHOLDER.test(specs[key] || "")) specs[key] = "";
  }
  specs.year = cleanYear(specs.year);
  return { qty, desc: typeof asset.writtenDescription === "string" ? asset.writtenDescription : "", specs, val };
}

/**
 * يوحّد أعمدة التكلفة على كل أصول التكلفة (‎mInferAll‎): من إعدادات المشروع، أو من أول أصل بأسلوب التكلفة.
 * الترتيب مهم، لذلك تُمرَّر الأصول بترتيب صفحة «تقييم الأصول».
 */
export function applySharedCostShape(states: ValuationState[], config: ValuationConfig): void {
  const first = states.find((state) => state.val.method === "cost");
  const shape = config.cost ?? (first ? costShapeOf(first.val) : null);
  if (!shape) return;
  for (const state of states) {
    if (state.val.method === "cost") Object.assign(state.val, shape);
  }
}

/* ───────── أسلوب السوق ───────── */

export const typeOf = (state: ValuationState, config: ValuationConfig): ValuationType =>
  config.types.find((type) => type.id === state.val.ctype) ?? config.types[0]!;

export const colsOf = (state: ValuationState, config: ValuationConfig): ValuationColumn[] =>
  typeOf(state, config).cols.filter((col) => !col.hidden && !col.mch && col.kind !== "qty");

export const effBasis = (row: Dict, config: ValuationConfig): string => {
  if (config.hideBid) return "price";
  if (config.hidePrice) return "bid";
  const price = num(row.price) != null;
  const bid = num(row.bid) != null;
  if (row.basis === "price" && price) return "price";
  if (row.basis === "bid" && bid) return "bid";
  return bid ? "bid" : price ? "price" : row.basis || "bid";
};

export const basePrice = (row: Dict, config: ValuationConfig): number | null =>
  num(effBasis(row, config) === "bid" ? row.bid : row.price);

export const csum = (row: Dict, cols: ValuationColumn[]): number =>
  cols.reduce((sum, col) => sum + (col.nok ? 0 : num(((row.f || {})[col.id] || {}).k) || 0), 0);

export const cadj = (row: Dict, cols: ValuationColumn[], config: ValuationConfig): number | null => {
  const price = basePrice(row, config);
  return price == null ? null : price * (1 + csum(row, cols) / 100);
};

export const adoptedRow = (state: ValuationState): Dict | null => {
  const v = state.val;
  return v.adoptId
    ? (Array.isArray(v.comps) ? (v.comps as Dict[]) : []).find((row) => row && row.id === v.adoptId) ?? null
    : null;
};

/* ───────── أسلوب التكلفة ───────── */

/** ‎costParts(x).unit‎ مع كل الخيارات: خردة، إهلاك، تقادم وظيفي واقتصادي، فك، وقيم يدوية (ov). */
export function costUnit(state: ValuationState, defaultValuationYear: number): number | null {
  const v = state.val;
  const replacement = num(v.rcn);
  if (replacement == null) return null;
  const overrides: Dict = isObject(v.ov) ? v.ov : {};
  const pick = <T extends number | null>(key: string, computed: T): number | T =>
    ["base", "dc", "ar"].includes(key) ? computed : num(overrides[key]) ?? computed;

  const year = num(state.specs.year);
  const life = num(v.life);
  const valuationYear = num(v.vyear) ?? defaultValuationYear;
  // سنة صنع بعد سنة التقييم ← عمر 0 (لا الفرق المطلق)
  const age = pick("age", year != null && year > 1800 ? Math.max(0, valuationYear - year) : num(v.age));
  const automatic = age != null && life != null && life > 0 ? Math.min(1, age / life) * 100 : null;
  const physical = pct(v.phys) ?? automatic ?? 0;
  const residual = pct(v.res) ?? 0;

  const scrap = v.cScrap ? pick("S", (replacement * residual) / 100) : 0;
  const base = pick("base", replacement - scrap);
  const depreciation = pick("dep", (base * physical) / 100);
  let unit: number = pick("dc", base - depreciation);
  if (v.cFunc) unit = pick("afterF", unit * (1 - (pct(v.func) ?? 0) / 100));
  if (v.cEcon) unit = pick("afterE", unit * (1 - (pct(v.econ) ?? 0) / 100));
  if (v.cScrap) unit = pick("ar", unit + scrap);
  if (v.cDis) {
    const factor = pct(v.disf);
    const automaticDismantling = factor != null ? (unit * factor) / 100 : null;
    unit = pick("afterD", unit - (num(v.dis) ?? automaticDismantling ?? 0));
  }
  // القيمة السالبة ← 0
  return Math.max(0, unit);
}

/* ───────── رأي القيمة ───────── */

export interface AssetValue {
  method: "market" | "cost" | null;
  unit: number | null;
  quantity: number;
  total: number | null;
  /** أسلوب التكلفة وسنة التقييم فارغة: استُخدمت سنة تاريخ التقييم. */
  usedDefaultYear: boolean;
}

export function assetValue(
  state: ValuationState,
  config: ValuationConfig,
  defaultValuationYear: number,
): AssetValue {
  const v = state.val;
  const method = v.method === "market" || v.method === "cost" ? v.method : null;
  const quantity = num(state.qty) ?? 1;
  const empty: AssetValue = { method, unit: null, quantity, total: null, usedDefaultYear: false };
  if (!method) return empty;

  let base: number | null;
  if (method === "cost") {
    base = costUnit(state, defaultValuationYear);
  } else {
    const row = adoptedRow(state);
    base = row ? cadj(row, colsOf(state, config), config) : null;
  }
  if (base == null) return empty;
  const factor = v.useF ? pct(v.factor) : null;
  const opinion = Math.max(0, base * (1 - (factor || 0) / 100));
  const unit = v.rnd !== false ? Math.trunc(opinion + 1e-9) : r2(opinion);
  return {
    method,
    unit,
    quantity,
    total: r2(unit * quantity),
    usedDefaultYear: method === "cost" && num(v.vyear) == null,
  };
}

/** «التقييم مكتمل» في صفحة تقييم الأصول. */
export const isValuationDone = (state: ValuationState): boolean => state.val.done === true;
