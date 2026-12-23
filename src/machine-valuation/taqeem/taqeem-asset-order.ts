/**
 * ترتيب الأصول كما في صفحة «تقييم الأصول» — نقل لـ ‎buildPhotosRootAssetEntries‎ و‎sortSubProjectsForDisplay‎
 * من الواجهة: كل ما تحت مجلد صور المعاينة، بالرقم في أول الاسم ثم أبجديًا.
 *
 * الأسماء المتطابقة تُرتَّب بالمعرّف (في الواجهة بآخر تعديل) حتى لا يتغير ترقيم الأصول وبصمة المحتوى
 * لمجرد فتح أصل وحفظه.
 */

export interface AssetTreeRow {
  _id: string;
  parent: string | null;
  name: string;
}

const PHOTO_FOLDER_NAMES = new Set(["الصور", "صور", "صور المعاينة", "2.صور المعاينة"]);

const isRoot = (parent: string | null): boolean => parent == null || parent.trim() === "";

function numericPrefix(name: string): number | null {
  const match = name.trim().match(/^(\d+)\s*[.\-]/);
  return match ? Number(match[1]) : null;
}

const collator = new Intl.Collator("ar");

export function rowsUnderPhotosRoot<T extends AssetTreeRow>(rows: readonly T[]): T[] {
  const root = rows.find((row) => isRoot(row.parent) && PHOTO_FOLDER_NAMES.has(row.name.trim()));
  if (!root) return [];
  const byId = new Map(rows.map((row) => [row._id, row]));
  const under = rows.filter((row) => {
    const seen = new Set<string>();
    let parent = row.parent;
    while (parent && parent.trim()) {
      if (parent === root._id) return true;
      if (seen.has(parent)) return false;
      seen.add(parent);
      parent = byId.get(parent)?.parent ?? null;
    }
    return false;
  });
  return under.sort((a, b) => {
    const left = numericPrefix(a.name);
    const right = numericPrefix(b.name);
    if (left !== null && right !== null && left !== right) return left - right;
    if (left !== null && right === null) return -1;
    if (left === null && right !== null) return 1;
    const leftPhotos = PHOTO_FOLDER_NAMES.has(a.name.trim()) ? 0 : 1;
    const rightPhotos = PHOTO_FOLDER_NAMES.has(b.name.trim()) ? 0 : 1;
    if (leftPhotos !== rightPhotos) return leftPhotos - rightPhotos;
    return collator.compare(a.name, b.name) || (a._id < b._id ? -1 : a._id > b._id ? 1 : 0);
  });
}
