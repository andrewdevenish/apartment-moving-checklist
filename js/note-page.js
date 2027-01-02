import {
  PREVIEW_MODE,
  auth,
  db,
  doc,
  getDoc,
  setDoc,
  runTransaction,
  onSnapshot,
  onAuthStateChanged,
  signOut,
  serverTimestamp
} from "./firebase.js";

import { sharedProjectResourceRef } from "./workspaces.js";
import { isSafeDocumentId } from "./security.mjs";

import {
  normalizeProjectNotebook,
  mergeProjectNotebook,
  loadLocalProjectNotebook,
  saveLocalProjectNotebook,
  removeLocalProjectNotebook
} from "./notes.js";

const $ = id => document.getElementById(id);
$("notePageTitle").disabled = true;
$("notePageContent").disabled = true;
const params = new URLSearchParams(location.search);
const projectId = params.get("project") || "";
const notebookId = params.get("notebook") || "";
let activePageId = params.get("page") || "";
const sharedPage = params.get("shared") === "1";

let signedInUser = null;
let notebook = null;
let saveTimer = null;
let unsubscribe = null;
let pendingSaves = 0;
let saveQueue = Promise.resolve();
let loaded = false;
let sharedProjectId = null;
let sharedNotebookDeleted = false;
let baseNotebook = null;

function setStatus(message, isError = false) {
  $("noteSaveState").textContent = message;
  $("noteSaveState").classList.toggle("error", isError);
}

function notebookRef(uid) {
  return doc(db, "users", uid, "workspaces", `notes-${notebookId}`);
}

function activePage() {
  return notebook?.pages.find(page => page.id === activePageId) || notebook?.pages[0] || null;
}

function renderNotebookTabs() {
  const tabs = $("notePageTabs");
  if (!tabs || !notebook) return;
  tabs.replaceChildren();
  notebook.pages.forEach((page, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "note-page-tab" + (page.id === activePage()?.id ? " active" : "");
    button.textContent = page.title || `Page ${index + 1}`;
    button.setAttribute("role", "tab");
    button.setAttribute("aria-selected", String(page.id === activePage()?.id));
    button.setAttribute("aria-controls", "notePageContent");
    button.addEventListener("click", async () => {
      if (page.id === activePageId) return;
      try {
        await flushPageSave();
        activePageId = page.id;
        renderNotebook();
      } catch (error) {
        setStatus("Could not switch pages: " + error.message, true);
      }
    });
    tabs.append(button);
  });
}

function renderNotebook() {
  if (!notebook) return;
  const page = activePage();
  if (!page) return;

  renderNotebookTabs();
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
  const nextUser = PREVIEW_MODE ? null : user;
  if (signedInUser?.uid !== nextUser?.uid) {
    loaded = false;
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = null;
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    notebook = null;
    baseNotebook = null;
    sharedProjectId = null;
    sharedNotebookDeleted = false;
    $("notePageTitle").value = "";
    $("notePageContent").value = "";
    $("notePageTitle").disabled = true;
    $("notePageContent").disabled = true;
    setStatus("Checking notebook access…");
  }
  signedInUser = nextUser;
  if (!projectId || !notebookId) {
    setStatus("This notebook link is incomplete.", true);
    return;
  }
  if (
    !isSafeDocumentId(projectId) ||
    !isSafeDocumentId(notebookId) ||
    (activePageId && !isSafeDocumentId(activePageId))
  ) {
    setStatus("This notebook link contains an invalid identifier.", true);
    return;
  }

  try {
    if (signedInUser) {
      if (sharedPage) sharedProjectId = projectId;
      const reference = sharedProjectId
        ? sharedProjectResourceRef(db, sharedProjectId, notebookId)
        : notebookRef(signedInUser.uid);
      const snapshot = await getDoc(reference);
      if (sharedProjectId) {
        if (!snapshot.exists() || snapshot.data()?.deleted === true || snapshot.data()?.resourceType !== "notes") {
          throw new Error("This notebook is no longer available in the shared project.");
        }
        notebook = normalizeProjectNotebook(snapshot.data().payload || {}, notebookId);
        baseNotebook = normalizeProjectNotebook(notebook, notebookId);
      } else if (snapshot.exists()) {
        notebook = normalizeProjectNotebook(snapshot.data(), notebookId);
      } else {
        notebook = normalizeProjectNotebook({ id: notebookId, title: "New notebook" }, notebookId);
        await saveNotebook();
      }

      if (unsubscribe) unsubscribe();
      unsubscribe = onSnapshot(reference, snapshotUpdate => {
        if (!snapshotUpdate.exists()) {
          if (sharedProjectId) {
            sharedNotebookDeleted = true;
            if (saveTimer) clearTimeout(saveTimer);
            saveTimer = null;
            removeLocalProjectNotebook(notebookId);
            loaded = false;
            $("notePageTitle").disabled = true;
            $("notePageContent").disabled = true;
            setStatus("This notebook or shared project is no longer available.", true);
          }
          return;
        }
        if (sharedProjectId && snapshotUpdate.data()?.deleted === true) {
          sharedNotebookDeleted = true;
          if (saveTimer) clearTimeout(saveTimer);
          saveTimer = null;
          removeLocalProjectNotebook(notebookId);
          loaded = false;
          $("notePageTitle").disabled = true;
          $("notePageContent").disabled = true;
          setStatus("This notebook was deleted from the shared project.", true);
          return;
        }
        if (pendingSaves > 0 || saveTimer) return;
        const incomingData = sharedProjectId ? snapshotUpdate.data()?.payload : snapshotUpdate.data();
        if (!incomingData) return;
        const incoming = normalizeProjectNotebook(incomingData, notebookId);
        const titleFocused = document.activeElement === $("notePageTitle");
        const contentFocused = document.activeElement === $("notePageContent");
        if (titleFocused || contentFocused) return;
        notebook = incoming;
        if (sharedProjectId) baseNotebook = normalizeProjectNotebook(incoming, notebookId);
        renderNotebook();
      }, error => {
        if (sharedProjectId && error?.code === "permission-denied") {
          loaded = false;
          notebook = null;
          baseNotebook = null;
          $("notePageTitle").value = "";
          $("notePageContent").value = "";
          $("notePageTitle").disabled = true;
          $("notePageContent").disabled = true;
          setStatus("Shared project access could not be verified. The editor is locked; reload to retry.", true);
          return;
        }
        setStatus("Cloud sync unavailable: " + error.message, true);
      });
    } else {
      if (sharedPage) throw new Error("Sign in with an account that belongs to this shared project.");
      notebook = loadLocalProjectNotebook(notebookId);
      if (!notebook) {
        setStatus("This notebook is not saved in this browser. Sign in on the main site to sync cloud notebooks.", true);
        return;
      }
    }

    renderNotebook();
    loaded = true;
  } catch (error) {
    if (!notebook) {
      $("notePageTitle").disabled = true;
      $("notePageContent").disabled = true;
    }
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
  const write = saveQueue.catch(() => {}).then(async () => {
    if (auth.currentUser?.uid !== ownerUid || signedInUser?.uid !== ownerUid) {
      throw new Error("The signed-in account changed before this notebook save could finish.");
    }
    if (!sharedProjectId) {
      await setDoc(reference, { ...snapshot, updatedAt: serverTimestamp() });
      return snapshot;
    }
    if (!baseNotebook) {
      throw new Error("The original shared notebook version is unavailable. Copy your unsaved text before reloading.");
    }
    return runTransaction(db, async transaction => {
      const latest = await transaction.get(reference);
      if (!latest.exists() || latest.data()?.deleted === true || latest.data()?.resourceType !== "notes") {
        throw new Error("This shared notebook is no longer available. Your local edits were not uploaded.");
      }
      const latestData = latest.data();
      const merged = mergeProjectNotebook(baseNotebook, snapshot, latestData.payload || {});
      transaction.set(reference, {
        resourceType: "notes",
        title: merged.title,
        order: Number.isInteger(latestData.order) ? latestData.order : 0,
        payload: merged,
        updatedAt: serverTimestamp(),
        schemaVersion: 1
      });
      return merged;
    });
  });
  saveQueue = write;
  try {
    const saved = await write;
    saveLocalProjectNotebook(saved, ownerUid);
    if (auth.currentUser?.uid !== ownerUid || signedInUser?.uid !== ownerUid) return;
    notebook = saved;
    if (sharedProjectId) baseNotebook = normalizeProjectNotebook(saved, notebookId);
    setStatus(sharedProjectId ? "Saved to shared project" : "Saved to your account");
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
  renderNotebookTabs();
  saveLocalProjectNotebook(notebook, signedInUser?.uid || null);
  setStatus("Saving…");

  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveNotebook().catch(error => setStatus("Could not save: " + error.message, true));
  }, 550);
}

$("notePageTitle").addEventListener("input", queueSave);
$("notePageContent").addEventListener("input", queueSave);

async function flushPageSave() {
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
  await saveNotebook();
}

$("notePageTitle").addEventListener("blur", () => {
  void flushPageSave().catch(error => setStatus("Could not save: " + error.message, true));
});
$("notePageContent").addEventListener("blur", () => {
  void flushPageSave().catch(error => setStatus("Could not save: " + error.message, true));
});
window.addEventListener("pagehide", () => {
  void flushPageSave().catch(error => setStatus("Could not save before closing: " + error.message, true));
  if (unsubscribe) unsubscribe();
});

const OWNER_UID = "hpAeTN9r4jfTBkTMa13CGOzKlze2";
onAuthStateChanged(auth, async user => {
  if (!user || user.uid !== OWNER_UID) {
    if (user) { try { await signOut(auth); } catch { /* Redirect to sign-in. */ } }
    location.replace("./index.html"); return;
  }
  document.body.style.visibility = "visible";
  void loadNotebook(user);
});
