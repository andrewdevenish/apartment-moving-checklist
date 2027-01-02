import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

import {
  MAX_CHECKLIST_BACKUP_BYTES,
  MAX_CHECKLIST_BACKUP_ITEMS,
  escapeHtml,
  isSafeDocumentId,
  validateChecklistBackup
} from "../js/security.mjs";

const jsDirectory = new URL("../js/", import.meta.url);

test("HTML escaping neutralizes common markup and attribute-breaking payloads", () => {
  const payloads = [
    "<script>alert(1)</script>",
    '"><img src=x onerror=alert(1)>',
    "' autofocus onfocus='alert(1)",
    "</textarea><svg onload=alert(1)>",
    "&lt;script&gt;"
  ];

  for (const payload of payloads) {
    const escaped = escapeHtml(payload);
    assert.equal(escaped.includes("<"), false, "unescaped less-than sign");
    assert.equal(escaped.includes(">"), false, "unescaped greater-than sign");
    assert.equal(escaped.includes('"'), false, "unescaped double quote");
    assert.equal(escaped.includes("'"), false, "unescaped single quote");
  }

  assert.equal(
    escapeHtml('"><img src=x onerror=alert(1)>'),
    "&quot;&gt;&lt;img src=x onerror=alert(1)&gt;"
  );
});

test("notebook URL identifiers are restricted to one safe path segment", () => {
  for (const valid of ["abc123", "notebook-id_01", "550e8400-e29b-41d4-a716-446655440000"]) {
    assert.equal(isSafeDocumentId(valid), true);
  }

  for (const invalid of [
    "",
    "../users/victim",
    "project/resources/notebook",
    "javascript:alert(1)",
    "contains?query",
    "contains#fragment",
    "has spaces",
    "ümlaut",
    "x".repeat(129),
    null,
    42
  ]) {
    assert.equal(isSafeDocumentId(invalid), false);
  }
});

test("valid checklist backups are accepted without changing their records", () => {
  const item = {
    id: "item-123",
    name: "Desk",
    cat: "Office",
    status: "",
    priority: "Useful",
    qty: "1",
    cost: 125.5,
    notes: "Synthetic test item",
    suggested: false
  };
  const backup = { version: 4, items: [item] };

  assert.deepEqual(validateChecklistBackup(backup, 512), [item]);
  assert.deepEqual(validateChecklistBackup([item], 512), [item]);
});

test("checklist backups reject oversized files, lists, and malformed fields", () => {
  const validItem = { name: "Synthetic item", cat: "Other", notes: "" };

  assert.throws(
    () => validateChecklistBackup({ items: [validItem] }, MAX_CHECKLIST_BACKUP_BYTES + 1),
    /too large/i
  );
  assert.throws(
    () => validateChecklistBackup({ items: Array(MAX_CHECKLIST_BACKUP_ITEMS + 1).fill(validItem) }, 100),
    /too many items/i
  );
  assert.throws(
    () => validateChecklistBackup({ items: [null] }, 100),
    /invalid/i
  );
  assert.throws(
    () => validateChecklistBackup({ items: [{ name: "<script>".repeat(30) }] }, 100),
    /too long/i
  );
  assert.throws(
    () => validateChecklistBackup({ items: [{ name: "No notes", notes: "x".repeat(901) }] }, 100),
    /too long/i
  );
  assert.throws(
    () => validateChecklistBackup({ items: [{ name: "Bad cost", cost: Infinity }] }, 100),
    /invalid cost/i
  );
  assert.throws(
    () => validateChecklistBackup({ items: [{ name: "Bad id", id: "duplicate" }, { name: "Second", id: "duplicate" }] }, 100),
    /duplicate/i
  );
});

test("application code has no unreviewed executable sinks and keeps the HTML sink set bounded", () => {
  const jsFiles = readdirSync(jsDirectory).filter(name => /\.m?js$/.test(name));
  const htmlSinkFiles = [];
  let appHtmlSinkCount = 0;

  for (const fileName of jsFiles) {
    const source = readFileSync(new URL(fileName, jsDirectory), "utf8");
    assert.doesNotMatch(
      source,
      /\beval\s*\(|\bnew\s+Function\b|\bdocument\.write\s*\(|\.insertAdjacentHTML\s*\(|\.outerHTML\s*=/,
      "Review executable/HTML sink in js/" + fileName
    );

    const sinkCount = (source.match(/\.innerHTML\s*=/g) || []).length;
    if (sinkCount) htmlSinkFiles.push(fileName);
    if (fileName === "app.js") appHtmlSinkCount = sinkCount;
  }

  assert.deepEqual(htmlSinkFiles, ["app.js"]);
  // Keep the reviewed innerHTML sink count stable so a new sink triggers review.
  assert.equal(appHtmlSinkCount, 7);

  const appSource = readFileSync(new URL("app.js", jsDirectory), "utf8");
  assert.match(appSource, /\.\/security\.mjs/);
  assert.match(appSource, /validateChecklistBackup\(backup, file\.size\)/);
  assert.match(appSource, /escapeHtml/);
  assert.match(appSource, /url\.origin !== location\.origin/);
  assert.match(appSource, /url\.protocol !== "https:"/);
  assert.match(appSource, /popup\.opener\s*=\s*null/);
  const escapedKindAttributePrefix = "data-kind=\"" + "$" + "{escapeHtml(";
  assert.equal(appSource.split(escapedKindAttributePrefix).length - 1, 5);

  const notePageSource = readFileSync(new URL("note-page.js", jsDirectory), "utf8");
  assert.match(notePageSource, /PREVIEW_MODE,\s*auth/);\n  assert.match(notePageSource, /isSafeDocumentId\(projectId\)/);
  assert.match(notePageSource, /isSafeDocumentId\(notebookId\)/);
  assert.match(notePageSource, /isSafeDocumentId\(pageId\)/);
});
