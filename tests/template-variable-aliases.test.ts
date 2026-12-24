import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { PPTX_TEMPLATE_VARIABLE_ALIASES } from "../src/machine-valuation/pptx-template-merge.service";

/** يقرأ جدول ‎PLACEHOLDER_FIELDS‎ من عامل Word كما هو مكتوب في الملف. */
function readWordWorkerPlaceholderFields(): Record<string, string> {
  const source = readFileSync(path.join(__dirname, "..", "docx-worker", "merge_docx.py"), "utf8");
  const block = source.match(/^PLACEHOLDER_FIELDS:[^=]*=\s*\{([\s\S]*?)^\}/m);
  assert.ok(block, "PLACEHOLDER_FIELDS not found in docx-worker/merge_docx.py");
  const fields: Record<string, string> = {};
  for (const line of block[1]!.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const entry = line.match(/^\s*"([^"]+)"\s*:\s*"([^"]+)",?\s*$/);
    assert.ok(entry, `unexpected line in PLACEHOLDER_FIELDS: ${line}`);
    assert.ok(!(entry[1]! in fields), `duplicate name in PLACEHOLDER_FIELDS: ${entry[1]}`);
    fields[entry[1]!] = entry[2]!;
  }
  return fields;
}

const sorted = (table: Record<string, string>) =>
  Object.entries(table).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

test("template variables: the PowerPoint table and the Word worker table are the same", () => {
  assert.deepEqual(sorted(PPTX_TEMPLATE_VARIABLE_ALIASES), sorted(readWordWorkerPlaceholderFields()));
});

test("template variables: both spellings are recognised", () => {
  const word = readWordWorkerPlaceholderFields();
  for (const name of ["صفة", "صفتة"]) {
    assert.equal(PPTX_TEMPLATE_VARIABLE_ALIASES[name], "clientRepresentativeRole", name);
    assert.equal(word[name], "clientRepresentativeRole", name);
  }
  for (const name of ["رأي_القيمة_رقما_وكتابة", "رأي_القيمة_رقما_وكتابتا"]) {
    assert.equal(PPTX_TEMPLATE_VARIABLE_ALIASES[name], "finalValueOpinion", name);
    assert.equal(word[name], "finalValueOpinion", name);
  }
});
