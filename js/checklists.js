/*
 * Checklist collections and type metadata.
 *
 * The current application supports the moving checklist type. Keeping the
 * type identifier on every record gives future checklist families a stable
 * extension point without changing how moving items are stored today.
 */
import { createStarterChecklist, normalizeItem } from "./checklist.js";

export const CHECKLIST_TYPES = Object.freeze({
  MOVING: "moving"
});

export const DEFAULT_CHECKLIST_TYPE = CHECKLIST_TYPES.MOVING;
export const DEFAULT_CHECKLIST_NAME = "Moving checklist";
export const LOCAL_CHECKLISTS_KEY = "apartmentMovingChecklists.v1";
export const ACTIVE_PERSONAL_CHECKLIST_KEY = "apartmentMovingActiveChecklistId.v1";

/** Create a uniquely identified checklist with a fresh copy of the starter tasks. */
export function createChecklistRecord(name, id = crypto.randomUUID(), type = DEFAULT_CHECKLIST_TYPE) {
  return {
    id,
    name: String(name || DEFAULT_CHECKLIST_NAME).trim().slice(0, 60) || DEFAULT_CHECKLIST_NAME,
    type,
    items: createStarterChecklist()
  };
}

/**
 * Load the browser's checklist collection.
 *
 * If this is an older browser with only the original single-list storage key,
 * the supplied items become the first "Moving checklist" without modification.
 */
export function loadLocalChecklistStore(fallbackItems) {
  let saved = null;

  try {
    saved = JSON.parse(localStorage.getItem(LOCAL_CHECKLISTS_KEY) || "null");
  } catch (error) {
    // A damaged index must not prevent users from recovering the original list.
  }

  const checklists = Array.isArray(saved?.checklists)
    ? saved.checklists
        .filter(entry => entry && typeof entry.id === "string" && Array.isArray(entry.items))
        .map(entry => ({
          id: entry.id,
          name: String(entry.name || DEFAULT_CHECKLIST_NAME).slice(0, 60),
          type: String(entry.type || DEFAULT_CHECKLIST_TYPE),
          items: entry.items.map(normalizeItem)
        }))
    : [];

  // Migrate the old single-list browser storage into the collection format.
  if (!checklists.length) {
    checklists.push({
      id: "current",
      name: DEFAULT_CHECKLIST_NAME,
      type: DEFAULT_CHECKLIST_TYPE,
      items: fallbackItems.map(normalizeItem)
    });
  }

  const savedActiveId = typeof saved?.activeId === "string" ? saved.activeId : "";
  const activeId = checklists.some(entry => entry.id === savedActiveId)
    ? savedActiveId
    : checklists[0].id;

  const validClosedKeys = new Set(checklists.map(entry => `personal:${entry.id}`));
  const closedIds = Array.isArray(saved?.closedIds)
    ? saved.closedIds.filter(key => typeof key === "string" && validClosedKeys.has(key))
    : [];

  // If the browser closed its last tab before a page interruption, reopen the
  // selected checklist rather than leaving the application without an active tab.
  if (closedIds.includes(`personal:${activeId}`)) {
    const firstOpen = checklists.find(entry => !closedIds.includes(`personal:${entry.id}`));
    if (firstOpen) {
      // An open tab is preferable when one is available.
      return { checklists, activeId: firstOpen.id, closedIds };
    }
    closedIds.splice(closedIds.indexOf(`personal:${activeId}`), 1);
  }

  return { checklists, activeId, closedIds };
}

/** Persist the browser-only checklist collection and the active tab together. */
export function saveLocalChecklistStore(store) {
  localStorage.setItem(LOCAL_CHECKLISTS_KEY, JSON.stringify({
    checklists: store.checklists,
    activeId: store.activeId,
    closedIds: store.closedIds
  }));

  localStorage.setItem(ACTIVE_PERSONAL_CHECKLIST_KEY, store.activeId);
}

/** Choose a readable, non-duplicate name for the next checklist. */
export function nextChecklistName(entries, baseName = DEFAULT_CHECKLIST_NAME) {
  const existing = new Set(entries.map(entry => entry.name.toLocaleLowerCase()));
  if (!existing.has(baseName.toLocaleLowerCase())) return baseName;

  let suffix = 2;
  while (existing.has(`${baseName} ${suffix}`.toLocaleLowerCase())) suffix += 1;
  return `${baseName} ${suffix}`;
}
