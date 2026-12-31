/*
 * Project notebooks.
 *
 * Private projects reference notebook documents stored under the account.
 * Shared projects store complete notebook records beneath their shared project
 * so every member can collaborate using the project membership boundary.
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


/**
 * Merge a local notebook edit into the latest shared copy.
 *
 * Changes to different pages (or different fields within one page) are
 * combined. A conflicting edit to the same field is rejected instead of
 * silently replacing another member's work. The caller performs this inside
 * a Firestore transaction so it always merges against the latest server data.
 */
export function mergeProjectNotebook(baseSaved, localSaved, remoteSaved) {
  const base = normalizeProjectNotebook(baseSaved, localSaved?.id);
  const local = normalizeProjectNotebook(localSaved, base.id);
  const remote = normalizeProjectNotebook(remoteSaved, base.id);

  const mergeField = (label, baseValue, localValue, remoteValue) => {
    const localChanged = localValue !== baseValue;
    const remoteChanged = remoteValue !== baseValue;
    if (localChanged && remoteChanged && localValue !== remoteValue) {
      throw new Error(`The notebook ${label} was changed by someone else. Copy your unsaved text before reloading.`);
    }
    return localChanged ? localValue : remoteValue;
  };

  const title = mergeField("title", base.title, local.title, remote.title);
  const basePages = new Map(base.pages.map(page => [page.id, page]));
  const localPages = new Map(local.pages.map(page => [page.id, page]));
  const remotePages = new Map(remote.pages.map(page => [page.id, page]));
  const mergedPages = remote.pages.map(page => ({ ...page }));

  for (const [pageId, basePage] of basePages) {
    const localPage = localPages.get(pageId);
    const remotePage = remotePages.get(pageId);
    const localDeleted = !localPage;
    const remoteDeleted = !remotePage;

    if (localDeleted) {
      if (remoteDeleted) continue;
      const remoteUnchanged = remotePage.title === basePage.title && remotePage.content === basePage.content;
      if (!remoteUnchanged) {
        throw new Error(`The page "${basePage.title}" was edited by someone else while you deleted it. Copy any unsaved text before reloading.`);
      }
      const index = mergedPages.findIndex(page => page.id === pageId);
      if (index >= 0) mergedPages.splice(index, 1);
      continue;
    }

    if (remoteDeleted) {
      const localUnchanged = localPage.title === basePage.title && localPage.content === basePage.content;
      if (localUnchanged) continue;
      throw new Error(`The page "${basePage.title}" was deleted by someone else while you edited it. Copy your unsaved text before reloading.`);
    }

    const mergedPage = { ...remotePage };
    mergedPage.title = mergeField(`page "${basePage.title}" title`, basePage.title, localPage.title, remotePage.title);
    mergedPage.content = mergeField(`page "${basePage.title}" content`, basePage.content, localPage.content, remotePage.content);
    mergedPage.updatedAt = Math.max(localPage.updatedAt || 0, remotePage.updatedAt || 0, Date.now());
    const index = mergedPages.findIndex(page => page.id === pageId);
    if (index >= 0) mergedPages[index] = mergedPage;
  }

  // Preserve pages added independently by either member.
  for (const page of local.pages) {
    if (basePages.has(page.id)) continue;
    const existing = remotePages.get(page.id);
    if (!existing) mergedPages.push({ ...page });
    else if (existing.title !== page.title || existing.content !== page.content) {
      throw new Error("A newly created notebook page has a conflicting ID. Reload before continuing.");
    }
  }

  if (!mergedPages.length) {
    throw new Error("A notebook must contain at least one page.");
  }
  if (mergedPages.length > MAX_PAGES_PER_NOTEBOOK) {
    throw new Error(`This edit would exceed the ${MAX_PAGES_PER_NOTEBOOK}-page notebook limit. Reload before adding another page.`);
  }

  return normalizeProjectNotebook({
    ...remote,
    title,
    updatedAt: Date.now(),
    pages: mergedPages
  }, base.id);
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
