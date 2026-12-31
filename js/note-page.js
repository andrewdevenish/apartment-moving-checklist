import {
  PREVIEW_MODE,
  auth,
  db,
  doc,
  getDoc,
  setDoc,
  onSnapshot,
  onAuthStateChanged,
  serverTimestamp
} from "./firebase.js";

import {
  normalizeProjectNotebook,
  loadLocalProjectNotebook,
  saveLocalProjectNotebook
} from "./notes.js";

const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const projectId = params.get("project") || "";
const notebookId = params.get("notebook") || "";
const pageId = params.get("page") || "";

let signedInUser = null;
let notebook = null;
let saveTimer = null;
let unsubscribe = null;
let pendingSaves = 0;
let saveQueue = Promise.resolve();
let loaded = false;

function setStatus(message, isError = false) {
  $("noteSaveState").textContent = message;
  $("noteSaveState").classList.toggle("error", isError);
}

function notebookRef(uid) {
  return doc(db, "users", uid, "workspaces", `notes-${notebookId}`);
}

function activePage() {
  return notebook?.pages.find(page => page.id === pageId) || notebook?.pages[0] || null;
}

function renderNotebook() {
  if (!notebook) return;
  const page = activePage();
  if (!page) return;

  $("noteNotebookName").textContent = notebook.title;
  $("notePageTitle").value = page.title;
  $("notePageContent").value = page.content;
  $("notePageTitle").disabled = false;
  $("notePageContent").disabled = false;
  $("notePageTitle").setAttribute("aria-label", "Page title");
  $("notePageContent").setAttribute("aria-label", `Notes in ${page.title}`);
  document.title = `${page.title} — ${notebook.title}`;
  setStatus("Saved");
}

async function loadNotebook(user) {
  signedInUser = PREVIEW_MODE ? null : user;
  if (!projectId || !notebookId) {
    setStatus("This notebook link is incomplete.", true);
    return;
  }

  try {
    if (signedInUser) {
      const snapshot = await getDoc(notebookRef(signedInUser.uid));
      if (snapshot.exists()) {
        notebook = normalizeProjectNotebook(snapshot.data(), notebookId);
      } else {
        notebook = normalizeProjectNotebook({ id: notebookId, title: "New notebook" }, notebookId);
        await saveNotebook();
      }

      if (unsubscribe) unsubscribe();
      unsubscribe = onSnapshot(notebookRef(signedInUser.uid), snapshotUpdate => {
        if (!snapshotUpdate.exists() || pendingSaves > 0) return;
        const incoming = normalizeProjectNotebook(snapshotUpdate.data(), notebookId);
        const titleFocused = document.activeElement === $("notePageTitle");
        const contentFocused = document.activeElement === $("notePageContent");
        if (titleFocused || contentFocused) return;
        notebook = incoming;
        renderNotebook();
      }, error => setStatus("Cloud sync unavailable: " + error.message, true));
    } else {
      notebook = loadLocalProjectNotebook(notebookId);
      if (!notebook) {
        setStatus("This notebook is not saved in this browser. Sign in on the main site to sync cloud notebooks.", true);
        return;
      }
    }

    renderNotebook();
    loaded = true;
  } catch (error) {
    setStatus("Could not load this notebook: " + error.message, true);
  }
}

async function saveNotebook() {
  if (!notebook) return;
  notebook.updatedAt = Date.now();
  const snapshot = normalizeProjectNotebook(JSON.parse(JSON.stringify(notebook)), notebookId);
  const ownerUid = signedInUser?.uid || null;
  saveLocalProjectNotebook(snapshot, ownerUid);

  if (!ownerUid) {
    setStatus("Saved in this browser");
    return;
  }

  // Serialize whole-notebook writes so an older blur save cannot finish after
  // a newer edit and replace it with stale content.
  pendingSaves += 1;
  const write = saveQueue.catch(() => {}).then(() => setDoc(
    notebookRef(ownerUid),
    { ...snapshot, updatedAt: serverTimestamp() }
  ));
  saveQueue = write;
  try {
    await write;
    setStatus("Saved to your account");
  } finally {
    pendingSaves = Math.max(0, pendingSaves - 1);
  }
}

function queueSave() {
  if (!notebook || !loaded) return;
  const page = activePage();
  if (!page) return;

  page.title = $("notePageTitle").value.trim().slice(0, 80) || "Untitled page";
  page.content = $("notePageContent").value.slice(0, 20000);
  page.updatedAt = Date.now();
  notebook.updatedAt = Date.now();
  saveLocalProjectNotebook(notebook, signedInUser?.uid || null);
  setStatus("Saving…");

  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveNotebook().catch(error => setStatus("Could not save: " + error.message, true));
  }, 550);
}

$("notePageTitle").addEventListener("input", queueSave);
$("notePageContent").addEventListener("input", queueSave);

function flushPageSave() {
  if (!notebook || !loaded) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  const page = activePage();
  if (page) {
    page.title = $("notePageTitle").value.trim().slice(0, 80) || "Untitled page";
    page.content = $("notePageContent").value.slice(0, 20000);
    page.updatedAt = Date.now();
  }
  saveLocalProjectNotebook(notebook, signedInUser?.uid || null);
  void saveNotebook().catch(error => setStatus("Could not save: " + error.message, true));
}

$("notePageTitle").addEventListener("blur", flushPageSave);
$("notePageContent").addEventListener("blur", flushPageSave);
window.addEventListener("pagehide", () => {
  flushPageSave();
  if (unsubscribe) unsubscribe();
});

if (PREVIEW_MODE) {
  void loadNotebook(null);
} else {
  onAuthStateChanged(auth, user => {
    void loadNotebook(user);
  });
}
