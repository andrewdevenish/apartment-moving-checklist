/*
 * Checklist grouping and group-preference helpers.
 *
 * These functions decide which heading an item belongs under and how group
 * headings are ordered. Rendering stays in app.js.
 */

import { STATUSES } from "./checklist.js";

// Keep saved legacy values intact while presenting neutral public labels.
const LEGACY_STATUS_LABELS = {
  "Roommate has it / provided": "Household has it / provided",
  "Confirm with roommate": "Confirm with household"
};

export const RESOLVED_STATUSES = [
  "Have it / bringing",
  "Roommate has it / provided",
  "Done / arranged",
  "Packed",
  "Not bringing"
];

/** Whether a status counts toward the move-readiness percentage. */
export function isResolvedStatus(status) {
  return RESOLVED_STATUSES.includes(status);
}

/** Return the heading used for an item in the selected grouping mode. */
export function getGroupLabel(item, mode) {
  switch (mode) {
    case "status":
      return LEGACY_STATUS_LABELS[item.status] || item.status || "No status";

    case "priority":
      return item.priority || "No priority";

    case "completion":
      return isResolvedStatus(item.status) ? "Resolved" : "Not resolved";

    case "suggestions":
      return item.suggested ? "Assistant suggestions" : "Main checklist";

    case "cost":
      if (item.cost === "" || item.cost === undefined) return "Not estimated";
      return Number(item.cost) > 0 ? "Has estimate" : "No purchase planned";

    case "category":
    default:
      return item.cat || "Uncategorized";
  }
}

/** Keep group order predictable and meaningful for each grouping mode. */
export function compareGroupLabels(first, second, mode) {
  if (mode === "category") return first.localeCompare(second);

  if (mode === "status") {
    const storedStatus = label => Object.keys(LEGACY_STATUS_LABELS)
      .find(status => LEGACY_STATUS_LABELS[status] === label) || label;
    return STATUSES.indexOf(storedStatus(first)) - STATUSES.indexOf(storedStatus(second));
  }

  if (mode === "priority") {
    const priorityRank = {
      Essential: 0,
      Useful: 1,
      Personal: 2,
      Optional: 3
    };

    return (priorityRank[first] ?? 9) - (priorityRank[second] ?? 9) ||
      first.localeCompare(second);
  }

  if (mode === "completion") {
    return (first === "Resolved" ? 0 : 1) - (second === "Resolved" ? 0 : 1);
  }

  if (mode === "suggestions") {
    return (first === "Main checklist" ? 0 : 1) -
      (second === "Main checklist" ? 0 : 1);
  }

  if (mode === "cost") {
    const costRank = {
      "Has estimate": 0,
      "No purchase planned": 1,
      "Not estimated": 2
    };

    return (costRank[first] ?? 9) - (costRank[second] ?? 9);
  }

  return first.localeCompare(second);
}

/** Read the user's grouping choice and collapsed groups from browser storage. */
export function loadGroupPreferences(storageKey) {
  const preferences = {
    mode: "category",
    collapsedGroups: new Set()
  };

  try {
    const savedMode = localStorage.getItem(`${storageKey}.groupBy`);
    const allowedModes = [
      "category",
      "status",
      "priority",
      "completion",
      "suggestions",
      "cost"
    ];

    if (allowedModes.includes(savedMode)) {
      preferences.mode = savedMode;
    }

    const savedGroups = JSON.parse(
      localStorage.getItem(`${storageKey}.collapsedGroups`) || "[]"
    );

    if (Array.isArray(savedGroups)) {
      preferences.collapsedGroups = new Set(
        savedGroups.filter(value => typeof value === "string")
      );
    }
  } catch (error) {
    // Invalid saved preferences fall back to category grouping with all groups open.
  }

  return preferences;
}

/** Persist the selected grouping mode and the currently collapsed group keys. */
export function saveGroupPreferences(storageKey, mode, collapsedGroups) {
  try {
    localStorage.setItem(`${storageKey}.groupBy`, mode);
    localStorage.setItem(
      `${storageKey}.collapsedGroups`,
      JSON.stringify([...collapsedGroups])
    );
  } catch (error) {
    // A storage quota or privacy setting should not stop checklist editing.
  }
}
