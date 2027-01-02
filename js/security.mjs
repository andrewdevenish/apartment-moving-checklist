/**
 * Security-focused helpers for untrusted user content and URL/data boundaries.
 * Keep this module free of browser-only APIs so its behaviour can be unit tested.
 */

export const MAX_CHECKLIST_BACKUP_BYTES = 2 * 1024 * 1024;
export const MAX_CHECKLIST_BACKUP_ITEMS = 1000;
export const MAX_CHECKLIST_CATEGORY_LENGTH = 200;

const SAFE_DOCUMENT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Encode data for insertion into an HTML text node or quoted attribute. */
export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  }[character]));
}

/**
 * Accept only one safe Firestore document-ID segment.
 * This is input validation, not an authorization check; Firestore rules remain
 * responsible for deciding whether the signed-in user can access the record.
 */
export function isSafeDocumentId(value) {
  return typeof value === "string" && SAFE_DOCUMENT_ID.test(value);
}

function requireStringField(record, field, maxLength, { required = false } = {}) {
  if (!(field in record)) {
    if (required) throw new Error(`Backup item ${field} is missing.`);
    return;
  }

  const value = record[field];
  if (typeof value !== "string" || value.length > maxLength) {
    throw new Error(`Backup item ${field} is invalid or too long.`);
  }
  if (required && !value.trim()) {
    throw new Error(`Backup item ${field} cannot be empty.`);
  }
}

/**
 * Validate an imported backup before it can replace the active checklist.
 * Unknown fields are ignored by normalizeItem for forward compatibility.
 */
export function validateChecklistBackup(backup, fileSize) {
  if (!Number.isSafeInteger(fileSize) || fileSize < 0) {
    throw new Error("The backup file size is invalid.");
  }
  if (fileSize > MAX_CHECKLIST_BACKUP_BYTES) {
    throw new Error("The backup file is too large. The limit is 2 MB.");
  }

  const items = Array.isArray(backup)
    ? backup
    : backup && typeof backup === "object" && !Array.isArray(backup)
      ? backup.items
      : null;

  if (!Array.isArray(items)) {
    throw new Error("The backup does not contain a valid item list.");
  }
  if (items.length > MAX_CHECKLIST_BACKUP_ITEMS) {
    throw new Error(`The backup contains too many items. The limit is ${MAX_CHECKLIST_BACKUP_ITEMS}.`);
  }

  const seenIds = new Set();
  items.forEach((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`Backup item ${index + 1} is invalid.`);
    }

    requireStringField(item, "name", 150, { required: true });
    requireStringField(item, "cat", MAX_CHECKLIST_CATEGORY_LENGTH);
    requireStringField(item, "status", 80);
    requireStringField(item, "priority", 40);
    requireStringField(item, "qty", 60);
    requireStringField(item, "notes", 900);

    if ("id" in item && item.id !== null && item.id !== "") {
      const id = item.id;
      if (
        !((typeof id === "string" && id.length <= 128) ||
          (typeof id === "number" && Number.isFinite(id)))
      ) {
        throw new Error(`Backup item ${index + 1} has an invalid identifier.`);
      }
      const normalizedId = String(id);
      if (seenIds.has(normalizedId)) {
        throw new Error("The backup contains duplicate item identifiers.");
      }
      seenIds.add(normalizedId);
    }

    if (item.cost !== undefined && item.cost !== null && item.cost !== "") {
      if (typeof item.cost !== "number" && typeof item.cost !== "string") {
        throw new Error(`Backup item ${index + 1} has an invalid cost.`);
      }
      const cost = Number(item.cost);
      if (!Number.isFinite(cost) || cost < 0 || cost > Number.MAX_SAFE_INTEGER) {
        throw new Error(`Backup item ${index + 1} has an invalid cost.`);
      }
    }

    if (
      "suggested" in item &&
      typeof item.suggested !== "boolean" &&
      item.suggested !== 0 &&
      item.suggested !== 1
    ) {
      throw new Error(`Backup item ${index + 1} has an invalid suggestion flag.`);
    }
  });

  return items;
}
