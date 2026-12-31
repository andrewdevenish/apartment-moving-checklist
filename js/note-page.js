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

import { sharedProjectRef, sharedProjectResourceRef } from "./workspaces.js";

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
let sharedProjectId = null;
let sharedNotebookDeleted = false;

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
      let reference = notebookRef(signedInUser.uid);
      let snapshot = null;
      // A pop-out page uses the same project ID, so the shared project root
      // determines whether the notebook is account-private or project-shared.
      try {
        const projectSnapshot = await getDoc(sharedProjectRef(db, projectId));
        if (projectSnapshot.exists() && projectSnapshot.data()?.deleted !== true) {
          sharedProjectId = projectId;
          reference = sharedProjectResourceRef(db, sharedProjectId, notebookId);
        }
      } catch (error) {
        if (error?.code !== "permission-denied") throw error;
      }
      snapshot = await getDoc(reference);
      if (sharedProjectId) {
        if (!snapshot.exists() || snapshot.data()?.deleted === true || snapshot.data()?.resourceType !== "notes") {
          throw new Error("This notebook is no longer available in the shared project.");
        }
        notebook = normalizeProjectNotebook(snapshot.data().payload || {}, notebookId);
      } else if (snapshot.exists()) {
        notebook = normalizeProjectNotebook(snapshot.data(), notebookId);
      } else {
        notebook = normalizeProjectNotebook({ id: notebookId, title: "New notebook" }, notebookId);
        await saveNotebook();
      }

      if (unsubscribe) unsubscribe();
      unsubscribe = onSnapshot(reference, snapshotUpdate => {
        if (!snapshotUpdate.exists()) return;
        if (sharedProjectId && snapshotUpdate.data()?.deleted === true) {
          sharedNotebookDeleted = true;
          loaded = false;
          $("notePageTitle").disabled = true;
          $("notePageContent").disabled = true;
          setStatus("This notebook was deleted from the shared project.", true);
          return;
        }
        if (pendingSaves > 0) return;
        const incomingData = sharedProjectId ? snapshotUpdate.data()?.payload : snapshotUpdate.data();
        if (!incomingData) return;
        const incoming = normalizeProjectNotebook(incomingData, notebookId);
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
  if (sharedNotebookDeleted) throw new Error("This notebook was deleted from the shared project.");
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
  const reference = sharedProjectId
    ? sharedProjectResourceRef(db, sharedProjectId, notebookId)
    : notebookRef(ownerUid);
  const payload = sharedProjectId
    ? { resourceType: "notes", title: snapshot.title, payload: snapshot, updatedAt: serverTimestamp(), schemaVersion: 1 }
    : { ...snapshot, updatedAt: serverTimestamp() };
  const write = saveQueue.catch(() => {}).then(() => setDoc(reference, payload));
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
