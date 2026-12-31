/*
 * Project notebooks.
 *
 * Each notebook is a separate feature record. Projects store only a reference
 * to the notebook, while the notebook's pages and text live in their own
 * Firestore workspace document or browser-storage record.
 */

export const PROJECT_NOTES_STORAGE_KEY = "apartmentMovingNotes.v1";
export const MAX_NOTEBOOKS_PER_PROJECT = 3;
export const MAX_PAGES_PER_NOTEBOOK = 10;
export const MAX_NOTE_TITLE_LENGTH = 80;
export const MAX_NOTE_CONTENT_LENGTH = 20000;

const makeId = () => crypto.randomUUID();

export function createNotebookPage(title = "Page 1") {
  const now = Date.now();
  return {
    id: makeId(),
    title: String(title || "Untitled page").trim().slice(0, MAX_NOTE_TITLE_LENGTH) || "Untitled page",
    content: "",
    createdAt: now,
    updatedAt: now
  };
}

export function createProjectNotebook(title = "New notebook") {
  const now = Date.now();
  return {
    id: makeId(),
    title: String(title || "New notebook").trim().slice(0, MAX_NOTE_TITLE_LENGTH) || "New notebook",
    createdAt: now,
    updatedAt: now,
    pages: [createNotebookPage("Page 1")]
  };
}

/** Validate stored records and enforce the notebook/page limits on every load. */
export function normalizeProjectNotebook(saved, fallbackId = "") {
  const sourcePages = Array.isArray(saved?.pages) ? saved.pages : [];
  const pages = sourcePages.slice(0, MAX_PAGES_PER_NOTEBOOK).map((page, index) => ({
    id: typeof page?.id === "string" && page.id ? page.id : makeId(),
    title: String(page?.title || `Page ${index + 1}`)
      .trim()
      .slice(0, MAX_NOTE_TITLE_LENGTH) || `Page ${index + 1}`,
    content: String(page?.content || "").slice(0, MAX_NOTE_CONTENT_LENGTH),
    createdAt: Number(page?.createdAt) || Date.now(),
    updatedAt: Number(page?.updatedAt) || Date.now()
  }));

  if (!pages.length) pages.push(createNotebookPage());

  return {
    id: String(saved?.id || fallbackId || makeId()),
    title: String(saved?.title || "New notebook")
      .trim()
      .slice(0, MAX_NOTE_TITLE_LENGTH) || "New notebook",
    createdAt: Number(saved?.createdAt) || Date.now(),
    updatedAt: Number(saved?.updatedAt) || Date.now(),
    pages
  };
}

function readLocalNotebookMap() {
  try {
    const saved = JSON.parse(localStorage.getItem(PROJECT_NOTES_STORAGE_KEY) || "{}");
    return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  } catch {
    return {};
  }
}

export function loadLocalProjectNotebook(notebookId, expectedOwnerUid = undefined) {
  const saved = readLocalNotebookMap()[notebookId];
  if (!saved) return null;

  // A browser cache created by one signed-in account must never be imported
  // into a different account merely because a document is missing remotely.
  if (expectedOwnerUid && saved.localOwnerUid && saved.localOwnerUid !== expectedOwnerUid) {
    return null;
  }
  return normalizeProjectNotebook(saved, notebookId);
}

export function saveLocalProjectNotebook(notebook, ownerUid = null) {
  const safeNotebook = normalizeProjectNotebook(notebook, notebook?.id);
  const allNotebooks = readLocalNotebookMap();
  allNotebooks[safeNotebook.id] = { ...safeNotebook, localOwnerUid: ownerUid || null };
  localStorage.setItem(PROJECT_NOTES_STORAGE_KEY, JSON.stringify(allNotebooks));
  return safeNotebook;
}

export function removeLocalProjectNotebook(notebookId) {
  const allNotebooks = readLocalNotebookMap();
  delete allNotebooks[notebookId];
  localStorage.setItem(PROJECT_NOTES_STORAGE_KEY, JSON.stringify(allNotebooks));
}
