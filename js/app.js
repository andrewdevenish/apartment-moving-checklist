/*
 * Ordyn — application entry point.
 *
 * This module coordinates the page. Feature-specific rules are imported from
 * focused modules:
 *   - checklist.js: saved item format, starter data, status options
 *   - grouping.js: group labels, sorting, and saved group preferences
 *   - costs.js: currency totals and cost-field behaviour
 *   - drag.js: same-category mouse/touch/keyboard reordering
 *   - firebase.js: Firebase SDK setup and project connection
 */

import {
  auth,
  db,
  doc,
  collection,
  getDocs,
  getDoc,
  setDoc,
  deleteDoc,
  onSnapshot,
  runTransaction,
  writeBatch,
  serverTimestamp,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  GoogleAuthProvider,
  signInWithPopup,
  linkWithPopup,
  signOut
} from "./firebase.js";

import {
  STORAGE_KEY,
  STATUSES,
  normalizeItem,
  loadChecklist
} from "./checklist.js";

import {
  DEFAULT_CHECKLIST_NAME,
  DEFAULT_CHECKLIST_TYPE,
  ACTIVE_PERSONAL_CHECKLIST_KEY,
  createChecklistRecord,
  loadLocalChecklistStore,
  saveLocalChecklistStore,
  nextChecklistName
} from "./checklists.js";

import {
  PROJECTS_STORAGE_KEY,
  PROJECT_SIDEBAR_COLLAPSED_KEY,
  PROJECT_SCHEMA_VERSION,
  DEFAULT_PROJECT_NAME,
  PROJECT_RESOURCE_TYPES,
  createProjectRecord,
  createProjectResource,
  normalizeProjectStore,
  cloneProjectStore,
  findProjectForResource,
  addProjectResource,
  removeProjectResource
} from "./projects.js";

import {
  MAX_NOTEBOOKS_PER_PROJECT,
  MAX_PAGES_PER_NOTEBOOK,
  createProjectNotebook,
  normalizeProjectNotebook,
  loadLocalProjectNotebook,
  saveLocalProjectNotebook,
  removeLocalProjectNotebook,
  mergeProjectNotebook
} from "./notes.js";

import {
  isResolvedStatus,
  getGroupLabel,
  compareGroupLabels,
  loadGroupPreferences,
  saveGroupPreferences as persistGroupPreferences
} from "./grouping.js";

import {
  updateCostSummary,
  attachCostInputs
} from "./costs.js";

import { createDragController } from "./drag.js";

import {
  escapeHtml,
  MAX_CHECKLIST_BACKUP_BYTES,
  MAX_CHECKLIST_CATEGORY_LENGTH,
  validateChecklistBackup
} from "./security.mjs";

import { WORKSPACE_STORAGE_KEY, memberRef, checklistRef, sharedProjectRef, sharedProjectResourcesRef, sharedProjectResourceRef, createSharedProject, loadSharedProject, createHousehold, createInvite, acceptInvite, mergeItems } from "./workspaces.js";

// -----------------------------------------------------------------------------
// Shared application state and small DOM helpers
// -----------------------------------------------------------------------------

const $ = id => document.getElementById(id);



let data = loadChecklist();

// Keep the old single-list browser data as the fallback when upgrading an
// existing browser to the new multi-checklist collection format.
const localChecklistStore = loadLocalChecklistStore(data);
let activeLocalChecklistId = localChecklistStore.activeId;
const localClosedIds = new Set(localChecklistStore.closedIds);
const initialLocalChecklist = localChecklistStore.checklists.find(
  entry => entry.id === activeLocalChecklistId
);
if (initialLocalChecklist) data = initialLocalChecklist.items.map(normalizeItem);

let editingItemId = null;
let toastTimer = null;

const savedGroupPreferences = loadGroupPreferences(STORAGE_KEY);
let groupByMode = savedGroupPreferences.mode;
const collapsedGroups = savedGroupPreferences.collapsedGroups;
let visibleGroupKeys = [];

// -----------------------------------------------------------------------------
// Firebase cloud synchronization
// -----------------------------------------------------------------------------

let cloudUser = null;
let cloudUnsubscribe = null;
let cloudReady = false;
let cloudWriteTimer = null;
let applyingCloud = false;
let pendingCloudItems = null;
let cloudWriteInFlight = false;
let cloudSaveError = null;
let cloudSignOutInProgress = false;
let activeWorkspaceId = localStorage.getItem(WORKSPACE_STORAGE_KEY) || null;
let activeSharedProjectId = localStorage.getItem("apartmentMovingActiveSharedProjectId") || null;
let activeSharedProjectChecklistId = localStorage.getItem("apartmentMovingActiveSharedProjectChecklistId") || null;
let activePersonalChecklistId =
  localStorage.getItem(ACTIVE_PERSONAL_CHECKLIST_KEY) || "current";
let workspaceEntries = [];
let personalChecklistEntries = [];
let closedTabIds = new Set();
let baseCloudItems = null;
const sharedChecklistRemovalsInProgress = new Set();
const sharedProjectSubscriptions = new Map();
const sharedProjectRemovalsInProgress = new Set();

function readLocalProjectIndex() {
  try {
    return JSON.parse(localStorage.getItem(PROJECTS_STORAGE_KEY) || "null");
  } catch (error) {
    return null;
  }
}

const localProjectChecklistEntries = localChecklistStore.checklists.map(entry => ({
  id: entry.id,
  name: entry.name,
  type: entry.type,
  kind: "personal"
}));

let localProjectStore = normalizeProjectStore(
  readLocalProjectIndex(),
  localProjectChecklistEntries,
  {
    type: PROJECT_RESOURCE_TYPES.CHECKLIST,
    sourceKind: "personal",
    sourceId: activeLocalChecklistId
  }
);
let projectStore = cloneProjectStore(localProjectStore);
let activeProjectId = projectStore.activeProjectId;
let projectSidebarCollapsed = localStorage.getItem(PROJECT_SIDEBAR_COLLAPSED_KEY) === "true";

// Notebook text is stored separately from project metadata and checklist data.
let selectedNote = null;
let expandedNotebookEditorId = null;
let expandedNotebookEditorLeft = null;
let notebookCache = new Map();
let notebookCacheOwner = null;
const notebookLoadPromises = new Map();
const notebookBaseSnapshots = new Map();
const notebookSubscriptions = new Map();
const notebookSaveTimers = new Map();
const notebookWritePromises = new Map();

/** Per-user index containing shared checklist names and IDs only. */
function workspaceIndexRef(uid) {
  return doc(db, "users", uid, "workspaces", "index");
}

/** New personal-tab metadata is isolated from the legacy shared-workspace index. */
function personalChecklistIndexRef(uid) {
  return doc(db, "users", uid, "workspaces", "personal-checklists");
}

/** Closed-tab state is stored separately so older clients cannot overwrite it. */
function closedTabsRef(uid) {
  return doc(db, "users", uid, "workspaces", "closed-tabs");
}

/** Project names and tool references are account-private workspace metadata. */
function projectsIndexRef(uid) {
  return doc(db, "users", uid, "workspaces", "projects");
}

/** Save project organization without copying or rewriting any tool content. */
async function saveProjectIndex() {
  if (!projectStore) return;

  projectStore.schemaVersion = PROJECT_SCHEMA_VERSION;
  projectStore.activeProjectId = activeProjectId || projectStore.projects[0]?.id || null;

  if (cloudUser) {
    // Shared project contents and metadata live in their own member-protected
    // project documents. This account-private index stores only private projects.
    const privateStore = cloneProjectStore({
      ...projectStore,
      projects: projectStore.projects.filter(project => !project.sharedProjectId)
    });
    await setDoc(projectsIndexRef(cloudUser.uid), {
      ...privateStore,
      updatedAt: serverTimestamp()
    });
    return;
  }

  localProjectStore = cloneProjectStore(projectStore);
  localStorage.setItem(PROJECTS_STORAGE_KEY, JSON.stringify(localProjectStore));
}

/** Private workspace document for one notebook; the generic workspace rule already protects it. */
function projectNotebookRef(uid, notebookId) {
  return doc(db, "users", uid, "workspaces", `notes-${notebookId}`);
}

function clearNotebookSubscriptions() {
  for (const unsubscribe of notebookSubscriptions.values()) unsubscribe();
  notebookSubscriptions.clear();
}

function unsubscribeSharedProject(projectId) {
  for (const suffix of ["metadata", "resources"]) {
    const key = `${projectId}:${suffix}`;
    const unsubscribe = sharedProjectSubscriptions.get(key);
    if (unsubscribe) unsubscribe();
    sharedProjectSubscriptions.delete(key);
  }
}

function projectResourceFromSnapshot(snapshot) {
  const resource = snapshot.data() || {};
  if (resource.deleted === true) return null;
  return {
    id: `${resource.resourceType || "unknown"}:project:${snapshot.id}`,
    type: resource.resourceType || "unknown",
    sourceId: snapshot.id, sourceKind: "project",
    title: String(resource.title || resource.payload?.name || snapshot.id).slice(0, 120),
    order: Number.isInteger(resource.order) ? resource.order : 0,
    createdAt: Date.now()
  };
}

/** Follow shared project metadata and its typed resource collection in real time. */
function subscribeToSharedProject(projectId, ownerUid) {
  if (sharedProjectSubscriptions.has(`${projectId}:metadata`)) return;
  const metadataUnsubscribe = onSnapshot(sharedProjectRef(db, projectId), snapshot => {
    if (cloudUser?.uid !== ownerUid) return;
    const project = projectStore.projects.find(entry => entry.sharedProjectId === projectId);
    if (!project) return;
    if (!snapshot.exists() || snapshot.data()?.deleted === true) {
      // The owner performs the final resource cleanup after tombstoning. Other
      // members can remove their membership immediately because access is revoked.
      if (snapshot.exists() && snapshot.data()?.ownerUid === ownerUid) return;
      void removeSharedProjectFromAccount(projectId);
      return;
    }
    project.name = String(snapshot.data().name || project.name).slice(0, 60);
    project.ownerUid = snapshot.data().ownerUid || project.ownerUid;
    renderWorkspaceTabs();
  }, () => notify("Shared project details could not be synchronized."));
  const resourcesUnsubscribe = onSnapshot(sharedProjectResourcesRef(db, projectId), snapshot => {
    if (cloudUser?.uid !== ownerUid) return;
    const project = projectStore.projects.find(entry => entry.sharedProjectId === projectId);
    if (!project) return;
    project.resources = snapshot.docs.map(projectResourceFromSnapshot).filter(Boolean)
      .sort((first, second) => Number(first.order ?? 0) - Number(second.order ?? 0));
    renderWorkspaceTabs();
  }, () => notify("Shared project resources could not be synchronized."));
  sharedProjectSubscriptions.set(`${projectId}:metadata`, metadataUnsubscribe);
  sharedProjectSubscriptions.set(`${projectId}:resources`, resourcesUnsubscribe);
}


/** Load a notebook only when the user opens it, then listen for edits from other tabs/devices. */
/** Load a notebook from its containing project, whether private or shared. */
async function loadProjectNotebook(notebookId, fallbackTitle = "New notebook") {
  const owner = cloudUser?.uid || "local";
  if (notebookCacheOwner !== owner) {
    clearNotebookSubscriptions();
    notebookCache.clear();
    notebookLoadPromises.clear();
    notebookBaseSnapshots.clear();
    notebookCacheOwner = owner;
  }
  if (notebookCache.has(notebookId)) return notebookCache.get(notebookId);
  if (notebookLoadPromises.has(notebookId)) return notebookLoadPromises.get(notebookId);

  const containingProject = projectStore?.projects?.find(project =>
    project.sharedProjectId && (project.resources || []).some(resource =>
      resource.type === PROJECT_RESOURCE_TYPES.NOTES && resource.sourceId === notebookId
    )
  ) || (selectedNote?.notebookId === notebookId
    ? projectStore?.projects?.find(project => project.id === selectedNote.projectId && project.sharedProjectId)
    : null);
  const sharedProjectId = containingProject?.sharedProjectId || null;

  const loading = (async () => {
    let saved = null;
    let remoteMissing = false;
    if (cloudUser && sharedProjectId) {
      const snapshot = await getDoc(sharedProjectResourceRef(db, sharedProjectId, notebookId));
      if (snapshot.exists() && snapshot.data()?.deleted !== true && snapshot.data()?.resourceType === "notes") {
        saved = snapshot.data()?.payload || null;
        notebookBaseSnapshots.set(notebookId, normalizeProjectNotebook(saved, notebookId));
      } else {
        remoteMissing = true;
      }
    } else if (cloudUser) {
      const snapshot = await getDoc(projectNotebookRef(cloudUser.uid, notebookId));
      if (snapshot.exists()) saved = snapshot.data();
      else remoteMissing = true;
    }
    // Never turn a missing or deleted shared notebook into a blank local notebook.
    if (cloudUser && sharedProjectId && remoteMissing) {
      throw new Error("This shared notebook is no longer available in the project.");
    }
    if (!saved && !sharedProjectId) saved = loadLocalProjectNotebook(notebookId, cloudUser?.uid);
    const notebook = normalizeProjectNotebook(saved || { id: notebookId, title: fallbackTitle }, notebookId);
    notebookCache.set(notebookId, notebook);
    saveLocalProjectNotebook(notebook, cloudUser?.uid || null);

    if (cloudUser && sharedProjectId) {
      if (!notebookSubscriptions.has(notebookId)) {
        const unsubscribe = onSnapshot(sharedProjectResourceRef(db, sharedProjectId, notebookId), snapshot => {
          if (cloudUser?.uid !== owner) return;
          if (!snapshot.exists() || snapshot.data()?.deleted === true) {
            clearTimeout(notebookSaveTimers.get(notebookId));
            notebookSaveTimers.delete(notebookId);
            notebookCache.delete(notebookId);
            notebookBaseSnapshots.delete(notebookId);
            const pendingWrite = notebookWritePromises.get(notebookId);
            if (pendingWrite) void pendingWrite.catch(() => {});
            removeLocalProjectNotebook(notebookId);
            if (selectedNote?.notebookId === notebookId) selectedNote = null;
            notify("This notebook was removed from the shared project.");
            renderWorkspaceTabs();
            return;
          }
          if (snapshot.data()?.resourceType !== "notes") return;
          const editor = $("projectList")?.querySelector(".project-notes-editor");
          if ((editor && editor.contains(document.activeElement)) || notebookSaveTimers.has(notebookId) || notebookWritePromises.has(notebookId)) return;
          const incoming = normalizeProjectNotebook(snapshot.data()?.payload || {}, notebookId);
          notebookBaseSnapshots.set(notebookId, normalizeProjectNotebook(incoming, notebookId));
          notebookCache.set(notebookId, incoming);
          if (selectedNote?.notebookId === notebookId) renderWorkspaceTabs();
        }, error => notify("Notebook sync failed: " + error.message));
        notebookSubscriptions.set(notebookId, unsubscribe);
      }
    } else if (cloudUser) {
      if (remoteMissing) await saveProjectNotebook(notebookId);
      if (!notebookSubscriptions.has(notebookId)) {
        const unsubscribe = onSnapshot(projectNotebookRef(owner, notebookId), snapshot => {
          if (!snapshot.exists() || cloudUser?.uid !== owner) return;
          const editor = $("projectList")?.querySelector(".project-notes-editor");
          if (editor && editor.contains(document.activeElement)) return;
          notebookCache.set(notebookId, normalizeProjectNotebook(snapshot.data(), notebookId));
          if (selectedNote?.notebookId === notebookId) renderWorkspaceTabs();
        }, error => notify("Notebook sync failed: " + error.message));
        notebookSubscriptions.set(notebookId, unsubscribe);
      }
    }
    return notebook;
  })();
  notebookLoadPromises.set(notebookId, loading);
  try { return await loading; }
  finally { notebookLoadPromises.delete(notebookId); }
}

/** Save notebook pages into the shared project resource path or private account path. */
async function saveProjectNotebook(notebookId) {
  const notebook = notebookCache.get(notebookId);
  if (!notebook) return;
  notebook.updatedAt = Date.now();
  const snapshot = normalizeProjectNotebook(JSON.parse(JSON.stringify(notebook)), notebookId);
  const ownerUid = cloudUser?.uid || null;
  saveLocalProjectNotebook(snapshot, ownerUid);
  if (!ownerUid) return;

  const containingProject = projectStore?.projects?.find(project =>
    project.sharedProjectId && (project.resources || []).some(resource =>
      resource.type === PROJECT_RESOURCE_TYPES.NOTES && resource.sourceId === notebookId
    )
  );
  const sharedProjectId = containingProject?.sharedProjectId || null;
  const reference = sharedProjectId
    ? sharedProjectResourceRef(db, sharedProjectId, notebookId)
    : projectNotebookRef(ownerUid, notebookId);
  const sharedResource = (containingProject?.resources || []).find(resource =>
    resource.type === PROJECT_RESOURCE_TYPES.NOTES && resource.sourceId === notebookId
  );
  const previousWrite = notebookWritePromises.get(notebookId) || Promise.resolve();
  const write = previousWrite.catch(() => {}).then(async () => {
    if (cloudUser?.uid !== ownerUid) {
      throw new Error("The signed-in account changed before this notebook save could finish.");
    }
    if (!sharedProjectId) {
      await setDoc(reference, { ...snapshot, updatedAt: serverTimestamp() });
      return snapshot;
    }

    const hasBase = notebookBaseSnapshots.has(notebookId);
    const base = notebookBaseSnapshots.get(notebookId);
    return runTransaction(db, async transaction => {
      const latest = await transaction.get(reference);
      let merged;
      let order = Number.isInteger(sharedResource?.order) ? sharedResource.order : Math.max(0, containingProject.resources.findIndex(resource => resource.sourceId === notebookId));
      if (!latest.exists()) {
        if (!hasBase || base !== null) {
          throw new Error("This shared notebook is missing or was deleted. Your local edits were not uploaded.");
        }
        merged = snapshot;
      } else {
        const latestData = latest.data();
        if (latestData.deleted === true || latestData.resourceType !== "notes") {
          throw new Error("This shared notebook is no longer available. Your local edits were not uploaded.");
        }
        if (!hasBase || !base) {
          throw new Error("The latest shared notebook could not be reconciled with this edit. Reload before continuing.");
        }
        order = Number.isInteger(latestData.order) ? latestData.order : order;
        merged = mergeProjectNotebook(base, snapshot, latestData.payload || {});
      }
      transaction.set(reference, {
        resourceType: "notes", title: merged.title, order, payload: merged,
        updatedAt: serverTimestamp(), schemaVersion: 1
      });
      return merged;
    });
  });
  notebookWritePromises.set(notebookId, write);
  try {
    const saved = await write;
    saveLocalProjectNotebook(saved, ownerUid);
    if (cloudUser?.uid !== ownerUid) return;
    if (sharedProjectId) {
      notebookBaseSnapshots.set(notebookId, normalizeProjectNotebook(saved, notebookId));
      notebookCache.set(notebookId, saved);
    }
  } finally {
    if (notebookWritePromises.get(notebookId) === write) notebookWritePromises.delete(notebookId);
  }
}
function notebookResource(project, notebookId) {
  return (project?.resources || []).find(resource =>
    resource.type === PROJECT_RESOURCE_TYPES.NOTES && resource.sourceId === notebookId
  );
}

function makeNotePageUrl(projectId, notebookId, pageId = null, sharedProject = false) {
  const url = new URL("./note.html", location.href);
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.origin !== location.origin
  ) {
    throw new Error("Notebook pages can only be opened on this website.");
  }
  url.searchParams.set("project", projectId);
  url.searchParams.set("notebook", notebookId);
  if (pageId) url.searchParams.set("page", pageId);
  if (sharedProject) url.searchParams.set("shared", "1");
  return url.href;
}

function queueNotebookSave(notebookId, statusElement) {
  clearTimeout(notebookSaveTimers.get(notebookId));
  statusElement.textContent = "Saving…";
  const timer = setTimeout(async () => {
    notebookSaveTimers.delete(notebookId);
    try {
      await saveProjectNotebook(notebookId);
      if (statusElement.isConnected) statusElement.textContent = cloudUser ? "Saved to account" : "Saved in browser";
    } catch (error) {
      if (statusElement.isConnected) statusElement.textContent = "Save failed: " + error.message;
    }
  }, 550);
  notebookSaveTimers.set(notebookId, timer);
}

/** Save immediately when leaving the editor, including before opening the full notebook page. */
async function flushNotebookSave(notebookId, statusElement) {
  const timer = notebookSaveTimers.get(notebookId);
  if (timer) clearTimeout(timer);
  notebookSaveTimers.delete(notebookId);
  try {
    await saveProjectNotebook(notebookId);
    if (statusElement.isConnected) statusElement.textContent = cloudUser ? "Saved to account" : "Saved in browser";
  } catch (error) {
    if (statusElement.isConnected) statusElement.textContent = "Save failed: " + error.message;
    throw error;
  }
}

/** Make the project containing a selected checklist the active project. */
function selectProjectForChecklist(kind, id) {
  const resource = createProjectResource({
    type: PROJECT_RESOURCE_TYPES.CHECKLIST,
    sourceId: id,
    sourceKind: kind
  });
  const project = findProjectForResource(projectStore, resource);
  if (project) {
    activeProjectId = project.id;
    projectStore.activeProjectId = project.id;
    project.collapsed = false;
  }
}

/** Keep the collapsed sidebar preference local to this browser/device. */
function applyProjectSidebarLayout() {
  const layout = $("appLayout");
  const sidebar = $("projectSidebar");
  if (!layout || !sidebar) return;

  layout.classList.toggle("sidebar-collapsed", projectSidebarCollapsed);
  sidebar.classList.toggle("collapsed", projectSidebarCollapsed);
  $("toggleProjectSidebar")?.setAttribute("aria-expanded", String(!projectSidebarCollapsed));
}

window.addEventListener("storage", event => {
  if (event.key !== PROJECT_NOTES_STORAGE_KEY || cloudUser || !selectedNote) return;
  const updated = loadLocalProjectNotebook(selectedNote.notebookId);
  if (!updated) return;
  notebookCache.set(selectedNote.notebookId, updated);
  if (!$("projectList")?.querySelector(".project-notes-editor")?.contains(document.activeElement)) {
    renderWorkspaceTabs();
  }
});

window.addEventListener("pagehide", () => {
  for (const [notebookId, timer] of notebookSaveTimers) {
    clearTimeout(timer);
    void saveProjectNotebook(notebookId);
  }
});

/** Finish any queued notebook saves before changing authentication accounts. */
async function flushPendingNotebookSaves() {
  const saves = [];
  for (const [notebookId, timer] of notebookSaveTimers) {
    clearTimeout(timer);
    notebookSaveTimers.delete(notebookId);
    saves.push(saveProjectNotebook(notebookId));
  }
  await Promise.all(saves);
  await Promise.all([...notebookWritePromises.values()]);
}

function resetNotebookContext(owner) {
  clearNotebookSubscriptions();
  notebookCache.clear();
  notebookLoadPromises.clear();
  notebookBaseSnapshots.clear();
  notebookCacheOwner = owner;
  selectedNote = null;
  expandedNotebookEditorId = null;
  expandedNotebookEditorLeft = null;
}

function closeProjectSidebarOnMobile() {
  if (!window.matchMedia("(max-width: 760px)").matches) return;
  $("projectSidebar")?.classList.remove("mobile-open");
  $("projectSidebarBackdrop")?.setAttribute("hidden", "");
  $("toggleProjectSidebar")?.setAttribute("aria-expanded", "false");
}

/** Update the shared-workspace index without removing existing fields. */
async function saveAccountIndex(user, updates) {
  const reference = workspaceIndexRef(user.uid);
  await runTransaction(db, async transaction => {
    const snapshot = await transaction.get(reference);
    const existing = snapshot.exists() ? snapshot.data() : {};

    transaction.set(reference, {
      ...existing,
      ...updates,
      updatedAt: serverTimestamp()
    });
  });
}

/** Add or update one shared checklist without dropping entries from other devices. */
async function saveWorkspaceEntry(user, id, name, entryType = DEFAULT_CHECKLIST_TYPE) {
  const reference = workspaceIndexRef(user.uid);
  const entry = {
    id,
    name: String(name || (entryType === "project" ? "Shared project" : "Shared checklist")).trim().slice(0, 60),
    type: entryType
  };

  workspaceEntries = await runTransaction(db, async transaction => {
    const snapshot = await transaction.get(reference);
    const existing = snapshot.exists() ? snapshot.data() : {};
    const entries = Array.isArray(existing.workspaces) ? existing.workspaces : [];
    const nextEntries = entries.filter(item => item && item.id !== id);

    nextEntries.push(entry);
    transaction.set(reference, {
      ...existing,
      workspaces: nextEntries,
      updatedAt: serverTimestamp()
    });
    return nextEntries;
  });
}

/** Save personal checklist names and IDs, not item contents, in their own private document. */
async function savePersonalChecklistEntries(user) {
  await setDoc(personalChecklistIndexRef(user.uid), {
    checklists: personalChecklistEntries,
    updatedAt: serverTimestamp()
  });
}

/** Persist per-user closed-tab state separately from checklist documents. */
async function saveClosedTabIds(user) {
  await setDoc(closedTabsRef(user.uid), {
    closedTabs: [...closedTabIds],
    updatedAt: serverTimestamp()
  });
}

/** Load personal and shared tabs, adding a legacy personal checklist entry when needed. */
async function loadWorkspaceEntries(user) {
  // Read independent metadata documents in parallel. The fields in the original
  // shared index remain a one-time fallback for earlier intermediate versions.
  const [snapshot, personalSnapshot, closedSnapshot, projectsSnapshot] = await Promise.all([
    getDoc(workspaceIndexRef(user.uid)),
    getDoc(personalChecklistIndexRef(user.uid)),
    getDoc(closedTabsRef(user.uid)),
    getDoc(projectsIndexRef(user.uid))
  ]);
  const index = snapshot.exists() ? snapshot.data() : {};
  const personalIndex = personalSnapshot.exists() ? personalSnapshot.data() : {};
  const closedIndex = closedSnapshot.exists() ? closedSnapshot.data() : {};

  workspaceEntries = Array.isArray(index.workspaces)
    ? index.workspaces.filter(entry => entry && typeof entry.id === "string")
    : [];
  personalChecklistEntries = Array.isArray(personalIndex.checklists)
    ? personalIndex.checklists.filter(entry => entry && typeof entry.id === "string")
    : (Array.isArray(index.personalChecklists)
        ? index.personalChecklists.filter(entry => entry && typeof entry.id === "string")
        : []);
  closedTabIds = new Set(
    Array.isArray(closedIndex.closedTabs)
      ? closedIndex.closedTabs.filter(id => typeof id === "string")
      : (Array.isArray(index.closedTabs)
          ? index.closedTabs.filter(id => typeof id === "string")
          : [])
  );

  // Existing accounts only had one personal document named "current". Register
  // it in the new index without moving or rewriting any existing checklist items.
  if (!personalChecklistEntries.length) {
    const legacyReference = doc(db, "users", user.uid, "checklist", "current");
    const legacySnapshot = await getDoc(legacyReference);

    if (!legacySnapshot.exists()) {
      await setDoc(legacyReference, {
        items: data.map(item => ({ ...item })),
        name: DEFAULT_CHECKLIST_NAME,
        type: DEFAULT_CHECKLIST_TYPE,
        updatedAt: serverTimestamp(),
        schemaVersion: 1
      });
    }

    personalChecklistEntries = [{
      id: "current",
      name: DEFAULT_CHECKLIST_NAME,
      type: DEFAULT_CHECKLIST_TYPE
    }];
  }

  // Never reconnect to a tab that the user had already closed. Select another
  // open tab, or restore one if an interrupted browser session closed them all.
  if (activeWorkspaceId && closedTabIds.has(checklistTabKey("shared", activeWorkspaceId))) {
    activeWorkspaceId = null;
    localStorage.removeItem(WORKSPACE_STORAGE_KEY);
  }

  const selectedPersonalIsOpen = personalChecklistEntries.some(entry =>
    entry.id === activePersonalChecklistId &&
    !closedTabIds.has(checklistTabKey("personal", entry.id))
  );
  if (!selectedPersonalIsOpen) {
    const firstOpenPersonal = personalChecklistEntries.find(entry =>
      !closedTabIds.has(checklistTabKey("personal", entry.id))
    );
    const fallbackPersonal = firstOpenPersonal || personalChecklistEntries[0];
    activePersonalChecklistId = fallbackPersonal.id;
    closedTabIds.delete(checklistTabKey("personal", fallbackPersonal.id));
  }

  localStorage.setItem(ACTIVE_PERSONAL_CHECKLIST_KEY, activePersonalChecklistId);

  // Migrate the previously selected shared workspace into the tab index if an
  // older browser had stored its ID but not yet saved its display name.
  if (activeWorkspaceId && !workspaceEntries.some(entry => entry.id === activeWorkspaceId)) {
    const membership = await getDoc(memberRef(db, activeWorkspaceId, user.uid));
    if (membership.exists()) {
      const household = await getDoc(doc(db, "households", activeWorkspaceId));
      if (household.exists()) {
        await saveWorkspaceEntry(
          user,
          activeWorkspaceId,
          household.data().name || "Shared checklist"
        );
      }
    } else {
      activeWorkspaceId = null;
      localStorage.removeItem(WORKSPACE_STORAGE_KEY);
    }
  }

  // Legacy shared checklist tabs remain readable for backward compatibility.
  // New project invitations load complete shared project containers.
  const availableChecklistEntries = [
    ...personalChecklistEntries.map(entry => ({ ...entry, kind: "personal" })),
    ...workspaceEntries.filter(entry => entry.type !== "project").map(entry => ({ ...entry, kind: "shared" }))
  ];
  const activeProjectResource = activeSharedProjectId && activeSharedProjectChecklistId
    ? createProjectResource({ type: PROJECT_RESOURCE_TYPES.CHECKLIST, sourceId: activeSharedProjectChecklistId, sourceKind: "project" })
    : activeWorkspaceId
      ? createProjectResource({ type: PROJECT_RESOURCE_TYPES.CHECKLIST, sourceId: activeWorkspaceId, sourceKind: "shared" })
      : createProjectResource({ type: PROJECT_RESOURCE_TYPES.CHECKLIST, sourceId: activePersonalChecklistId, sourceKind: "personal" });

  const savedProjectIndex = projectsSnapshot.exists() ? projectsSnapshot.data() : null;
  projectStore = normalizeProjectStore(savedProjectIndex, availableChecklistEntries, activeProjectResource);
  const previousSharedProjects = Array.isArray(savedProjectIndex?.projects) ? savedProjectIndex.projects : [];
  const deletedSharedProjectIds = [];
  const deletedSharedProjectOwnerIds = new Set();
  const sharedProjects = (await Promise.all(workspaceEntries.filter(entry => entry.type === "project").map(async entry => {
    try {
      const remote = await loadSharedProject(db, entry.id);
      if (!remote) {
        const membership = await getDoc(memberRef(db, entry.id, user.uid));
        if (!membership.exists()) { deletedSharedProjectIds.push(entry.id); return null; }
        throw new Error("The shared project record is missing.");
      }
      if (remote.deleted === true) {
        // If the owner reloads during a partially completed deletion, finish
        // removing the remaining resources before revoking the owner membership.
        if (remote.ownerUid === user.uid) {
          deletedSharedProjectOwnerIds.add(entry.id);
          const remainingResources = await getDocs(sharedProjectResourcesRef(db, entry.id));
          for (let offset = 0; offset < remainingResources.docs.length; offset += 400) {
            const batch = writeBatch(db);
            for (const resource of remainingResources.docs.slice(offset, offset + 400)) batch.delete(resource.ref);
            await batch.commit();
          }
        }
        deletedSharedProjectIds.push(entry.id);
        return null;
      }
      const previous = previousSharedProjects.find(project => project.sharedProjectId === entry.id);
      return {
        id: entry.id, name: remote.name || entry.name || "Shared project",
        createdAt: remote.createdAt || Date.now(), updatedAt: remote.updatedAt || Date.now(),
        collapsed: Boolean(previous?.collapsed), sharedProjectId: entry.id, ownerUid: remote.ownerUid,
        resources: (remote.resources || []).map(resource => ({
          id: `${resource.resourceType}:project:${resource.id}`,
          type: resource.resourceType, sourceId: resource.id, sourceKind: "project",
          title: String(resource.title || resource.payload?.name || resource.id).slice(0, 120),
          order: Number.isInteger(resource.order) ? resource.order : 0,
          createdAt: resource.createdAt || Date.now()
        }))
      };
    } catch (error) {
      // Verify membership separately. A failed project/resource read does not
      // prove revocation; retain the project unless the membership is confirmed absent.
      try {
        const membership = await getDoc(memberRef(db, entry.id, user.uid));
        if (!membership.exists()) { deletedSharedProjectIds.push(entry.id); return null; }
      } catch (membershipError) {
        // If membership cannot be checked, preserve the local index and retry later.
      }
      const previous = previousSharedProjects.find(project => project.sharedProjectId === entry.id);
      notify("Project data is temporarily unavailable. The project remains in your account; reload to retry.");
      return {
        id: entry.id, name: previous?.name || entry.name || "Shared project",
        createdAt: previous?.createdAt || Date.now(), updatedAt: previous?.updatedAt || Date.now(),
        collapsed: Boolean(previous?.collapsed), sharedProjectId: entry.id,
        ownerUid: previous?.ownerUid || null, resources: [], unavailable: true
      };
    }
  }))).filter(Boolean);
  if (deletedSharedProjectIds.length) {
    const cleanedProjectIds = [];
    for (const projectId of new Set(deletedSharedProjectIds)) {
      const membershipReference = memberRef(db, projectId, user.uid);
      try {
        await runTransaction(db, async transaction => {
          const householdReference = doc(db, "households", projectId);
          const [membership, household] = await Promise.all([transaction.get(membershipReference), transaction.get(householdReference)]);
          if (!membership.exists()) return;
          if (membership.data().role === "owner" && deletedSharedProjectOwnerIds.has(projectId) && household.exists() && household.data().ownerUid === user.uid) {
            const markerReference = checklistRef(db, projectId);
            const marker = await transaction.get(markerReference);
            if (!marker.exists() || marker.data()?.deleted !== true) {
              transaction.set(markerReference, {
                items: [], name: "Deleted shared checklist", deleted: true,
                deletedAt: serverTimestamp(), updatedAt: serverTimestamp(), schemaVersion: 1
              });
            }
            const count = Number.isInteger(household.data().memberCount) ? household.data().memberCount : 1;
            transaction.update(householdReference, {
              ownerUid: null, name: "Deleted shared checklist", memberCount: Math.max(0, count - 1)
            });
          } else if (membership.data().role === "member" && household.exists() && Number.isInteger(household.data().memberCount)) {
            transaction.update(householdReference, { memberCount: Math.max(0, household.data().memberCount - 1) });
          }
          transaction.delete(membershipReference);
        });
        cleanedProjectIds.push(projectId);
      } catch (error) { notify("A deleted project membership could not be cleaned up. Its account entry was retained for retry."); }
    }
    if (cleanedProjectIds.length) {
      workspaceEntries = workspaceEntries.filter(entry => !cleanedProjectIds.includes(entry.id));
      await saveAccountIndex(user, { workspaces: workspaceEntries });
    }
  }
  projectStore.projects = projectStore.projects.filter(project => !project.sharedProjectId).concat(sharedProjects);
  activeProjectId = projectStore.activeProjectId;
  if (!projectStore.projects.some(project => project.id === activeProjectId)) {
    activeProjectId = projectStore.projects.find(project => !project.sharedProjectId)?.id || projectStore.projects[0]?.id || null;
    projectStore.activeProjectId = activeProjectId;
  }

  if (activeSharedProjectId && sharedProjects.some(project => project.sharedProjectId === activeSharedProjectId)) {
    const selectedProject = sharedProjects.find(project => project.sharedProjectId === activeSharedProjectId);
    activeProjectId = selectedProject.id;
    if (!selectedProject.resources.some(resource => resource.type === PROJECT_RESOURCE_TYPES.CHECKLIST && resource.sourceId === activeSharedProjectChecklistId)) {
      activeSharedProjectChecklistId = selectedProject.resources.find(resource => resource.type === PROJECT_RESOURCE_TYPES.CHECKLIST)?.sourceId || null;
      if (activeSharedProjectChecklistId) localStorage.setItem("apartmentMovingActiveSharedProjectChecklistId", activeSharedProjectChecklistId);
    }
    if (!activeSharedProjectChecklistId) {
      activeSharedProjectId = null;
      localStorage.removeItem("apartmentMovingActiveSharedProjectId");
      localStorage.removeItem("apartmentMovingActiveSharedProjectChecklistId");
    }
  } else if (activeSharedProjectId) {
    activeSharedProjectId = null;
    activeSharedProjectChecklistId = null;
    localStorage.removeItem("apartmentMovingActiveSharedProjectId");
    localStorage.removeItem("apartmentMovingActiveSharedProjectChecklistId");
    if (!projectStore.projects.some(project => project.id === activeProjectId)) {
      activeProjectId = projectStore.projects.find(project => !project.sharedProjectId)?.id || projectStore.projects[0]?.id || null;
      projectStore.activeProjectId = activeProjectId;
    }
  }

  // Keep project lists and resource names synchronized across project members.
  for (const unsubscribe of sharedProjectSubscriptions.values()) unsubscribe();
  sharedProjectSubscriptions.clear();
  for (const project of sharedProjects) {
    if (!project.unavailable) subscribeToSharedProject(project.sharedProjectId, user.uid);
  }

  await Promise.all([
    savePersonalChecklistEntries(user),
    saveClosedTabIds(user),
    saveAccountIndex(user, { workspaces: workspaceEntries }),
    saveProjectIndex()
  ]);

  renderWorkspaceTabs();
}

/** Stable per-user key for keeping a tab closed without deleting its checklist. */
function checklistTabKey(kind, id) {
  return `${kind}:${id}`;
}

/** Return all checklists available in the current sign-in or browser-only context. */
function getChecklistEntries() {
  if (!cloudUser) {
    return localChecklistStore.checklists.map(entry => ({
      ...entry,
      kind: "personal",
      closed: localClosedIds.has(checklistTabKey("personal", entry.id))
    }));
  }

  return [
    ...personalChecklistEntries.map(entry => ({
      ...entry, kind: "personal",
      closed: closedTabIds.has(checklistTabKey("personal", entry.id))
    })),
    ...workspaceEntries.filter(entry => entry.type !== "project").map(entry => ({
      ...entry, kind: "shared",
      closed: closedTabIds.has(checklistTabKey("shared", entry.id))
    })),
    ...(projectStore?.projects || []).filter(project => project.sharedProjectId).flatMap(project =>
      (project.resources || []).filter(resource => resource.type === PROJECT_RESOURCE_TYPES.CHECKLIST).map(resource => ({
        id: resource.sourceId, name: resource.title || DEFAULT_CHECKLIST_NAME,
        type: DEFAULT_CHECKLIST_TYPE, kind: "project", projectId: project.sharedProjectId,
        closed: closedTabIds.has(checklistTabKey("project", resource.sourceId))
      }))
    )
  ];
}

/** Render project navigation and the separate list used to reopen closed checklists. */
function renderWorkspaceTabs() {
  const projectList = $("projectList");
  const entries = getChecklistEntries();

  if (projectList) {
    projectList.innerHTML = (projectStore?.projects || []).map(project => {
      const projectResources = (project.resources || [])
        .filter(resource => resource.type === PROJECT_RESOURCE_TYPES.CHECKLIST)
        .map(resource => ({
          resource,
          entry: entries.find(entry =>
            entry.id === resource.sourceId && entry.kind === resource.sourceKind
          )
        }))
        .filter(pair => pair.entry);
      const openEntries = projectResources.filter(pair => !pair.entry.closed);
      const noteResources = (project.resources || []).filter(resource =>
        resource.type === PROJECT_RESOURCE_TYPES.NOTES
      );
      const resourceCount = projectResources.length + noteResources.length;
      const expanded = !project.collapsed;
      const isActiveProject = activeProjectId === project.id;

      const resourcesHtml = project.unavailable
        ? '<p class="project-empty">Project data is temporarily unavailable. Your membership was retained; reload to retry.</p>'
        : openEntries.length
        ? openEntries.map(({ entry }) => {
            const isActive = cloudUser
              ? (entry.kind === "project"
                  ? activeSharedProjectId === entry.projectId && activeSharedProjectChecklistId === entry.id
                  : entry.kind === "shared"
                    ? activeWorkspaceId === entry.id
                    : !activeWorkspaceId && !activeSharedProjectId && activePersonalChecklistId === entry.id)
              : activeLocalChecklistId === entry.id;
            const kindLabel = entry.kind === "project" ? "Shared project" : entry.kind === "shared" ? "Legacy shared" : "Personal";
            return `
              <div class="project-resource-row ${isActive ? "active" : ""}">
                <button
                  class="project-resource-select"
                  type="button"
                  data-select-checklist="${escapeHtml(entry.id)}"
                  data-kind="${escapeHtml(entry.kind)}"
                  data-project-id="${escapeHtml(entry.projectId || project.sharedProjectId || "")}"
                  aria-current="${isActive ? "page" : "false"}"
                  title="${kindLabel} checklist · ${escapeHtml(entry.name || DEFAULT_CHECKLIST_NAME)}"
                >
                  <span class="project-resource-icon" aria-hidden="true">${entry.kind === "shared" ? "↗" : "☷"}</span>
                  <span class="project-resource-label">${escapeHtml(entry.name || DEFAULT_CHECKLIST_NAME)}</span>
                  ${entry.kind === "project" ? '<span class="project-resource-kind">Project</span>' : entry.kind === "shared" ? '<span class="project-resource-kind">Legacy</span>' : ""}
                </button>
                <button
                  class="project-resource-move"
                  type="button"
                  data-move-project-checklist="${escapeHtml(entry.id)}"
                  data-kind="${escapeHtml(entry.kind)}"
                  aria-label="Move ${escapeHtml(entry.name || DEFAULT_CHECKLIST_NAME)} to another project"
                  title="${entry.kind === "project" ? "A shared project resource stays inside its shared project" : "Move to another project"}"
                  ${entry.kind === "project" ? "disabled" : ""}
                >Move</button>
                <button
                  class="project-resource-close"
                  type="button"
                  data-close-project-checklist="${escapeHtml(entry.id)}"
                  data-kind="${escapeHtml(entry.kind)}"
                  aria-label="Close ${escapeHtml(entry.name || DEFAULT_CHECKLIST_NAME)}"
                  title="Close checklist"
                >×</button>
              </div>
              ${isActive ? `
                <div class="project-checklist-summary" aria-label="Selected checklist contents">
                  <div class="project-checklist-stat">
                    <span class="project-checklist-stat-value">${new Set(data.map(item => String(item?.cat || "").trim().toLocaleLowerCase()).filter(Boolean)).size}</span>
                    <span class="project-checklist-stat-label">Categories</span>
                  </div>
                  <div class="project-checklist-stat">
                    <span class="project-checklist-stat-value">${data.length}</span>
                    <span class="project-checklist-stat-label">Total items</span>
                  </div>
                </div>
              ` : ""}
            `;
          }).join("")
        : '<p class="project-empty">No open checklists in this project.</p>';

      const notesHtml = project.unavailable ? "" : `
        <div class="project-notes-block">
          <div class="project-tool-heading">NOTEBOOKS</div>
          ${noteResources.length ? noteResources.map(resource => {
            const isExpanded = selectedNote?.projectId === project.id &&
              selectedNote?.notebookId === resource.sourceId;
            const notebook = notebookCache.get(resource.sourceId);
            const activePage = notebook?.pages.find(page => page.id === selectedNote?.pageId) ||
              (selectedNote?.notebookId === resource.sourceId && selectedNote.pageId === null ? null : notebook?.pages[0]);
            const pagesHtml = isExpanded && notebook ? `
              <div class="project-note-pages">
                <div class="project-note-pages-heading">PAGES</div>
                ${notebook.pages.map(page => `
                  <div class="project-note-page-row ${page.id === activePage?.id ? "active" : ""}">
                    <button type="button" class="project-note-page-select" data-select-note-page="${escapeHtml(page.id)}" data-notebook-id="${escapeHtml(resource.sourceId)}" data-project-id="${escapeHtml(project.id)}" aria-expanded="${page.id === activePage?.id}" aria-label="${page.id === activePage?.id ? "Close" : "Open"} page ${escapeHtml(page.title)}">
                      <span class="project-note-page-chevron" aria-hidden="true">${page.id === activePage?.id ? "▾" : "▸"}</span><span>${escapeHtml(page.title)}</span>
                    </button>
                    <button type="button" class="project-note-page-delete" data-delete-note-page="${escapeHtml(page.id)}" data-notebook-id="${escapeHtml(resource.sourceId)}" aria-label="Delete page ${escapeHtml(page.title)}" title="Delete page">×</button>
                  </div>
                `).join("")}
                <button type="button" class="project-note-add-page" data-add-note-page="${escapeHtml(resource.sourceId)}" ${notebook.pages.length >= MAX_PAGES_PER_NOTEBOOK ? "disabled" : ""}>
                  ＋ Add page <span>${notebook.pages.length}/${MAX_PAGES_PER_NOTEBOOK}</span>
                </button>
                ${activePage ? `
                  <div class="project-notes-editor ${expandedNotebookEditorId === resource.sourceId ? "expanded" : ""}" data-notebook-id="${escapeHtml(resource.sourceId)}" data-page-id="${escapeHtml(activePage.id)}">
                    ${expandedNotebookEditorId === resource.sourceId ? '<button type="button" class="project-note-resize-handle" data-resize-note-editor role="separator" aria-orientation="vertical" aria-label="Resize notebook workspace" aria-valuemin="380" aria-valuenow="760" aria-valuemax="1600" title="Drag to resize notebook workspace"></button>' : ""}
                    <div class="project-notes-editor-heading">
                      <span>EDITING PAGE</span>
                      <span class="project-note-save-state" data-note-save-state>Saved</span>
                    </div>
                    <input class="project-note-title-input" data-note-title maxlength="80" aria-label="Page title" value="${escapeHtml(activePage.title)}">
                    <textarea class="project-note-content-input" data-note-content maxlength="20000" aria-label="Notes in ${escapeHtml(activePage.title)}" placeholder="Write your notes here…">${escapeHtml(activePage.content)}</textarea>
                    <div class="project-note-editor-actions">
                      <button type="button" data-expand-note-editor>${expandedNotebookEditorId === resource.sourceId ? "Collapse editor" : "Expand editor"}</button>
                      <button type="button" data-open-note-page>Open notebook ↗</button>
                    </div>
                  </div>
                ` : ""}
              </div>
            ` : (isExpanded ? '<p class="project-empty project-note-loading">Loading notebook…</p>' : "");

            return `
              <div class="project-notebook-row ${isExpanded ? "expanded" : ""}">
                <button type="button" class="project-notebook-select" data-select-project-notebook="${escapeHtml(resource.sourceId)}" data-project-id="${escapeHtml(project.id)}" aria-expanded="${isExpanded}">
                  <span aria-hidden="true">▤</span><span class="project-notebook-name">${escapeHtml(resource.title || notebook?.title || "Notebook")}</span>
                  <span class="project-notebook-count">${notebook ? `${notebook.pages.length}/${MAX_PAGES_PER_NOTEBOOK}` : ""}</span>
                </button>
                <div class="project-notebook-actions">
                  <button type="button" data-open-project-notebook="${escapeHtml(resource.sourceId)}" data-project-id="${escapeHtml(project.id)}" aria-label="Open notebook in full page" title="Open notebook in full page">↗</button>
                  <button type="button" data-rename-project-notebook="${escapeHtml(resource.sourceId)}" data-project-id="${escapeHtml(project.id)}" aria-label="Rename notebook" title="Rename notebook">✎</button>
                  <button type="button" data-move-project-notebook="${escapeHtml(resource.sourceId)}" data-project-id="${escapeHtml(project.id)}" aria-label="Move notebook to another project" title="${project.sharedProjectId ? "Shared notebooks stay inside their project" : "Move notebook"}" ${project.sharedProjectId ? "disabled" : ""}>Move</button>
                  <button type="button" data-delete-project-notebook="${escapeHtml(resource.sourceId)}" data-project-id="${escapeHtml(project.id)}" aria-label="Delete notebook" title="Delete notebook">×</button>
                </div>
              </div>
              ${pagesHtml}
            `;
          }).join("") : '<p class="project-empty">No notebooks in this project.</p>'}
          <button type="button" class="project-add-notebook" data-add-project-notebook="${escapeHtml(project.id)}" ${noteResources.length >= MAX_NOTEBOOKS_PER_PROJECT ? "disabled" : ""}>
            ＋ Add notebook <span>${noteResources.length}/${MAX_NOTEBOOKS_PER_PROJECT}</span>
          </button>
        </div>
      `;

      return `
        <section class="project-nav-group ${isActiveProject ? "active-project" : ""}" data-project-id="${escapeHtml(project.id)}">
          <div class="project-nav-heading">
            <button
              class="project-nav-toggle"
              type="button"
              data-toggle-project="${escapeHtml(project.id)}"
              aria-expanded="${expanded}"
              title="${escapeHtml(project.name)}"
            >
              <span class="project-nav-chevron" aria-hidden="true">${expanded ? "▾" : "▸"}</span>
              <span class="project-nav-project-icon" aria-hidden="true">${escapeHtml((project.name || "P").slice(0, 1).toUpperCase())}</span>
              <span class="project-nav-project-name">${escapeHtml(project.name)}</span>
              <span class="project-nav-count">${resourceCount}</span>
            </button>
            <div class="project-nav-actions">
              ${project.sharedProjectId
                ? `<button type="button" data-copy-project-invite="${escapeHtml(project.sharedProjectId)}" aria-label="Invite someone to ${escapeHtml(project.name)}" title="Copy project invitation">↗</button>`
                : `<button type="button" data-share-project="${escapeHtml(project.id)}" aria-label="Share ${escapeHtml(project.name)}" title="Share project">⇧</button>`}
              <button type="button" data-add-project-checklist="${escapeHtml(project.id)}" aria-label="Add checklist to ${escapeHtml(project.name)}" title="Add checklist">＋</button>
              <button type="button" data-rename-project="${escapeHtml(project.id)}" aria-label="Rename ${escapeHtml(project.name)}" title="Rename project">✎</button>
              <button type="button" data-delete-project="${escapeHtml(project.id)}" aria-label="${project.sharedProjectId && project.ownerUid !== cloudUser?.uid ? "Leave" : "Delete"} ${escapeHtml(project.name)}" title="${project.sharedProjectId && project.ownerUid !== cloudUser?.uid ? "Leave shared project" : "Delete project"}">🗑</button>
            </div>
          </div>
          ${expanded ? `
            <div class="project-resource-list">
              <div class="project-tool-heading">CHECKLISTS</div>
              ${resourcesHtml}
              <button class="project-add-checklist" type="button" data-add-project-checklist="${escapeHtml(project.id)}">＋ Add checklist</button>
            </div>
            ${notesHtml}
          ` : ""}
        </section>
      `;
    }).join("");

    projectList.querySelectorAll("[data-toggle-project]").forEach(button => {
      button.onclick = async () => {
        const project = projectStore.projects.find(entry => entry.id === button.dataset.toggleProject);
        if (!project) return;
        project.collapsed = !project.collapsed;
        await saveProjectIndex();
        renderWorkspaceTabs();
      };
    });

    projectList.querySelectorAll("[data-select-checklist]").forEach(button => {
      button.onclick = () => {
        closeProjectSidebarOnMobile();
        void switchChecklist(button.dataset.kind, button.dataset.selectChecklist, button.dataset.projectId);
      };
    });

    projectList.querySelectorAll("[data-share-project]").forEach(button => {
      button.onclick = () => void shareProject(button.dataset.shareProject);
    });
    projectList.querySelectorAll("[data-copy-project-invite]").forEach(button => {
      button.onclick = () => void copyProjectInvitation(button.dataset.copyProjectInvite);
    });

    projectList.querySelectorAll("[data-close-project-checklist]").forEach(button => {
      button.onclick = () => void closeChecklist(button.dataset.kind, button.dataset.closeProjectChecklist);
    });

    projectList.querySelectorAll("[data-move-project-checklist]").forEach(button => {
      button.onclick = () => void moveChecklistToProject(button.dataset.kind, button.dataset.moveProjectChecklist);
    });

    projectList.querySelectorAll("[data-add-project-checklist]").forEach(button => {
      button.onclick = () => void createChecklistForProject(button.dataset.addProjectChecklist);
    });

    projectList.querySelectorAll("[data-select-project-notebook]").forEach(button => {
      button.onclick = () => void selectProjectNotebook(button.dataset.projectId, button.dataset.selectProjectNotebook);
    });
    projectList.querySelectorAll("[data-open-project-notebook]").forEach(button => {
      button.onclick = () => void openProjectNotebook(button.dataset.projectId, button.dataset.openProjectNotebook);
    });
    projectList.querySelectorAll("[data-select-note-page]").forEach(button => {
      button.onclick = async () => {
        const { projectId, notebookId, selectNotePage: pageId } = button.dataset;
        if (selectedNote?.notebookId === notebookId && selectedNote.pageId === pageId) {
          const editor = button.closest(".project-note-pages")?.querySelector(".project-notes-editor");
          const saveState = editor?.querySelector("[data-note-save-state]");
          try {
            if (saveState) await flushNotebookSave(notebookId, saveState);
            selectedNote = { ...selectedNote, pageId: null };
            renderWorkspaceTabs();
          } catch (error) {
            notify("The page could not be closed because its latest changes were not saved: " + error.message);
          }
          return;
        }
        await selectNotebookPage(projectId, notebookId, pageId);
      };
    });
    projectList.querySelectorAll("[data-add-project-notebook]").forEach(button => {
      button.onclick = () => void createNotebookForProject(button.dataset.addProjectNotebook);
    });
    projectList.querySelectorAll("[data-add-note-page]").forEach(button => {
      button.onclick = () => void addNotebookPage(button.dataset.addNotePage);
    });
    projectList.querySelectorAll("[data-delete-note-page]").forEach(button => {
      button.onclick = () => void deleteNotebookPage(button.dataset.notebookId, button.dataset.deleteNotePage);
    });
    projectList.querySelectorAll("[data-rename-project-notebook]").forEach(button => {
      button.onclick = () => void renameProjectNotebook(button.dataset.projectId, button.dataset.renameProjectNotebook);
    });
    projectList.querySelectorAll("[data-move-project-notebook]").forEach(button => {
      button.onclick = () => void moveProjectNotebook(button.dataset.projectId, button.dataset.moveProjectNotebook);
    });
    projectList.querySelectorAll("[data-delete-project-notebook]").forEach(button => {
      button.onclick = () => void deleteProjectNotebook(button.dataset.projectId, button.dataset.deleteProjectNotebook)
        .catch(error => notify("Could not delete notebook: " + error.message));
    });

    const editor = projectList.querySelector(".project-notes-editor");
    if (editor) {
      const notebookId = editor.dataset.notebookId;
      const pageId = editor.dataset.pageId;
      const titleInput = editor.querySelector("[data-note-title]");
      const contentInput = editor.querySelector("[data-note-content]");
      const saveState = editor.querySelector("[data-note-save-state]");
      const updatePage = () => {
        const notebook = notebookCache.get(notebookId);
        const page = notebook?.pages.find(entry => entry.id === pageId);
        if (!page) return;
        page.title = titleInput.value.trim().slice(0, 80) || "Untitled page";
        page.content = contentInput.value.slice(0, 20000);
        page.updatedAt = Date.now();
        const pageButton = [...projectList.querySelectorAll("[data-select-note-page]")]
          .find(button => button.dataset.selectNotePage === pageId);
        const pageLabel = pageButton?.querySelector("span:last-child");
        if (pageLabel) pageLabel.textContent = page.title;
        notebook.updatedAt = Date.now();
        queueNotebookSave(notebookId, saveState);
      };
      titleInput.addEventListener("input", updatePage);
      contentInput.addEventListener("input", updatePage);
      titleInput.addEventListener("blur", () => flushNotebookSave(notebookId, saveState));
      contentInput.addEventListener("blur", () => flushNotebookSave(notebookId, saveState));
      editor.querySelector("[data-expand-note-editor]").onclick = () => {
        expandedNotebookEditorId = expandedNotebookEditorId === notebookId ? null : notebookId;
        if (!expandedNotebookEditorId) expandedNotebookEditorLeft = null;
        renderWorkspaceTabs();
      };
      editor.querySelector("[data-open-note-page]").onclick = async () => {
        const projectId = editor.closest("[data-project-id]")?.dataset.projectId || selectedNote?.projectId;
        const page = notebookCache.get(notebookId)?.pages.find(entry => entry.id === pageId);
        if (!page || !projectId) return;
        try {
          await flushNotebookSave(notebookId, saveState);
          const project = projectStore.projects.find(entry => entry.id === projectId);
          location.href = makeNotePageUrl(projectId, notebookId, page.id, Boolean(project?.sharedProjectId));
        } catch (error) {
          notify("The notebook could not be saved before opening it: " + error.message);
        }
      };
      const resizeHandle = editor.querySelector("[data-resize-note-editor]");
      if (editor.classList.contains("expanded") && !window.matchMedia("(max-width: 760px)").matches && resizeHandle) {
        const sidebarRight = $("projectSidebar")?.getBoundingClientRect().right || 258;
        const minLeft = Math.ceil(sidebarRight + 8);
        const maxLeft = Math.max(minLeft, window.innerWidth - 380);
        if (!Number.isFinite(expandedNotebookEditorLeft)) {
          expandedNotebookEditorLeft = minLeft;
        }
        const applyEditorLeft = left => {
          const bounded = Math.max(minLeft, Math.min(maxLeft, left));
          expandedNotebookEditorLeft = bounded;
          editor.style.left = `${bounded}px`;
          resizeHandle.setAttribute("aria-valuenow", String(Math.round(window.innerWidth - bounded - 18)));
        };
        applyEditorLeft(expandedNotebookEditorLeft);
        resizeHandle.addEventListener("pointerdown", event => {
          if (event.button !== 0 && event.pointerType !== "touch") return;
          event.preventDefault();
          resizeHandle.setPointerCapture(event.pointerId);
          const move = pointerEvent => applyEditorLeft(pointerEvent.clientX);
          const finish = pointerEvent => {
            if (resizeHandle.hasPointerCapture(pointerEvent.pointerId)) {
              resizeHandle.releasePointerCapture(pointerEvent.pointerId);
            }
            resizeHandle.removeEventListener("pointermove", move);
            resizeHandle.removeEventListener("pointerup", finish);
            resizeHandle.removeEventListener("pointercancel", finish);
          };
          resizeHandle.addEventListener("pointermove", move);
          resizeHandle.addEventListener("pointerup", finish);
          resizeHandle.addEventListener("pointercancel", finish);
        });
        resizeHandle.addEventListener("keydown", event => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          applyEditorLeft(expandedNotebookEditorLeft + (event.key === "ArrowLeft" ? -24 : 24));
        });
      }
    }

    projectList.querySelectorAll("[data-rename-project]").forEach(button => {
      button.onclick = () => void renameProject(button.dataset.renameProject);
    });

    projectList.querySelectorAll("[data-delete-project]").forEach(button => {
      button.onclick = () => void deleteProject(button.dataset.deleteProject);
    });
  }

  const closedEntries = entries.filter(entry => entry.closed);
  const list = $("closedChecklistList");
  const count = $("closedChecklistCount");
  if (count) count.textContent = String(closedEntries.length);

  if (list) {
    list.innerHTML = closedEntries.length
      ? closedEntries.map(entry => {
          const kindLabel = entry.kind === "project" ? "Shared project checklist" : entry.kind === "shared" ? "Legacy shared checklist" : "Personal checklist";
          const removeLabel = entry.kind === "project" ? "Delete for project members" : entry.kind === "shared" ? "Permanently delete for everyone" : "Permanently delete";
          return `
            <div class="closed-checklist-row">
              <div class="closed-checklist-name">
                <strong>${escapeHtml(entry.name || DEFAULT_CHECKLIST_NAME)}</strong>
                <span>${kindLabel}</span>
                <span class="closed-checklist-stats">Loading checklist details…</span>
              </div>
              <div class="closed-checklist-actions">
                <button class="btn" type="button" data-reopen-tab="${escapeHtml(entry.id)}" data-kind="${escapeHtml(entry.kind)}">Reopen</button>
                <button class="btn closed-delete" type="button" data-delete-tab="${escapeHtml(entry.id)}" data-kind="${escapeHtml(entry.kind)}">${removeLabel}</button>
              </div>
            </div>
          `;
        }).join("")
      : '<p class="small closed-empty">No closed checklists.</p>';

    list.querySelectorAll(".closed-checklist-row").forEach((row, index) => {
      const entry = closedEntries[index];
      const stats = row.querySelector(".closed-checklist-stats");
      const updateStats = items => {
        const safeItems = Array.isArray(items) ? items : [];
        const categories = new Set(
          safeItems
            .map(item => String(item?.cat || "").trim().toLocaleLowerCase())
            .filter(Boolean)
        );
        stats.textContent = `${safeItems.length} items · ${categories.size} categories`;
      };

      if (!cloudUser) {
        updateStats(entry.items);
      } else {
        const reference = entry.kind === "project"
          ? sharedProjectResourceRef(db, entry.projectId, entry.id)
          : entry.kind === "shared"
            ? checklistRef(db, entry.id)
            : doc(db, "users", cloudUser.uid, "checklist", entry.id);
        getDoc(reference)
          .then(snapshot => {
            const items = entry.kind === "project" ? snapshot.data()?.payload?.items : snapshot.data()?.items;
            updateStats(snapshot.exists() ? items : []);
          })
          .catch(() => { stats.textContent = "Checklist details unavailable"; });
      }
    });

    list.querySelectorAll("[data-reopen-tab]").forEach(button => {
      button.onclick = () => void reopenChecklist(button.dataset.kind, button.dataset.reopenTab);
    });

    list.querySelectorAll("[data-delete-tab]").forEach(button => {
      button.onclick = () => void permanentlyDeleteChecklist(button.dataset.kind, button.dataset.deleteTab);
    });
  }
}

/** Update the account panel to describe the active personal or shared resource. */
function updateWorkspaceControls() {
  const sharedProject = projectStore.projects.find(project => project.sharedProjectId && (project.sharedProjectId === activeSharedProjectId || project.id === activeProjectId));
  const legacyShared = Boolean(activeWorkspaceId);
  const current = legacyShared
    ? workspaceEntries.find(entry => entry.id === activeWorkspaceId)
    : personalChecklistEntries.find(entry => entry.id === activePersonalChecklistId);

  $("workspaceMode").textContent = sharedProject
    ? "Shared project · " + sharedProject.name
    : legacyShared
      ? "Legacy shared checklist · " + (current?.name || "Shared checklist")
      : "Personal checklist · " + (current?.name || DEFAULT_CHECKLIST_NAME) + " · private to your account";
  $("copyInviteBtn").classList.add("hidden");
  $("createWorkspaceBtn").classList.add("hidden");
  $("linkGoogleBtn").classList.toggle("hidden",
    Boolean(cloudUser?.providerData?.some(provider => provider.providerId === "google.com")));
  renderWorkspaceTabs();
}

/** Switch the active checklist, including a checklist stored inside a shared project. */
async function switchChecklist(kind, id, projectId = null) {
  if (cloudUser) {
    const alreadyActive = kind === "project"
      ? activeSharedProjectId === projectId && activeSharedProjectChecklistId === id
      : kind === "shared"
        ? activeWorkspaceId === id && !activeSharedProjectId
        : !activeWorkspaceId && !activeSharedProjectId && activePersonalChecklistId === id;
    if (alreadyActive) return;

    try {
      await waitForCloudSave();
      if (kind === "project") {
        const project = projectStore.projects.find(entry => entry.sharedProjectId === projectId);
        if (!project || !(project.resources || []).some(resource => resource.type === PROJECT_RESOURCE_TYPES.CHECKLIST && resource.sourceId === id)) {
          throw new Error("That checklist is no longer part of this shared project.");
        }
        activeWorkspaceId = null;
        activeSharedProjectId = projectId;
        activeSharedProjectChecklistId = id;
        localStorage.removeItem(WORKSPACE_STORAGE_KEY);
        localStorage.setItem("apartmentMovingActiveSharedProjectId", projectId);
        localStorage.setItem("apartmentMovingActiveSharedProjectChecklistId", id);
        activeProjectId = project.id;
      } else if (kind === "shared") {
        activeWorkspaceId = id;
        activeSharedProjectId = null;
        activeSharedProjectChecklistId = null;
        localStorage.removeItem("apartmentMovingActiveSharedProjectId");
        localStorage.removeItem("apartmentMovingActiveSharedProjectChecklistId");
        localStorage.setItem(WORKSPACE_STORAGE_KEY, id);
      } else {
        activeWorkspaceId = null;
        activeSharedProjectId = null;
        activeSharedProjectChecklistId = null;
        activePersonalChecklistId = id;
        localStorage.removeItem(WORKSPACE_STORAGE_KEY);
        localStorage.removeItem("apartmentMovingActiveSharedProjectId");
        localStorage.removeItem("apartmentMovingActiveSharedProjectChecklistId");
        localStorage.setItem(ACTIVE_PERSONAL_CHECKLIST_KEY, id);
      }

      selectProjectForChecklist(kind, id);
      await saveProjectIndex();
      renderWorkspaceTabs();
      updateWorkspaceControls();
      await connectCloud(cloudUser);
    } catch (error) {
      notify("Could not switch checklists: " + error.message);
    }
    return;
  }

  if (kind !== "personal") return;
  const entry = localChecklistStore.checklists.find(item => item.id === id);
  if (!entry || activeLocalChecklistId === id) return;
  activeLocalChecklistId = id;
  localChecklistStore.activeId = id;
  data = entry.items.map(normalizeItem);
  selectProjectForChecklist("personal", id);
  await saveProjectIndex();
  saveLocalChecklistStore(localChecklistStore);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  renderWorkspaceTabs();
  render();
}

/** Close a tab without deleting its checklist data. */
async function closeChecklist(kind, id) {
  const key = checklistTabKey(kind, id);
  const entries = getChecklistEntries();
  const target = entries.find(entry => entry.kind === kind && entry.id === id);
  if (!target || target.closed) return;

  if (cloudUser) {
    if ((kind === "personal" && activePersonalChecklistId === id && !activeWorkspaceId && !activeSharedProjectId) ||
        (kind === "project" && activeSharedProjectId && activeSharedProjectChecklistId === id)) {
      await waitForCloudSave();
    }
    closedTabIds.add(key);
    await saveClosedTabIds(cloudUser);
  } else {
    localClosedIds.add(key);
    localChecklistStore.closedIds = [...localClosedIds];
    saveLocalChecklistStore(localChecklistStore);
  }

  const wasActive = cloudUser
    ? (kind === "project"
        ? activeSharedProjectChecklistId === id
        : kind === "shared"
          ? activeWorkspaceId === id
          : !activeWorkspaceId && !activeSharedProjectId && activePersonalChecklistId === id)
    : activeLocalChecklistId === id;

  renderWorkspaceTabs();

  if (!wasActive) return;

  const remaining = getChecklistEntries();
  const primary = remaining.find(entry => entry.kind === "personal") || remaining[0];
  if (primary) {
    // Keep the first-created personal checklist as the fallback when every tab
    // has been closed, rather than silently creating another checklist.
    if (primary.closed) await reopenChecklist(primary.kind, primary.id);
    else await switchChecklist(primary.kind, primary.id);
  }
}

/** Reopen a closed checklist and make it the currently selected tab. */
async function reopenChecklist(kind, id) {
  const key = checklistTabKey(kind, id);

  if (cloudUser) {
    closedTabIds.delete(key);
    await saveClosedTabIds(cloudUser);
  } else {
    localClosedIds.delete(key);
    localChecklistStore.closedIds = [...localClosedIds];
    saveLocalChecklistStore(localChecklistStore);
  }

  renderWorkspaceTabs();
  const entry = getChecklistEntries().find(item => item.kind === kind && item.id === id);
  await switchChecklist(kind, id, entry?.projectId || null);
}

/** Create a new personal checklist seeded from the public starter list. */
async function createPersonalChecklist(name, requestedProjectId = activeProjectId) {
  const record = createChecklistRecord(name, crypto.randomUUID(), DEFAULT_CHECKLIST_TYPE);
  if (!projectStore.projects.length) {
    projectStore.projects.push(createProjectRecord(DEFAULT_PROJECT_NAME));
  }
  const targetProject = projectStore.projects.find(project => project.id === requestedProjectId) ||
    projectStore.projects[0];

  if (cloudUser && targetProject.sharedProjectId) {
    await waitForCloudSave();
    const sharedResourceId = record.id;
    await setDoc(sharedProjectResourceRef(db, targetProject.sharedProjectId, sharedResourceId), {
      resourceType: "checklist",
      title: record.name,
      order: (targetProject.resources || []).length,
      payload: { items: record.items, name: record.name, type: record.type },
      updatedAt: serverTimestamp(), schemaVersion: 1
    });
    addProjectResource(projectStore, targetProject.id, createProjectResource({
      type: PROJECT_RESOURCE_TYPES.CHECKLIST, sourceId: sharedResourceId, sourceKind: "project", title: record.name
    }));
    activeProjectId = targetProject.id;
    activeWorkspaceId = null;
    activeSharedProjectId = targetProject.sharedProjectId;
    activeSharedProjectChecklistId = sharedResourceId;
    localStorage.removeItem(WORKSPACE_STORAGE_KEY);
    localStorage.setItem("apartmentMovingActiveSharedProjectId", activeSharedProjectId);
    localStorage.setItem("apartmentMovingActiveSharedProjectChecklistId", activeSharedProjectChecklistId);
    await connectCloud(cloudUser);
  } else if (cloudUser) {
    await waitForCloudSave();
    await setDoc(doc(db, "users", cloudUser.uid, "checklist", record.id), {
      items: record.items,
      name: record.name,
      type: record.type,
      updatedAt: serverTimestamp(),
      schemaVersion: 1
    });

    personalChecklistEntries.push({
      id: record.id,
      name: record.name,
      type: record.type
    });
    closedTabIds.delete(checklistTabKey("personal", record.id));
    await savePersonalChecklistEntries(cloudUser);
    await saveClosedTabIds(cloudUser);

    addProjectResource(projectStore, targetProject.id, createProjectResource({
      type: PROJECT_RESOURCE_TYPES.CHECKLIST,
      sourceId: record.id,
      sourceKind: "personal",
      title: record.name
    }));
    activeProjectId = targetProject.id;
    await saveProjectIndex();

    activeWorkspaceId = null;
    activePersonalChecklistId = record.id;
    localStorage.removeItem(WORKSPACE_STORAGE_KEY);
    localStorage.setItem(ACTIVE_PERSONAL_CHECKLIST_KEY, record.id);
    await connectCloud(cloudUser);
  } else {
    localChecklistStore.checklists.push(record);
    addProjectResource(projectStore, targetProject.id, createProjectResource({
      type: PROJECT_RESOURCE_TYPES.CHECKLIST,
      sourceId: record.id,
      sourceKind: "personal",
      title: record.name
    }));
    activeProjectId = targetProject.id;
    await saveProjectIndex();
    localClosedIds.delete(checklistTabKey("personal", record.id));
    activeLocalChecklistId = record.id;
    localChecklistStore.activeId = record.id;
    localChecklistStore.closedIds = [...localClosedIds];
    data = record.items.map(normalizeItem);
    saveLocalChecklistStore(localChecklistStore);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    renderWorkspaceTabs();
    render();
  }
}


/** Copy a private project and its current checklist/notebook contents into a new shared project. */
async function shareProject(projectId) {
  if (!cloudUser || !cloudReady) return notify("Sign in and wait for cloud sync before sharing a project.");
  const sourceProject = projectStore.projects.find(project => project.id === projectId && !project.sharedProjectId);
  if (!sourceProject) return notify("Only a private project can be shared this way.");
  if (!window.confirm(`Share a complete copy of "${sourceProject.name}"? All checklists and notebooks in it, including item details, costs, notes, and notebook pages, will become accessible to everyone invited. The original project and its source data will remain unchanged.`)) return;

  try {
    await waitForCloudSave();
    await flushPendingNotebookSaves();
    const resources = [];
    for (const resource of sourceProject.resources || []) {
      let content = {};
      if (resource.type === PROJECT_RESOURCE_TYPES.CHECKLIST) {
        const reference = resource.sourceKind === "shared"
          ? checklistRef(db, resource.sourceId)
          : resource.sourceKind === "personal"
            ? doc(db, "users", cloudUser.uid, "checklist", resource.sourceId)
            : null;
        if (!reference) throw new Error("A checklist in this project could not be safely copied.");
        const snapshot = await getDoc(reference);
        if (!snapshot.exists() || snapshot.data()?.deleted === true) throw new Error(`Checklist "${resource.title || "Untitled"}" is unavailable. Nothing was shared.`);
        const saved = snapshot.data();
        content = { items: Array.isArray(saved.items) ? saved.items.map(item => ({ ...item })) : [], name: String(saved.name || resource.title || DEFAULT_CHECKLIST_NAME), type: saved.type || DEFAULT_CHECKLIST_TYPE };
      } else if (resource.type === PROJECT_RESOURCE_TYPES.NOTES) {
        if (resource.sourceKind !== "personal") throw new Error("A notebook in this project could not be safely copied.");
        const snapshot = await getDoc(projectNotebookRef(cloudUser.uid, resource.sourceId));
        const saved = snapshot.exists() ? snapshot.data() : loadLocalProjectNotebook(resource.sourceId, cloudUser.uid);
        if (!saved) throw new Error(`Notebook "${resource.title || "Untitled"}" is unavailable. Nothing was shared.`);
        content = normalizeProjectNotebook(saved, resource.sourceId);
      } else {
        throw new Error(`The "${resource.type}" feature does not yet have a safe sharing adapter. No project data was shared.`);
      }
      resources.push({ id: crypto.randomUUID(), toolType: resource.type, title: resource.title || content.name || content.title || resource.type, content });
    }

    const sharedId = await createSharedProject(db, cloudUser, sourceProject.name, resources);
    const remote = await loadSharedProject(db, sharedId);
    if (!remote) throw new Error("The new shared project could not be verified after creation.");
    const sharedProject = {
      id: sharedId, name: remote.name, createdAt: Date.now(), updatedAt: Date.now(), collapsed: false,
      sharedProjectId: sharedId, ownerUid: cloudUser.uid,
      resources: (remote.resources || []).map(resource => ({
        id: `${resource.resourceType}:project:${resource.id}`, type: resource.resourceType,
        sourceId: resource.id, sourceKind: "project",
        title: String(resource.title || resource.payload?.name || resource.id).slice(0, 120),
        order: Number.isInteger(resource.order) ? resource.order : 0, createdAt: Date.now()
      }))
    };
    sourceProject.collapsed = true;
    projectStore.projects.push(sharedProject);
    workspaceEntries = workspaceEntries.filter(entry => entry.id !== sharedId);
    workspaceEntries.push({ id: sharedId, name: sourceProject.name, type: "project" });
    await saveAccountIndex(cloudUser, { workspaces: workspaceEntries });
    activeProjectId = sharedId;
    activeSharedProjectChecklistId = sharedProject.resources.find(resource => resource.type === PROJECT_RESOURCE_TYPES.CHECKLIST)?.sourceId || null;
    activeSharedProjectId = activeSharedProjectChecklistId ? sharedId : null;
    activeWorkspaceId = null;
    localStorage.removeItem(WORKSPACE_STORAGE_KEY);
    if (activeSharedProjectId) localStorage.setItem("apartmentMovingActiveSharedProjectId", sharedId);
    else localStorage.removeItem("apartmentMovingActiveSharedProjectId");
    if (activeSharedProjectChecklistId) localStorage.setItem("apartmentMovingActiveSharedProjectChecklistId", activeSharedProjectChecklistId);
    else localStorage.removeItem("apartmentMovingActiveSharedProjectChecklistId");
    subscribeToSharedProject(sharedId, cloudUser.uid);
    await saveProjectIndex();
    renderWorkspaceTabs();
    if (activeSharedProjectId) await connectCloud(cloudUser);
    else { cloudReady = true; updateWorkspaceControls(); }
    notify(`"${sourceProject.name}" was shared as a new project. The original project and its source data were left unchanged.`);
  } catch (error) {
    notify("Could not share project: " + error.message);
  }
}

/** Create a project-wide invitation link using the existing single-use invite system. */
async function copyProjectInvitation(projectId) {
  if (!cloudUser) return notify("Sign in before inviting someone to a project.");
  if (!projectStore.projects.some(entry => entry.sharedProjectId === projectId)) return notify("That shared project is no longer available.");
  try {
    const token = await createInvite(db, cloudUser, projectId);
    const link = location.origin + location.pathname + "#join=" + token;
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(link);
      notify("Seven-day project invitation copied. Send it only to the intended person.");
    } else {
      prompt("Copy this seven-day project invitation and share it with the intended person:", link);
    }
  } catch (error) { notify("Could not create project invitation: " + error.message); }
}

/** Remove this account from a deleted or revoked shared project. */
async function removeSharedProjectFromAccount(projectId) {
  if (!cloudUser || sharedProjectRemovalsInProgress.has(projectId)) return;
  sharedProjectRemovalsInProgress.add(projectId);
  try {
    const membershipReference = memberRef(db, projectId, cloudUser.uid);
    const existingMembership = await getDoc(membershipReference);
    if (existingMembership.exists()) {
      await runTransaction(db, async transaction => {
        const membership = await transaction.get(membershipReference);
        if (!membership.exists()) return;
        const householdReference = doc(db, "households", projectId);
        const household = await transaction.get(householdReference);
        if (membership.data().role === "member" && household.exists() && Number.isInteger(household.data().memberCount)) {
          transaction.update(householdReference, { memberCount: Math.max(0, household.data().memberCount - 1) });
        }
        transaction.delete(membershipReference);
      });
    }

    const departingProject = projectStore.projects.find(entry => entry.sharedProjectId === projectId);
    const departingNotebookIds = (departingProject?.resources || [])
      .filter(resource => resource.type === PROJECT_RESOURCE_TYPES.NOTES)
      .map(resource => resource.sourceId);
    for (const notebookId of departingNotebookIds) {
      clearTimeout(notebookSaveTimers.get(notebookId));
      notebookSaveTimers.delete(notebookId);
      const pendingWrite = notebookWritePromises.get(notebookId);
      if (pendingWrite) await pendingWrite.catch(() => {});
      notebookWritePromises.delete(notebookId);
      const unsubscribe = notebookSubscriptions.get(notebookId);
      if (unsubscribe) unsubscribe();
      notebookSubscriptions.delete(notebookId);
      notebookCache.delete(notebookId);
      notebookBaseSnapshots.delete(notebookId);
      removeLocalProjectNotebook(notebookId);
      if (selectedNote?.notebookId === notebookId) selectedNote = null;
    }

    unsubscribeSharedProject(projectId);
    projectStore.projects = projectStore.projects.filter(entry => entry.sharedProjectId !== projectId);
    workspaceEntries = workspaceEntries.filter(entry => entry.id !== projectId);
    const wasSelectedProject = activeProjectId === projectId;
    const wasActiveSharedChecklist = activeSharedProjectId === projectId;
    if (wasActiveSharedChecklist) {
      activeSharedProjectId = null;
      activeSharedProjectChecklistId = null;
      localStorage.removeItem("apartmentMovingActiveSharedProjectId");
      localStorage.removeItem("apartmentMovingActiveSharedProjectChecklistId");
      if (cloudUnsubscribe) { cloudUnsubscribe(); cloudUnsubscribe = null; }
      cloudReady = false;
    }
    if (wasSelectedProject || wasActiveSharedChecklist) {
      activeProjectId = projectStore.projects.find(entry => !entry.sharedProjectId)?.id || projectStore.projects[0]?.id || null;
      projectStore.activeProjectId = activeProjectId;
    }
    await saveAccountIndex(cloudUser, { workspaces: workspaceEntries });
    await saveProjectIndex();
    if (wasActiveSharedChecklist) await connectCloud(cloudUser);
    else renderWorkspaceTabs();
  } finally {
    sharedProjectRemovalsInProgress.delete(projectId);
  }
}

/** Move a checklist reference between projects without changing its contents. */
async function moveChecklistToProject(kind, id) {
  const entry = getChecklistEntries().find(item => item.kind === kind && item.id === id);
  if (!entry) return;
  if (kind === "project") return notify("A checklist must stay inside its shared project.");

  const resource = createProjectResource({
    type: PROJECT_RESOURCE_TYPES.CHECKLIST,
    sourceId: id,
    sourceKind: kind,
    title: entry.name
  });
  const currentProject = findProjectForResource(projectStore, resource);
  const destinations = projectStore.projects.filter(project => project.id !== currentProject?.id && !project.sharedProjectId);
  if (!destinations.length) {
    return notify("Create another project before moving this checklist.");
  }

  const choices = destinations.map((project, index) => `${index + 1}. ${project.name}`).join("\n");
  const answer = prompt(`Move "${entry.name}" to which project?\n\n${choices}\n\nEnter a number:`, "1");
  if (answer === null) return;

  const selectedIndex = Number(answer) - 1;
  if (!Number.isInteger(selectedIndex) || selectedIndex < 0 || selectedIndex >= destinations.length) {
    return notify("That project selection was not valid.");
  }

  const destination = destinations[selectedIndex];
  addProjectResource(projectStore, destination.id, resource);
  if (activeProjectId === currentProject?.id) {
    activeProjectId = destination.id;
    destination.collapsed = false;
  }
  await saveProjectIndex();
  renderWorkspaceTabs();
  notify(`"${entry.name}" moved to "${destination.name}".`);
}

/** Create an additional checklist inside the selected project. */
async function createChecklistForProject(projectId) {
  const project = projectStore.projects.find(entry => entry.id === projectId);
  if (!project) return;

  const existingNames = (project.resources || [])
    .filter(resource => resource.type === PROJECT_RESOURCE_TYPES.CHECKLIST)
    .map(resource => ({ name: resource.title || "" }));
  const suggestedName = nextChecklistName(existingNames, DEFAULT_CHECKLIST_NAME);
  const enteredName = prompt(`Name this checklist in "${project.name}":`, suggestedName);
  if (enteredName === null) return;

  const name = enteredName.trim().slice(0, 60);
  if (!name) return notify("Enter a name for the checklist.");

  try {
    await createPersonalChecklist(name, project.id);
    notify(`"${name}" added to "${project.name}".`);
  } catch (error) {
    notify("Could not create checklist: " + error.message);
  }
}

/** Rename a private project locally or a shared project at its member-protected root. */
async function renameProject(projectId) {
  const project = projectStore.projects.find(entry => entry.id === projectId);
  if (!project) return;
  const enteredName = prompt("Rename project:", project.name);
  if (enteredName === null) return;
  const name = enteredName.trim().slice(0, 60);
  if (!name) return notify("Enter a project name.");
  if (project.sharedProjectId) {
    const reference = sharedProjectRef(db, project.sharedProjectId);
    const snapshot = await getDoc(reference);
    if (!snapshot.exists() || snapshot.data()?.deleted === true) return notify("This shared project is no longer available.");
    await setDoc(reference, { ...snapshot.data(), name, updatedAt: serverTimestamp() });
    workspaceEntries = workspaceEntries.map(entry => entry.id === project.sharedProjectId ? { ...entry, name } : entry);
    await saveAccountIndex(cloudUser, { workspaces: workspaceEntries });
  } else {
    project.name = name;
    project.updatedAt = Date.now();
    await saveProjectIndex();
  }
  renderWorkspaceTabs();
  notify("Project renamed.");
}

/** Delete a private project locally, leave a shared project, or delete it as its owner. */
async function deleteProject(projectId) {
  const project = projectStore.projects.find(entry => entry.id === projectId);
  if (!project) return;

  if (project.sharedProjectId) {
    const sharedId = project.sharedProjectId;
    const isOwner = project.ownerUid === cloudUser?.uid;
    if (!isOwner) {
      if (!confirm(`Leave "${project.name}"? You will lose access to its checklists, notebooks, and all other project resources. Other members will keep the project.`)) return;
      await removeSharedProjectFromAccount(sharedId);
      notify(`You left "${project.name}".`);
      return;
    }

    if (!confirm(`Permanently delete "${project.name}" for everyone? All project checklists, notebook pages, and other resources will be deleted for every member. This cannot be undone.`)) return;
    try {
      await waitForCloudSave();
      await flushPendingNotebookSaves();
      const projectReference = sharedProjectRef(db, sharedId);
      const currentProject = await getDoc(projectReference);
      if (!currentProject.exists() || currentProject.data()?.ownerUid !== cloudUser.uid) {
        throw new Error("Project ownership could not be verified. Nothing was deleted.");
      }
      if (currentProject.data()?.deleted !== true) {
        await setDoc(projectReference, {
          ...currentProject.data(), deleted: true, deletedAt: serverTimestamp(), updatedAt: serverTimestamp()
        });
      }
      // Closing the project first prevents members from creating or editing
      // resources while its owner removes the stored resource documents.
      const resourceSnapshot = await getDocs(sharedProjectResourcesRef(db, sharedId));
      for (let offset = 0; offset < resourceSnapshot.docs.length; offset += 400) {
        const batch = writeBatch(db);
        for (const resource of resourceSnapshot.docs.slice(offset, offset + 400)) batch.delete(resource.ref);
        await batch.commit();
      }
      const householdReference = doc(db, "households", sharedId);
      const membershipReference = memberRef(db, sharedId, cloudUser.uid);
      const compatibilityChecklistReference = checklistRef(db, sharedId);
      await runTransaction(db, async transaction => {
        const [projectSnapshot, household, membership, oldChecklist] = await Promise.all([
          transaction.get(projectReference), transaction.get(householdReference),
          transaction.get(membershipReference), transaction.get(compatibilityChecklistReference)
        ]);
        if (!projectSnapshot.exists() || projectSnapshot.data()?.ownerUid !== cloudUser.uid || projectSnapshot.data()?.deleted !== true) {
          throw new Error("Project ownership or deletion state could not be verified. Nothing else was deleted.");
        }
        if (!household.exists() || household.data().ownerUid !== cloudUser.uid || !membership.exists() || membership.data().role !== "owner") {
          throw new Error("Project ownership could not be verified. Nothing else was deleted.");
        }
        transaction.set(compatibilityChecklistReference, {
          items: [], name: "Deleted shared checklist", deleted: true, deletedAt: serverTimestamp(),
          updatedAt: serverTimestamp(), schemaVersion: 1
        });
        transaction.update(householdReference, {
          ownerUid: null, name: "Deleted shared checklist",
          memberCount: Math.max(0, (Number.isInteger(household.data().memberCount) ? household.data().memberCount : 1) - 1)
        });
        transaction.delete(membershipReference);
      });
      await removeSharedProjectFromAccount(sharedId);
      notify(`"${project.name}" was deleted for all project members.`);
    } catch (error) { notify("Could not delete the shared project: " + error.message); }
    return;
  }

  if (!confirm(`Delete the project "${project.name}"? Its checklists and notebooks will be moved to another project, not deleted.`)) return;
  const wasActiveProject = activeProjectId === projectId;
  const remaining = projectStore.projects.filter(entry => entry.id !== projectId);
  let privateDestinations = remaining.filter(entry => !entry.sharedProjectId);
  if (!privateDestinations.length) {
    const freshPrivateProject = createProjectRecord(DEFAULT_PROJECT_NAME);
    remaining.push(freshPrivateProject);
    privateDestinations = [freshPrivateProject];
  }
  const notebooksToMove = (project.resources || []).filter(resource => resource.type === PROJECT_RESOURCE_TYPES.NOTES).length;
  const destination = privateDestinations.find(candidate =>
    (candidate.resources || []).filter(resource => resource.type === PROJECT_RESOURCE_TYPES.NOTES).length + notebooksToMove <= MAX_NOTEBOOKS_PER_PROJECT
  );
  if (!destination) return notify("There is not enough notebook space in another private project. Move or delete some notebooks first.");
  if (wasActiveProject || !remaining.some(entry => entry.id === activeProjectId)) destination.collapsed = false;
  if (selectedNote?.projectId === projectId) selectedNote.projectId = destination.id;
  for (const resource of project.resources || []) {
    const alreadyThere = destination.resources.some(entry => entry.type === resource.type && entry.sourceId === resource.sourceId && entry.sourceKind === resource.sourceKind);
    if (!alreadyThere) destination.resources.push({ ...resource });
  }
  projectStore.projects = remaining;
  if (wasActiveProject || !remaining.some(entry => entry.id === activeProjectId)) activeProjectId = destination.id;
  projectStore.activeProjectId = activeProjectId;
  await saveProjectIndex();
  renderWorkspaceTabs();
  notify(`"${project.name}" deleted. Its contents remain in "${destination.name}".`);
}


/** Select a notebook and show its first page in the project sidebar. */
async function selectProjectNotebook(projectId, notebookId) {
  const project = projectStore.projects.find(entry => entry.id === projectId);
  const resource = notebookResource(project, notebookId);
  if (!project || !resource) return;

  if (selectedNote?.notebookId === notebookId) {
    selectedNote = null;
    expandedNotebookEditorId = null;
    expandedNotebookEditorLeft = null;
    renderWorkspaceTabs();
    return;
  }

  activeProjectId = projectId;
  projectStore.activeProjectId = projectId;
  project.collapsed = false;
  const notebook = await loadProjectNotebook(notebookId, resource.title);
  selectedNote = { projectId, notebookId, pageId: notebook.pages[0]?.id || null };
  expandedNotebookEditorId = null;
  expandedNotebookEditorLeft = null;
  await saveProjectIndex();
  renderWorkspaceTabs();
}

/** Open the full notebook hub; a notebook-level action starts on its first page. */
async function openProjectNotebook(projectId, notebookId) {
  const project = projectStore.projects.find(entry => entry.id === projectId);
  const resource = notebookResource(project, notebookId);
  if (!project || !resource) return;
  try {
    const notebook = await loadProjectNotebook(notebookId, resource.title);
    if (selectedNote?.notebookId === notebookId) {
      const editor = $("projectList")?.querySelector(".project-notes-editor");
      const saveState = editor?.querySelector("[data-note-save-state]");
      if (saveState) await flushNotebookSave(notebookId, saveState);
    }
    const firstPage = notebook.pages[0];
    if (!firstPage) throw new Error("This notebook has no available pages.");
    location.href = makeNotePageUrl(projectId, notebookId, firstPage.id, Boolean(project.sharedProjectId));
  } catch (error) {
    notify("Could not open notebook: " + error.message);
  }
}

/** Change the page displayed by the sidebar editor. */
async function selectNotebookPage(projectId, notebookId, pageId) {
  const project = projectStore.projects.find(entry => entry.id === projectId);
  const resource = notebookResource(project, notebookId);
  if (!project || !resource) return;
  const notebook = await loadProjectNotebook(notebookId, resource.title);
  if (!notebook.pages.some(page => page.id === pageId)) return;
  selectedNote = { projectId, notebookId, pageId };
  expandedNotebookEditorId = null;
  expandedNotebookEditorLeft = null;
  activeProjectId = projectId;
  project.collapsed = false;
  renderWorkspaceTabs();
}

/** Create a notebook, subject to the three-notebooks-per-project limit. */
async function createNotebookForProject(projectId) {
  const project = projectStore.projects.find(entry => entry.id === projectId);
  if (!project) return;
  const existingCount = (project.resources || []).filter(resource => resource.type === PROJECT_RESOURCE_TYPES.NOTES).length;
  if (existingCount >= MAX_NOTEBOOKS_PER_PROJECT) {
    return notify("Each project can have up to three notebooks.");
  }

  const enteredName = prompt("Name this notebook:", `Notebook ${existingCount + 1}`);
  if (enteredName === null) return;
  const title = enteredName.trim().slice(0, 80);
  if (!title) return notify("Enter a notebook name.");

  const notebook = createProjectNotebook(title);
  notebookCache.set(notebook.id, notebook);
  if (project.sharedProjectId) notebookBaseSnapshots.set(notebook.id, null);
  saveLocalProjectNotebook(notebook, cloudUser?.uid || null);
  addProjectResource(projectStore, projectId, createProjectResource({
    type: PROJECT_RESOURCE_TYPES.NOTES,
    sourceId: notebook.id,
    sourceKind: project.sharedProjectId ? "project" : "personal",
    title: notebook.title
  }));
  activeProjectId = projectId;
  selectedNote = { projectId, notebookId: notebook.id, pageId: notebook.pages[0].id };
  try {
    await saveProjectNotebook(notebook.id);
    await saveProjectIndex();
    renderWorkspaceTabs();
  } catch (error) {
    notify("Could not create notebook: " + error.message);
  }
}

/** Add a page to a notebook, subject to the ten-page limit. */
async function addNotebookPage(notebookId) {
  const notebook = await loadProjectNotebook(notebookId);
  if (notebook.pages.length >= MAX_PAGES_PER_NOTEBOOK) {
    return notify("Each notebook can have up to ten pages.");
  }
  const page = {
    id: crypto.randomUUID(),
    title: `Page ${notebook.pages.length + 1}`,
    content: "",
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  notebook.pages.push(page);
  selectedNote = { projectId: selectedNote?.projectId, notebookId, pageId: page.id };
  await saveProjectNotebook(notebookId);
  renderWorkspaceTabs();
}

/** Keep at least one page in each notebook so it can always be opened. */
async function deleteNotebookPage(notebookId, pageId) {
  const notebook = await loadProjectNotebook(notebookId);
  if (notebook.pages.length <= 1) {
    return notify("A notebook must keep at least one page. Delete the notebook to remove it entirely.");
  }
  const page = notebook.pages.find(entry => entry.id === pageId);
  if (!page || !confirm(`Delete the page "${page.title}"?`)) return;
  notebook.pages = notebook.pages.filter(entry => entry.id !== pageId);
  if (selectedNote?.notebookId === notebookId && selectedNote.pageId === pageId) {
    selectedNote.pageId = notebook.pages[0].id;
  }
  await saveProjectNotebook(notebookId);
  renderWorkspaceTabs();
}

async function renameProjectNotebook(projectId, notebookId) {
  const project = projectStore.projects.find(entry => entry.id === projectId);
  const resource = notebookResource(project, notebookId);
  if (!project || !resource) return;
  const notebook = await loadProjectNotebook(notebookId, resource.title);
  const enteredName = prompt("Rename notebook:", notebook.title);
  if (enteredName === null) return;
  const title = enteredName.trim().slice(0, 80);
  if (!title) return notify("Enter a notebook name.");
  notebook.title = title;
  notebook.updatedAt = Date.now();
  resource.title = title;
  await saveProjectNotebook(notebookId);
  await saveProjectIndex();
  renderWorkspaceTabs();
}

async function moveProjectNotebook(projectId, notebookId) {
  const source = projectStore.projects.find(entry => entry.id === projectId);
  const resource = notebookResource(source, notebookId);
  if (!source || !resource) return;
  if (source.sharedProjectId) return notify("A notebook must stay inside its shared project.");
  const destinations = projectStore.projects.filter(project =>
    !project.sharedProjectId && project.id !== projectId &&
    (project.resources || []).filter(entry => entry.type === PROJECT_RESOURCE_TYPES.NOTES).length < MAX_NOTEBOOKS_PER_PROJECT
  );
  if (!destinations.length) return notify("There is no other project with room for another notebook.");
  const choices = destinations.map((project, index) => `${index + 1}. ${project.name}`).join("\n");
  const answer = prompt(`Move "${resource.title || "Notebook"}" to which project?\n\n${choices}\n\nEnter a number:`, "1");
  if (answer === null) return;
  const selectedIndex = Number(answer) - 1;
  if (!Number.isInteger(selectedIndex) || selectedIndex < 0 || selectedIndex >= destinations.length) {
    return notify("That project selection was not valid.");
  }
  const destination = destinations[selectedIndex];
  addProjectResource(projectStore, destination.id, resource);
  if (selectedNote?.notebookId === notebookId) {
    selectedNote.projectId = destination.id;
    activeProjectId = destination.id;
  }
  destination.collapsed = false;
  await saveProjectIndex();
  renderWorkspaceTabs();
  notify(`Notebook moved to "${destination.name}".`);
}

async function deleteProjectNotebook(projectId, notebookId) {
  const project = projectStore.projects.find(entry => entry.id === projectId);
  const resource = notebookResource(project, notebookId);
  if (!project || !resource) return;
  if (!confirm(`Permanently delete the notebook "${resource.title || "Notebook"}" and all of its pages?`)) return;
  clearTimeout(notebookSaveTimers.get(notebookId));
  notebookSaveTimers.delete(notebookId);
  const unsubscribe = notebookSubscriptions.get(notebookId);
  if (unsubscribe) unsubscribe();
  notebookSubscriptions.delete(notebookId);
  // Let any already-started save finish before deleting the cloud document,
  // so a late write cannot recreate a notebook after the user deletes it.
  const pendingWrite = notebookWritePromises.get(notebookId);
  if (pendingWrite) await pendingWrite.catch(() => {});
  notebookWritePromises.delete(notebookId);
  notebookCache.delete(notebookId);
  notebookBaseSnapshots.delete(notebookId);
  removeLocalProjectNotebook(notebookId);
  removeProjectResource(projectStore, {
    type: PROJECT_RESOURCE_TYPES.NOTES,
    sourceId: notebookId,
    sourceKind: project.sharedProjectId ? "project" : "personal"
  });
  if (cloudUser && project.sharedProjectId) {
    const reference = sharedProjectResourceRef(db, project.sharedProjectId, notebookId);
    const snapshot = await getDoc(reference);
    if (snapshot.exists() && snapshot.data()?.deleted !== true) {
      await setDoc(reference, { ...snapshot.data(), deleted: true, deletedAt: serverTimestamp(), updatedAt: serverTimestamp() });
    }
  } else if (cloudUser) {
    await deleteDoc(projectNotebookRef(cloudUser.uid, notebookId));
  }
  if (selectedNote?.notebookId === notebookId) selectedNote = null;
  await saveProjectIndex();
  renderWorkspaceTabs();
}


/** Remove a globally deleted shared checklist from this account's private tab index. */
async function removeSharedChecklistFromAccount(id) {
  if (sharedChecklistRemovalsInProgress.has(id)) return;
  sharedChecklistRemovalsInProgress.add(id);
  try {
    workspaceEntries = workspaceEntries.filter(item => item.id !== id);
    closedTabIds.delete(checklistTabKey("shared", id));
    removeProjectResource(projectStore, {
      type: PROJECT_RESOURCE_TYPES.CHECKLIST,
      sourceId: id,
      sourceKind: "shared"
    });
    await Promise.all([
      saveAccountIndex(cloudUser, { workspaces: workspaceEntries }),
      saveClosedTabIds(cloudUser),
      saveProjectIndex()
    ]);

    if (activeWorkspaceId === id) {
      // Let any in-flight save finish against the shared document before
      // changing the active workspace, so it cannot be redirected to personal data.
      await waitForCloudSave();
      if (activeWorkspaceId !== id) return;
      if (cloudWriteTimer) {
        clearTimeout(cloudWriteTimer);
        cloudWriteTimer = null;
      }
      cloudReady = false;
      activeWorkspaceId = null;
      localStorage.removeItem(WORKSPACE_STORAGE_KEY);
      if (cloudUnsubscribe) {
        cloudUnsubscribe();
        cloudUnsubscribe = null;
      }
      await connectCloud(cloudUser);
    } else {
      renderWorkspaceTabs();
    }
  } finally {
    sharedChecklistRemovalsInProgress.delete(id);
  }
}

/** Remove a personal checklist permanently or remove a shared tab from this account. */
async function permanentlyDeleteChecklist(kind, id) {
  const entry = getChecklistEntries().find(item => item.kind === kind && item.id === id);
  if (!entry) return;

  if (kind === "project") {
    const project = projectStore.projects.find(entry => entry.sharedProjectId === getChecklistEntries().find(item => item.kind === "project" && item.id === id)?.projectId);
    if (!project || !cloudUser) return;
    if (!confirm(`Delete "${entry.name}" from "${project.name}" for every project member? This cannot be undone.`)) return;
    await waitForCloudSave();
    const checklistReference = sharedProjectResourceRef(db, project.sharedProjectId, id);
    const checklistSnapshot = await getDoc(checklistReference);
    if (!checklistSnapshot.exists() || checklistSnapshot.data()?.deleted === true) {
      return notify("This checklist has already been removed from the shared project.");
    }
    await setDoc(checklistReference, { ...checklistSnapshot.data(), deleted: true, deletedAt: serverTimestamp(), updatedAt: serverTimestamp() });
    project.resources = project.resources.filter(resource => !(resource.type === PROJECT_RESOURCE_TYPES.CHECKLIST && resource.sourceId === id));
    closedTabIds.delete(checklistTabKey("project", id));
    await saveClosedTabIds(cloudUser);
    const wasActive = activeSharedProjectId === project.sharedProjectId && activeSharedProjectChecklistId === id;
    if (wasActive) {
      if (cloudUnsubscribe) { cloudUnsubscribe(); cloudUnsubscribe = null; }
      const nextChecklist = project.resources.find(resource => resource.type === PROJECT_RESOURCE_TYPES.CHECKLIST);
      activeSharedProjectChecklistId = nextChecklist?.sourceId || null;
      if (activeSharedProjectChecklistId) {
        localStorage.setItem("apartmentMovingActiveSharedProjectChecklistId", activeSharedProjectChecklistId);
      } else {
        activeSharedProjectId = null;
        localStorage.removeItem("apartmentMovingActiveSharedProjectChecklistId");
        localStorage.removeItem("apartmentMovingActiveSharedProjectId");
      }
      cloudReady = false;
      await connectCloud(cloudUser);
    } else {
      renderWorkspaceTabs();
    }
    notify(`"${entry.name}" was deleted from the shared project.`);
    return;
  }

  if (kind === "shared") {
    const confirmed = window.confirm(
      `Permanently delete "${entry.name}" for everyone? All household members will lose access to this shared checklist and its contents. This cannot be undone.`
    );
    if (!confirmed) return;

    await waitForCloudSave();
    // Keep a tombstone instead of removing the document. This prevents another
    // signed-in device from mistaking a missing shared document for a new one.
    sharedChecklistRemovalsInProgress.add(id);
    try {
      await setDoc(checklistRef(db, id), {
        name: entry.name,
        type: entry.type || DEFAULT_CHECKLIST_TYPE,
        deleted: true,
        deletedAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
        schemaVersion: 1
      });
    } finally {
      sharedChecklistRemovalsInProgress.delete(id);
    }

    await removeSharedChecklistFromAccount(id);
    notify("Shared checklist permanently deleted for everyone.");
    return;
  }

  const confirmed = window.confirm(
    `Permanently delete "${entry.name}" and all of its items? This cannot be undone.`
  );
  if (!confirmed) return;

  const wasActive = cloudUser
    ? !activeWorkspaceId && !activeSharedProjectId && activePersonalChecklistId === id
    : activeLocalChecklistId === id;

  if (cloudUser) {
    await waitForCloudSave();
    await deleteDoc(doc(db, "users", cloudUser.uid, "checklist", id));
    personalChecklistEntries = personalChecklistEntries.filter(item => item.id !== id);
    closedTabIds.delete(checklistTabKey("personal", id));
    removeProjectResource(projectStore, {
      type: PROJECT_RESOURCE_TYPES.CHECKLIST,
      sourceId: id,
      sourceKind: "personal"
    });
    await savePersonalChecklistEntries(cloudUser);
    await saveClosedTabIds(cloudUser);
    await saveProjectIndex();

    if (wasActive) {
      const remaining = getChecklistEntries();
      const fallback = remaining.find(item => !item.closed) ||
        remaining.find(item => item.kind === "personal") || remaining[0];
      if (fallback) {
        if (fallback.closed) await reopenChecklist(fallback.kind, fallback.id);
        else await switchChecklist(fallback.kind, fallback.id);
      } else {
        await createPersonalChecklist(DEFAULT_CHECKLIST_NAME);
      }
    } else {
      renderWorkspaceTabs();
    }
  } else {
    localChecklistStore.checklists = localChecklistStore.checklists.filter(item => item.id !== id);
    removeProjectResource(projectStore, {
      type: PROJECT_RESOURCE_TYPES.CHECKLIST,
      sourceId: id,
      sourceKind: "personal"
    });
    await saveProjectIndex();
    localClosedIds.delete(checklistTabKey("personal", id));
    localChecklistStore.closedIds = [...localClosedIds];

    if (wasActive) {
      const remaining = getChecklistEntries();
      const fallback = remaining.find(item => !item.closed) ||
        remaining.find(item => item.kind === "personal") || remaining[0];
      if (fallback) {
        localClosedIds.delete(checklistTabKey(fallback.kind, fallback.id));
        localChecklistStore.closedIds = [...localClosedIds];
        activeLocalChecklistId = fallback.id;
        localChecklistStore.activeId = fallback.id;
        data = fallback.items.map(normalizeItem);
      } else {
        const fresh = createChecklistRecord(DEFAULT_CHECKLIST_NAME);
        localChecklistStore.checklists.push(fresh);
        const targetProject = projectStore.projects.find(project => project.id === activeProjectId) ||
          projectStore.projects[0];
        addProjectResource(projectStore, targetProject.id, createProjectResource({
          type: PROJECT_RESOURCE_TYPES.CHECKLIST,
          sourceId: fresh.id,
          sourceKind: "personal",
          title: fresh.name
        }));
        activeLocalChecklistId = fresh.id;
        localChecklistStore.activeId = fresh.id;
        data = fresh.items.map(normalizeItem);
      }

      selectProjectForChecklist("personal", activeLocalChecklistId);
      await saveProjectIndex();
    }

    saveLocalChecklistStore(localChecklistStore);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    renderWorkspaceTabs();
    render();
  }

  notify("Checklist permanently deleted.");
}

/** Return the Firestore document belonging to the active personal or shared checklist. */

function cloudDocument() {
  if (activeSharedProjectId && activeSharedProjectChecklistId) {
    return sharedProjectResourceRef(db, activeSharedProjectId, activeSharedProjectChecklistId);
  }
  return activeWorkspaceId
    ? checklistRef(db, activeWorkspaceId)
    : doc(db, "users", cloudUser.uid, "checklist", activePersonalChecklistId || "current");
}

/** Update the account panel with a heading, explanation, and short state label. */
function friendlyAuthMessage(error) {
  const messages = {
    "auth/invalid-email": "Enter a valid email address.",
    "auth/weak-password": "Choose a stronger password with at least eight characters.",
    "auth/invalid-credential": "The email address or password could not be verified.",
    "auth/user-not-found": "The email address or password could not be verified.",
    "auth/wrong-password": "The email address or password could not be verified.",
    "auth/email-already-in-use": "An account could not be created with those details. Try signing in or resetting your password instead.",
    "auth/credential-already-in-use": "That Google account is already connected to another checklist account. No data was merged.",
    "auth/popup-closed-by-user": "The Google window was closed before sign-in finished.",
    "auth/popup-blocked": "Your browser blocked the Google window. Allow pop-ups for this site and try again.",
    "auth/unauthorized-domain": "This website domain is not authorized for Google sign-in.",
    "auth/network-request-failed": "A network error interrupted the request. Check your connection and try again."
  };
  return messages[error?.code] || "The sign-in or account request could not be completed. Check your details and try again.";
}

function setCloudStatus(heading, message, state) {
  $("cloudHeading").textContent = heading;
  $("cloudMessage").textContent = message;
  $("syncState").textContent = state;
}

function setAuthControls(signedIn) {
  const accountButton = $("accountButton");
  if (accountButton) {
    accountButton.textContent = signedIn ? "My account" : "Sign in";
    accountButton.onclick = async () => {
      if (!signedIn) {
        $("authDialog").showModal();
        return;
      }

      // Do not navigate away while a debounced cloud save is still pending.
      await waitForCloudSave();
      if (cloudSaveError && !window.confirm(
        "Your latest changes could not be confirmed as synced. They remain in this browser, but may not be saved to your account. Open account settings anyway?"
      )) return;
      location.href = "./account.html";
    };
  }
  $("authEmail").classList.toggle("hidden", signedIn);
  $("authPassword").classList.toggle("hidden", signedIn);
  $("signInBtn").classList.toggle("hidden", signedIn);
  $("googleSignInBtn").classList.toggle("hidden", signedIn);
  $("workspaceTools").classList.toggle("hidden", !signedIn);
  $("signOutBtn").classList.add("hidden");
  updateWorkspaceControls();
}

/**
 * Apply a remote checklist only when the user is not interacting with a field.
 *
 * Replacing the list while an input is focused can interrupt typing or change
 * the selection. In that case the latest remote version is held until focus
 * leaves the controls and any pending local write has completed.
 */
function applyPendingCloudItems() {
  if (!pendingCloudItems || cloudWriteInFlight || cloudWriteTimer) return;

  const activeElement = document.activeElement;
  const dialog = $("dlg");
  const isEditingControl = activeElement &&
    activeElement.matches("input, select, textarea, button");

  if (isEditingControl || (dialog && dialog.open)) return;

  const nextItems = pendingCloudItems;
  pendingCloudItems = null;
  baseCloudItems = nextItems.map(item => ({ ...item }));

  if (JSON.stringify(nextItems) === JSON.stringify(data)) return;

  applyingCloud = true;
  data = nextItems;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  render();
  applyingCloud = false;

  setCloudStatus(
    "Cloud sync is on",
    "A change from your other device has been received.",
    "Up to date"
  );
}

/** Start listening to and synchronizing the signed-in user's checklist. */
async function connectCloud(user) {
  cloudUser = user;
  cloudReady = false;

  if (cloudUnsubscribe) {
    cloudUnsubscribe();
    cloudUnsubscribe = null;
  }
  pendingCloudItems = null;
  baseCloudItems = null;

  setAuthControls(true);
  setCloudStatus(
    "Signed in · connecting…",
    "Checking for your saved cloud checklist.",
    "Connecting…"
  );

  try {
    if (activeSharedProjectId) {
      const [membership, projectSnapshot] = await Promise.all([
        getDoc(memberRef(db, activeSharedProjectId, user.uid)),
        getDoc(sharedProjectRef(db, activeSharedProjectId))
      ]);
      if (!membership.exists() || !projectSnapshot.exists() || projectSnapshot.data()?.deleted === true) {
        await removeSharedProjectFromAccount(activeSharedProjectId);
        return;
      }
    }
    if (activeWorkspaceId) {
      const membership = await getDoc(memberRef(db, activeWorkspaceId, user.uid));
      if (!membership.exists()) { activeWorkspaceId = null; localStorage.removeItem(WORKSPACE_STORAGE_KEY); }
    }
    await loadWorkspaceEntries(user);
    updateWorkspaceControls();
    const reference = cloudDocument();
    const firstSnapshot = await getDoc(reference);
    const projectChecklist = Boolean(activeSharedProjectId && activeSharedProjectChecklistId);

    if (activeWorkspaceId && (!firstSnapshot.exists() || firstSnapshot.data()?.deleted === true)) {
      const deletedId = activeWorkspaceId;
      await removeSharedChecklistFromAccount(deletedId);
      return;
    }
    if (projectChecklist && (!firstSnapshot.exists() || firstSnapshot.data()?.deleted === true || firstSnapshot.data()?.resourceType !== "checklist")) {
      throw new Error("This checklist resource is no longer available in the shared project.");
    }

    if (!firstSnapshot.exists()) {
      if (projectChecklist) throw new Error("The shared project checklist could not be found. It was not recreated.");
      await setDoc(reference, {
        items: data,
        name: activeWorkspaceId
          ? (workspaceEntries.find(entry => entry.id === activeWorkspaceId)?.name || "Shared checklist")
          : (personalChecklistEntries.find(entry => entry.id === activePersonalChecklistId)?.name || DEFAULT_CHECKLIST_NAME),
        type: DEFAULT_CHECKLIST_TYPE, updatedAt: serverTimestamp(), schemaVersion: 1
      });
      baseCloudItems = data.map(item => ({ ...item }));
      cloudReady = true;
      setCloudStatus(activeWorkspaceId ? "Legacy shared checklist is ready" : "Cloud sync is on", activeWorkspaceId ? "This older shared checklist remains available." : "Your personal cloud checklist is ready.", "Synced");
    } else {
      const savedRecord = firstSnapshot.data();
      const remoteItems = projectChecklist ? savedRecord.payload?.items : savedRecord.items;
      if (Array.isArray(remoteItems)) {
        applyingCloud = true;
        data = remoteItems.map(normalizeItem);
        baseCloudItems = data.map(item => ({ ...item }));
        localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
        render();
        applyingCloud = false;
      }
      cloudReady = true;
      setCloudStatus(projectChecklist ? "Shared project is synced" : "Cloud sync is on",
        projectChecklist ? "Checklist changes are shared with every member of this project." : "Your checklist is loaded and will update across signed-in devices.", "Synced");
    }

    cloudUnsubscribe = onSnapshot(
      reference,
      snapshot => {
        if (activeWorkspaceId && (!snapshot.exists() || snapshot.data()?.deleted === true)) {
          void removeSharedChecklistFromAccount(activeWorkspaceId);
          return;
        }
        if (activeSharedProjectId && (!snapshot.exists() || snapshot.data()?.deleted === true)) {
          notify("This checklist was removed from the shared project.");
          const project = projectStore.projects.find(entry => entry.sharedProjectId === activeSharedProjectId);
          const nextChecklist = project?.resources.find(resource => resource.type === PROJECT_RESOURCE_TYPES.CHECKLIST && resource.sourceId !== activeSharedProjectChecklistId);
          if (nextChecklist) {
            void switchChecklist("project", nextChecklist.sourceId, activeSharedProjectId);
          } else {
            activeSharedProjectChecklistId = null;
            activeSharedProjectId = null;
            localStorage.removeItem("apartmentMovingActiveSharedProjectChecklistId");
            localStorage.removeItem("apartmentMovingActiveSharedProjectId");
            cloudReady = false;
            void connectCloud(cloudUser);
          }
          return;
        }
        if (!snapshot.exists()) return;

        const savedRecord = snapshot.data();
        const remoteItems = activeSharedProjectId ? savedRecord.payload?.items : savedRecord.items;
        if (!Array.isArray(remoteItems)) return;

        const normalizedRemote = remoteItems.map(normalizeItem);
        const remoteJson = JSON.stringify(normalizedRemote);
        const localJson = JSON.stringify(data);

        // Firestore may omit defaults or return properties in another order.
        // Compare normalized records so an acknowledged copy of our own write
        // does not cause an unnecessary full-page rerender.
        if (remoteJson !== localJson && !snapshot.metadata.hasPendingWrites) {
          pendingCloudItems = normalizedRemote;
          applyPendingCloudItems();
        } else if (!snapshot.metadata.hasPendingWrites) {
          baseCloudItems = normalizedRemote.map(item => ({ ...item }));
        }
      },
      error => {
        setCloudStatus("Cloud sync error", error.message, "Not syncing");
      }
    );
  } catch (error) {
    cloudReady = false;
    setCloudStatus("Could not connect to cloud", error.message, "Not syncing");
  }
}

/** Finish any queued write before changing which cloud document is active. */
async function waitForCloudSave() {
  while (cloudWriteTimer || cloudWriteInFlight) {
    await new Promise(resolve => setTimeout(resolve, 60));
  }
}

/** Debounce local edits before writing the latest complete checklist to Firestore. */
function queueCloudSave() {
  if (PREVIEW_MODE || !cloudUser || !cloudReady || applyingCloud || cloudSignOutInProgress) return;

  clearTimeout(cloudWriteTimer);
  setCloudStatus(
    "Cloud sync is on",
    "Saving your latest changes…",
    "Syncing…"
  );

  cloudWriteTimer = setTimeout(async () => {
    cloudWriteTimer = null;

    try {
      cloudWriteInFlight = true;

      if (activeWorkspaceId || (activeSharedProjectId && activeSharedProjectChecklistId)) {
        // Merge simultaneous edits before writing either legacy shared checklist
        // records or a checklist resource contained in a shared project.
        const mergedItems = await runTransaction(db, async transaction => {
          const latest = await transaction.get(cloudDocument());
          if (activeSharedProjectId && (!latest.exists() || latest.data()?.deleted === true || latest.data()?.resourceType !== "checklist")) {
            throw new Error("This checklist is no longer available in the shared project.");
          }
          if (!activeSharedProjectId && latest.exists() && latest.data().deleted === true) {
            throw new Error("This shared checklist has been deleted by a household member.");
          }
          const remoteItems = activeSharedProjectId
            ? (Array.isArray(latest.data().payload?.items) ? latest.data().payload.items.map(normalizeItem) : [])
            : (latest.exists() && Array.isArray(latest.data().items) ? latest.data().items.map(normalizeItem) : []);
          const merged = mergeItems(baseCloudItems || [], data, remoteItems);
          if (activeSharedProjectId) {
            const payload = latest.data().payload && typeof latest.data().payload === "object" ? latest.data().payload : {};
            transaction.set(cloudDocument(), {
              resourceType: "checklist",
              title: String(latest.data().title || payload.name || "Checklist").slice(0, 120),
              order: Number.isInteger(latest.data().order) ? latest.data().order : 0,
              payload: { ...payload, items: merged },
              updatedAt: serverTimestamp(), schemaVersion: 1
            });
          } else {
            transaction.set(cloudDocument(), {
              items: merged,
              name: workspaceEntries.find(entry => entry.id === activeWorkspaceId)?.name || "Shared checklist",
              type: DEFAULT_CHECKLIST_TYPE, updatedAt: serverTimestamp(), schemaVersion: 1
            });
          }
          return merged;
        });
        baseCloudItems = mergedItems.map(item => ({ ...item }));
        if (JSON.stringify(mergedItems) !== JSON.stringify(data)) {
          data = mergedItems;
          localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
          render();
        }
      } else {
        await setDoc(cloudDocument(), {
          items: data,
          name: activeWorkspaceId
            ? (workspaceEntries.find(entry => entry.id === activeWorkspaceId)?.name || "Shared checklist")
            : (personalChecklistEntries.find(entry => entry.id === activePersonalChecklistId)?.name || DEFAULT_CHECKLIST_NAME),
          type: DEFAULT_CHECKLIST_TYPE,
          updatedAt: serverTimestamp(),
          schemaVersion: 1
        });
        baseCloudItems = data.map(item => ({ ...item }));
      }
      pendingCloudItems = null;

      cloudSaveError = null;
      setCloudStatus(activeSharedProjectId && activeSharedProjectChecklistId ? "Shared project is synced" : activeWorkspaceId ? "Legacy shared checklist is synced" : "Cloud sync is on",
        activeSharedProjectId && activeSharedProjectChecklistId ? "Your changes are saved and visible to every project member." : activeWorkspaceId ? "Your changes are shared with household members." : "Your changes are saved and available on your other devices.", "Synced");
    } catch (error) {
      cloudSaveError = error;
      setCloudStatus(
        "Cloud save failed",
        error.message,
        "Not synced — export a backup"
      );
    } finally {
      cloudWriteInFlight = false;
      applyPendingCloudItems();
    }
  }, 450);
}

// -----------------------------------------------------------------------------
// Local persistence, notifications, and status styling
// -----------------------------------------------------------------------------

/** Save the current list locally and schedule a cloud write when signed in. */
function save() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));

    // Browser-only users keep every checklist in the local collection. Signed-in
    // users keep the active list as a local recovery copy while Firestore syncs it.
    if (!cloudUser) {
      const activeEntry = localChecklistStore.checklists.find(
        entry => entry.id === activeLocalChecklistId
      );
      if (activeEntry) activeEntry.items = data.map(item => ({ ...item }));
      localChecklistStore.activeId = activeLocalChecklistId;
      localChecklistStore.closedIds = [...localClosedIds];
      saveLocalChecklistStore(localChecklistStore);
    }

    queueCloudSave();
  } catch (error) {
    notify("Could not save in this browser. Export a backup to protect your changes.");
  }
}

/** Display a temporary confirmation message at the bottom of the page. */
function notify(message) {
  const toast = $("toast");
  toast.textContent = message;
  toast.classList.remove("hidden");

  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.add("hidden"), 2400);
}

/** Persist the currently selected grouping mode and collapsed group keys. */
function saveCurrentGroupPreferences() {
  persistGroupPreferences(STORAGE_KEY, groupByMode, collapsedGroups);
}

/** Present legacy roommate status values in neutral household language. */
function displayStatusLabel(status) {
  if (status === "Roommate has it / provided") return "Household has it / provided";
  if (status === "Confirm with roommate") return "Confirm with household";
  return status;
}

/** Map each status to the color family used by its status dropdown. */
function statusClass(status) {
  if ([
    "Have it / bringing",
    "Roommate has it / provided",
    "Done / arranged",
    "Packed",
    "Not bringing"
  ].includes(status)) {
    return "owned";
  }

  if (status === "Need to buy") return "buy";

  if ([
    "Need to prepare",
    "Need to decide",
    "In progress"
  ].includes(status)) {
    return "ready";
  }

  return "check";
}

// -----------------------------------------------------------------------------
// Dashboard and checklist rendering
// -----------------------------------------------------------------------------

/** Populate status filters and restore the user's saved grouping preferences. */
function setup() {
  // Keep a genuine blank option so starter items do not assume a status.
  $("istat").innerHTML = '<option value="">Not set</option>' +
    STATUSES.map(status => `<option value="${escapeHtml(status)}">${escapeHtml(displayStatusLabel(status))}</option>`).join("");

  $("statusFilter").innerHTML =
    '<option value="">All statuses</option>' +
    STATUSES.map(status =>
      `<option value="${escapeHtml(status)}">${escapeHtml(displayStatusLabel(status))}</option>`
    ).join("");

  $("groupBy").value = groupByMode;
}

/** Refresh the summary counters, progress bar, and live cost totals. */
function refreshProgress() {
  const totalCount = data.length;
  const haveCount = data.filter(item => item.status === "Have it / bringing").length;
  const buyCount = data.filter(item => item.status === "Need to buy").length;

  const confirmCount = data.filter(item => [
    "Confirm with roommate",
    "Need to check apartment",
    "Need to check",
    "Need to confirm"
  ].includes(item.status)).length;

  const decisionCount = data.filter(item => [
    "Need to decide",
    "Need to prepare"
  ].includes(item.status)).length;

  const resolvedCount = data.filter(item => isResolvedStatus(item.status)).length;

  $("total").textContent = totalCount;
  $("have").textContent = haveCount;
  $("buy").textContent = buyCount;
  $("confirm").textContent = confirmCount;
  $("decide").textContent = decisionCount;
  $("resolved").textContent = resolvedCount;

  updateCostSummary(data, $);

  const percentage = totalCount
    ? Math.round(resolvedCount / totalCount * 100)
    : 0;

  $("pct").textContent = `${percentage}%`;
  $("fill").style.width = `${percentage}%`;
  $("done").textContent =
    `Resolved: ${resolvedCount} of ${totalCount} items (bringing, provided, arranged or intentionally not bringing)`;
}

/** Return the HTML for one checklist row. */
function renderItem(item, canReorder, firstInCategory, lastInCategory) {
  const reorderTools = canReorder
    ? `
      <div class="reorder-tools">
        <button
          type="button"
          class="drag-handle"
          title="Drag this item up or down within its category."
          aria-label="Drag ${escapeHtml(item.name)} to reorder"
        ><span aria-hidden="true">⠿</span></button>
        <div class="move-buttons" role="group" aria-label="Move ${escapeHtml(item.name)} within its category">
          <button
            type="button"
            class="mini"
            data-move-item="${escapeHtml(item.id)}"
            data-move-direction="up"
            aria-label="Move ${escapeHtml(item.name)} up"
            title="Move up within this category"
            ${firstInCategory ? "disabled" : ""}
          >↑</button>
          <button
            type="button"
            class="mini"
            data-move-item="${escapeHtml(item.id)}"
            data-move-direction="down"
            aria-label="Move ${escapeHtml(item.name)} down"
            title="Move down within this category"
            ${lastInCategory ? "disabled" : ""}
          >↓</button>
        </div>
      </div>
    `
    : '<span class="drag-placeholder" aria-hidden="true"></span>';

  const suggestionLabel = item.suggested
    ? '<span class="suggest">Suggestion</span>'
    : "";

  const itemDetails = [
    escapeHtml(item.priority),
    item.qty ? `Qty: ${escapeHtml(item.qty)}` : ""
  ].filter(Boolean).join(" · ");

  const notes = item.notes ? `<br>${escapeHtml(item.notes)}` : "";
  const costValue = item.cost !== "" && item.cost !== undefined
    ? escapeHtml(item.cost)
    : "";
  const costHint = Number(item.cost) === 0
    ? "No new purchase planned / task only"
    : costValue
      ? "Budget estimate · editable"
      : "Estimate not set";

  return `
    <article class="item${canReorder ? " reorder-enabled" : ""}" data-item-id="${escapeHtml(item.id)}">
      ${reorderTools}

      <div>
        <div class="name">${escapeHtml(item.name)}</div>
        <div class="meta">
          ${suggestionLabel}${itemDetails}${notes}
        </div>
      </div>

      <select
        class="${statusClass(item.status)}"
        data-status="${escapeHtml(item.id)}"
        aria-label="Status for ${escapeHtml(item.name)}"
      >
        <option value="" ${item.status === "" ? "selected" : ""}>Not set</option>
        ${STATUSES.map(status => `
          <option value="${escapeHtml(status)}" ${status === item.status ? "selected" : ""}>
            ${escapeHtml(displayStatusLabel(status))}
          </option>
        `).join("")}
      </select>

      <div class="costcell">
        <label for="cost-${escapeHtml(item.id)}">Estimated cost (CAD)</label>
        <div class="costinput">
          <span>$</span>
          <input
            id="cost-${escapeHtml(item.id)}"
            type="number"
            min="0"
            step="10"
            inputmode="decimal"
            placeholder="Not set"
            value="${costValue}"
            data-cost="${escapeHtml(item.id)}"
            aria-label="Estimated cost in Canadian dollars for ${escapeHtml(item.name)}"
          >
        </div>
        <div class="costhint">${costHint}</div>
      </div>

      <div class="actions2">
        <button
          class="mini"
          type="button"
          data-edit="${escapeHtml(item.id)}"
          aria-label="Edit ${escapeHtml(item.name)}"
        >Edit</button>
        <button
          class="mini"
          type="button"
          data-remove="${escapeHtml(item.id)}"
          aria-label="Delete ${escapeHtml(item.name)}"
          title="Delete this item from your checklist."
        >×</button>
      </div>
    </article>
  `;
}

/** Rebuild the filtered, sorted, grouped checklist from the current item data. */
function render() {
  const categories = [...new Set(data.map(item => item.cat))]
    .sort((first, second) => first.localeCompare(second));

  const previousCategory = $("category").value;
  const previousEditorCategory = $("icat").value;

  $("category").innerHTML =
    '<option value="">All categories</option>' +
    categories.map(category =>
      `<option value="${escapeHtml(category)}">${escapeHtml(category)}</option>`
    ).join("");

  if (categories.includes(previousCategory)) {
    $("category").value = previousCategory;
  }

  $("icat").innerHTML = categories.map(category =>
    `<option value="${escapeHtml(category)}">${escapeHtml(category)}</option>`
  ).join("");

  if (categories.includes(previousEditorCategory)) {
    $("icat").value = previousEditorCategory;
  }

  const query = $("search").value.trim().toLocaleLowerCase();
  const categoryFilter = $("category").value;
  const statusFilter = $("statusFilter").value;
  const sortMode = $("sort").value;
  const selectedGroupMode = $("groupBy").value || "category";

  groupByMode = selectedGroupMode;

  const visibleItems = data.filter(item => {
    const matchesStatus = !statusFilter || item.status === statusFilter;
    const matchesCategory = !categoryFilter || item.cat === categoryFilter;
    const searchableText = [
      item.name,
      item.notes,
      item.cat,
      item.status,
      item.priority
    ].join(" ").toLocaleLowerCase();
    const matchesQuery = !query || searchableText.includes(query);

    return matchesStatus && matchesCategory && matchesQuery;
  });

  const priorityRank = {
    Essential: 0,
    Useful: 1,
    Personal: 2,
    Optional: 3
  };
  const originalOrder = new Map(data.map((item, index) => [item.id, index]));

  visibleItems.sort((first, second) => {
    if (sortMode === "name") {
      return first.name.localeCompare(second.name);
    }

    if (sortMode === "priority") {
      return (priorityRank[first.priority] ?? 9) -
        (priorityRank[second.priority] ?? 9);
    }

    if (sortMode === "status") {
      return STATUSES.indexOf(first.status) - STATUSES.indexOf(second.status);
    }

    return first.cat.localeCompare(second.cat) ||
      originalOrder.get(first.id) - originalOrder.get(second.id);
  });

  const groups = new Map();

  visibleItems.forEach(item => {
    const label = getGroupLabel(item, selectedGroupMode);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(item);
  });

  const orderedGroups = [...groups.entries()]
    .sort(([first], [second]) =>
      compareGroupLabels(first, second, selectedGroupMode)
    );

  visibleGroupKeys = orderedGroups.map(([label]) =>
    JSON.stringify([selectedGroupMode, label])
  );

  $("list").innerHTML = orderedGroups.length
    ? orderedGroups.map(([label, items], groupIndex) => {
        const groupKey = JSON.stringify([selectedGroupMode, label]);
        const collapsed = collapsedGroups.has(groupKey);
        const itemsId = `group-items-${groupIndex}`;

        const itemHtml = items.map(item => {
          const categoryItems = data.filter(entry => entry.cat === item.cat);
          const firstInCategory = categoryItems[0]?.id === item.id;
          const lastInCategory =
            categoryItems[categoryItems.length - 1]?.id === item.id;
          const canReorder =
            selectedGroupMode === "category" && sortMode === "category";

          return renderItem(
            item,
            canReorder,
            firstInCategory,
            lastInCategory
          );
        }).join("");

        return `
          <section class="group" data-group-key="${escapeHtml(groupKey)}">
            <div class="grouphead">
              <h2>
                <button
                  type="button"
                  class="group-toggle"
                  data-toggle-group="${escapeHtml(groupKey)}"
                  aria-expanded="${!collapsed}"
                  aria-controls="${itemsId}"
                >
                  <span class="group-chevron" aria-hidden="true">${collapsed ? "▸" : "▾"}</span>
                  ${escapeHtml(label)}
                </button>
                ${selectedGroupMode === "category" ? `
                  <button
                    type="button"
                    class="category-delete"
                    data-delete-category="${escapeHtml(label)}"
                    aria-label="Delete category ${escapeHtml(label)}"
                    title="Delete this category and all its items"
                  ><svg class="category-delete-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
  <path d="M4 7h16" />
  <path d="M10 11v6M14 11v6" />
  <path d="M5.5 7l1 14h11l1-14M9 7V4h6v3" />
  <path d="M3 7h18" />
</svg></button>
                ` : ""}
              </h2>
              <span>${items.length} item${items.length === 1 ? "" : "s"}</span>
            </div>
            <div class="group-items" id="${itemsId}"${collapsed ? " hidden" : ""}>
              ${itemHtml}
            </div>
          </section>
        `;
      }).join("")
    : '<div class="empty">No items match these filters.</div>';

  // Rebind controls because the list HTML above replaces the previous rows.
  document.querySelectorAll("[data-toggle-group]").forEach(button => {
    button.onclick = () => {
      const groupKey = button.dataset.toggleGroup;

      if (collapsedGroups.has(groupKey)) {
        collapsedGroups.delete(groupKey);
      } else {
        collapsedGroups.add(groupKey);
      }

      saveCurrentGroupPreferences();
      render();
    };
  });

  document.querySelectorAll("[data-delete-category]").forEach(button => {
    button.onclick = () => {
      const category = button.dataset.deleteCategory;
      const categoryItems = data.filter(item => item.cat === category);
      if (!categoryItems.length) return;

      const confirmed = window.confirm(
        `Delete the "${category}" category and all ${categoryItems.length} item${categoryItems.length === 1 ? "" : "s"} in it? This cannot be undone.`
      );
      if (!confirmed) return;

      data = data.filter(item => item.cat !== category);
      collapsedGroups.delete(JSON.stringify(["category", category]));
      if ($("category").value === category) $("category").value = "";
      save();
      render();
      notify(`Deleted category "${category}".`);
    };
  });

  document.querySelectorAll("[data-edit]").forEach(button => {
    button.onclick = () => editItem(button.dataset.edit);
  });

  document.querySelectorAll("[data-remove]").forEach(button => {
    button.onclick = () => removeItem(button.dataset.remove);
  });

  document.querySelectorAll("[data-status]").forEach(select => {
    select.onchange = () => {
      const item = data.find(entry => entry.id === select.dataset.status);
      if (!item) return;

      item.status = select.value;
      select.className = statusClass(item.status);
      save();

      if (groupByMode === "status" || groupByMode === "completion") {
        const itemId = item.id;
        const newGroupKey = JSON.stringify([
          groupByMode,
          getGroupLabel(item, groupByMode)
        ]);

        collapsedGroups.delete(newGroupKey);
        render();

        // Restore keyboard focus after the item moves to a different group.
        const nextSelect = [...document.querySelectorAll("[data-status]")]
          .find(element => element.dataset.status === itemId);

        if (nextSelect) nextSelect.focus({ preventScroll: true });
      } else {
        refreshProgress();
      }
    };
  });

  // These modules attach handlers only after the latest item rows exist.
  dragController.attachDragHandlers();

  attachCostInputs({
    getItems: () => data,
    save,
    render,
    getGroupByMode: () => groupByMode,
    refreshSummary: () => updateCostSummary(data, $)
  });

  refreshProgress();
}

// The controller is created once; each render reattaches it to the new rows.
const dragController = createDragController({
  getItems: () => data,
  save,
  render,
  notify
});

// -----------------------------------------------------------------------------
// Add, edit, and remove checklist items
// -----------------------------------------------------------------------------

/** Open the editor with blank fields and the default status/priority. */
function addItem() {
  editingItemId = null;
  $("form").reset();
  $("formtitle").textContent = "Add item";
  $("iid").value = "";
  $("istat").value = "Need to check";
  $("iprio").value = "Useful";
  $("icat").selectedIndex = 0;
  $("icost").value = "";
  $("del").classList.add("hidden");
  $("dlg").showModal();
}

/** Populate the editor with an existing item while preserving its estimated cost. */
function editItem(itemId) {
  const item = data.find(entry => entry.id === itemId);
  if (!item) return;

  editingItemId = itemId;
  $("formtitle").textContent = "Edit item";
  $("iid").value = itemId;
  $("iname").value = item.name;
  $("icat").value = item.cat;
  $("istat").value = item.status;
  $("iprio").value = item.priority;
  $("icost").value = item.cost ?? "";
  $("iqty").value = item.qty;
  $("inotes").value = item.notes;
  $("isuggest").checked = item.suggested;
  $("del").classList.remove("hidden");
  $("dlg").showModal();
}

/** Remove an item only after the user confirms the action. */
function removeItem(itemId) {
  const item = data.find(entry => entry.id === itemId);
  if (!item || !confirm(`Delete “${item.name}”?`)) return;

  data = data.filter(entry => entry.id !== itemId);
  save();
  render();
  notify("Item deleted");
}

// -----------------------------------------------------------------------------
// Page event handlers
// -----------------------------------------------------------------------------

/** Add or update the item currently being edited. */
$("form").onsubmit = event => {
  event.preventDefault();

  const nameInput = $("iname");
  const categoryInput = $("icat");
  const costInput = $("icost");
  const name = nameInput.value.trim();
  const category = categoryInput.value.trim();

  // The cost field keeps a $10 spinner step but accepts manually typed cents.
  // Validate required fields explicitly and ignore only the number field's
  // stepMismatch; malformed or negative amounts are still rejected.
  if (!nameInput.reportValidity() || !categoryInput.reportValidity()) return;
  if (costInput.validity.badInput || costInput.validity.rangeUnderflow) {
    costInput.reportValidity();
    return;
  }

  if (!name || !category) return;

  const item = {
    id: editingItemId || `custom-${Date.now()}`,
    name,
    cat: category,
    status: $("istat").value,
    priority: $("iprio").value,
    qty: $("iqty").value.trim(),
    cost: $("icost").value === ""
      ? ""
      : Math.max(0, Number($("icost").value) || 0),
    notes: $("inotes").value.trim(),
    suggested: $("isuggest").checked
  };

  if (editingItemId) {
    const index = data.findIndex(entry => entry.id === editingItemId);
    if (index >= 0) data[index] = item;
  } else {
    data.push(item);
  }

  save();
  $("dlg").close();
  render();
  notify("Saved");
};

/** Create a custom category without adding a duplicate name. */
$("addCategory").onclick = () => {
  const enteredName = prompt("Enter a name for the new category:");
  if (!enteredName) return;

  const category = enteredName.trim();
  if (!category) return;
  if (category.length > MAX_CHECKLIST_CATEGORY_LENGTH) {
    return notify(`Category names must be ${MAX_CHECKLIST_CATEGORY_LENGTH} characters or fewer.`);
  }

  const existingOption = [...$("icat").options].find(option =>
    option.value.toLocaleLowerCase() === category.toLocaleLowerCase()
  );

  if (existingOption) {
    $("icat").value = existingOption.value;
    return;
  }

  const option = document.createElement("option");
  option.value = category;
  option.textContent = category;
  $("icat").append(option);
  $("icat").value = category;
};

/** Keep all the checklist filters and view controls connected to render(). */
$("del").onclick = () => {
  if (!editingItemId) return;
  $("dlg").close();
  removeItem(editingItemId);
};

$("add").onclick = addItem;
$("cancel").onclick = () => $("dlg").close();
$("search").oninput = render;
$("category").onchange = render;
$("statusFilter").onchange = render;
$("sort").onchange = render;

$("groupBy").onchange = () => {
  groupByMode = $("groupBy").value;
  saveCurrentGroupPreferences();
  render();
};

$("collapseAll").onclick = () => {
  visibleGroupKeys.forEach(groupKey => collapsedGroups.add(groupKey));
  saveCurrentGroupPreferences();
  render();
};

$("expandAll").onclick = () => {
  visibleGroupKeys.forEach(groupKey => collapsedGroups.delete(groupKey));
  saveCurrentGroupPreferences();
  render();
};


/** Export a portable JSON backup of all checklist items. */
$("export").onclick = () => {
  const backup = {
    format: "apartment-move-checklist",
    version: 4,
    exportedAt: new Date().toISOString(),
    items: data
  };

  const blob = new Blob([JSON.stringify(backup, null, 2)], {
    type: "application/json"
  });

  const downloadLink = document.createElement("a");
  const objectUrl = URL.createObjectURL(blob);

  downloadLink.href = objectUrl;
  downloadLink.download = "apartment-moving-checklist-backup.json";
  downloadLink.click();

  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  notify("Backup exported");
};

/** Import and validate a JSON backup before replacing the current checklist. */
$("import").onclick = () => $("file").click();

$("file").onchange = async event => {
  try {
    const file = event.target.files?.[0];
    if (!file) return;

    if (file.size > MAX_CHECKLIST_BACKUP_BYTES) {
      throw new Error("The backup file is too large.");
    }

    const backup = JSON.parse(await file.text());
    const importedItems = validateChecklistBackup(backup, file.size);

    const confirmed = confirm(
      `Replace your current ${data.length}-item checklist with the ${importedItems.length}-item backup?`
    );

    if (!confirmed) return;

    data = importedItems.map(normalizeItem);
    save();
    render();
    notify("Backup imported");
  } catch (error) {
    alert("That backup file could not be read. Your current checklist was not changed.");
  } finally {
    event.target.value = "";
  }
};


// -----------------------------------------------------------------------------
// Account controls and application startup
// -----------------------------------------------------------------------------

$("authDialog").addEventListener("cancel", event => event.preventDefault());
function showRequiredSignIn(message = "") {
  const dialog = $("authDialog");
  if (message) $("authDialogMessage").textContent = message;

  // The dialog is open in the initial HTML as a fail-safe, so credentials are
  // visible even if module loading or Firebase initialization is delayed.
  // Upgrade that non-modal initial state to the normal modal once JS is ready.
  if (dialog.open) dialog.close();
  dialog.showModal();
}
$("authForm").onsubmit = async event => {
  event.preventDefault();

  try {
    await signInWithEmailAndPassword(
      auth,
      $("authEmail").value.trim(),
      $("authPassword").value
    );
    $("authPassword").value = "";
  } catch (error) {
    const message = friendlyAuthMessage(error);
    $("authDialogMessage").textContent = message;
    setCloudStatus("Sign-in failed", message, "Not signed in");
  }
};


$("googleSignInBtn").onclick = async () => {
  try {
    const provider = new GoogleAuthProvider();
    await signInWithPopup(auth, provider);
  } catch (error) {
    const messages = {
      "auth/popup-closed-by-user": "The Google sign-in window was closed before sign-in finished.",
      "auth/popup-blocked": "Your browser blocked the Google sign-in window. Allow pop-ups for this site and try again.",
      "auth/unauthorized-domain": "This website domain is not authorized for Google sign-in in Firebase Authentication."
    };
    const message = messages[error.code] || friendlyAuthMessage(error);
    $("authDialogMessage").textContent = message;
    setCloudStatus("Google sign-in failed", message, "Not signed in");
  }
};

$("newProjectBtn").onclick = async () => {
  const enteredName = prompt("Name this project:", "New project");
  if (enteredName === null) return;
  const name = enteredName.trim().slice(0, 60);
  if (!name) return notify("Enter a name for the project.");

  try {
    const project = createProjectRecord(name);
    projectStore.projects.push(project);
    activeProjectId = project.id;
    await saveProjectIndex();
    await createPersonalChecklist(DEFAULT_CHECKLIST_NAME, project.id);
    notify(`"${name}" created with a new checklist.`);
  } catch (error) {
    notify("Could not create project: " + error.message);
  }
};

$("toggleProjectSidebar").onclick = () => {
  if (window.matchMedia("(max-width: 760px)").matches) {
    const sidebar = $("projectSidebar");
    const backdrop = $("projectSidebarBackdrop");
    const opening = !sidebar.classList.contains("mobile-open");
    sidebar.classList.toggle("mobile-open", opening);
    if (opening) backdrop.removeAttribute("hidden");
    else backdrop.setAttribute("hidden", "");
    $("toggleProjectSidebar").setAttribute("aria-expanded", String(opening));
    return;
  }

  projectSidebarCollapsed = !projectSidebarCollapsed;
  localStorage.setItem(PROJECT_SIDEBAR_COLLAPSED_KEY, String(projectSidebarCollapsed));
  applyProjectSidebarLayout();
};

$("projectSidebarBackdrop").onclick = closeProjectSidebarOnMobile;

$("deleteChecklistBtn").onclick = async () => {
  const kind = activeSharedProjectId && activeSharedProjectChecklistId ? "project" : activeWorkspaceId ? "shared" : "personal";
  const id = activeSharedProjectChecklistId || activeWorkspaceId || activePersonalChecklistId || activeLocalChecklistId;
  if (!id) return;

  try {
    await permanentlyDeleteChecklist(kind, id);
  } catch (error) {
    notify("Could not delete checklist: " + error.message);
  }
};

$("createWorkspaceBtn").onclick = async () => {
  if (!cloudUser || !cloudReady) return notify("Wait for your current checklist to finish loading first.");
  const enteredName = prompt("Name this shared checklist:", "Moving household");
  if (enteredName === null) return;
  const name = enteredName.trim().slice(0, 60);
  if (!name) return notify("Enter a name for the shared checklist.");
  if (!confirm("Create “" + name + "” as a separate shared checklist using a copy of the checklist you are viewing? The original will remain unchanged.")) return;
  try {
    await waitForCloudSave();
    const id = await createHousehold(db, cloudUser, data, name);
    activeWorkspaceId = id;
    localStorage.setItem(WORKSPACE_STORAGE_KEY, id);
    updateWorkspaceControls();
    await connectCloud(cloudUser);
    notify("“" + name + "” created. Your other checklists remain separate.");
  } catch (error) { setCloudStatus("Could not create shared checklist", error.message, "Not created"); }
};

$("copyInviteBtn").onclick = async () => {
  if (!cloudUser || !activeWorkspaceId) return;
  try {
    const token = await createInvite(db, cloudUser, activeWorkspaceId);
    const link = location.origin + location.pathname + "#join=" + token;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(link);
      notify("Seven-day invitation link copied. Share it with the intended household member.");
    } else {
      prompt("Copy this seven-day invitation link and share it with the intended household member:", link);
    }
  } catch (error) { setCloudStatus("Could not create invitation", error.message, "Try again"); }
};

$("joinWorkspaceBtn").onclick = async () => {
  if (!cloudUser) return notify("Sign in first, then join using the invitation link.");
  const raw = $("inviteLink").value.trim() || location.hash;
  const match = raw.match(/(?:#|[?&])join=([a-f0-9]{64})/i);
  const token = match ? match[1] : raw;
  try {
    await waitForCloudSave();
    const id = await acceptInvite(db, cloudUser, token);
    const [household, projectSnapshot] = await Promise.all([
      getDoc(doc(db, "households", id)), getDoc(sharedProjectRef(db, id))
    ]);
    if (projectSnapshot.exists() && projectSnapshot.data()?.deleted !== true) {
      const projectName = projectSnapshot.data().name || "Shared project";
      await saveWorkspaceEntry(cloudUser, id, projectName, "project");
      activeWorkspaceId = null;
      activeSharedProjectId = id;
      activeSharedProjectChecklistId = null;
      localStorage.removeItem(WORKSPACE_STORAGE_KEY);
      localStorage.setItem("apartmentMovingActiveSharedProjectId", id);
      localStorage.removeItem("apartmentMovingActiveSharedProjectChecklistId");
    } else {
      await saveWorkspaceEntry(cloudUser, id, household.exists() ? household.data().name : "Shared checklist");
      activeWorkspaceId = id;
      activeSharedProjectId = null;
      activeSharedProjectChecklistId = null;
      localStorage.setItem(WORKSPACE_STORAGE_KEY, id);
      localStorage.removeItem("apartmentMovingActiveSharedProjectId");
      localStorage.removeItem("apartmentMovingActiveSharedProjectChecklistId");
    }
    $("inviteLink").value = "";
    history.replaceState(null, "", location.pathname + location.search);
    updateWorkspaceControls();
    await connectCloud(cloudUser);
    notify(projectSnapshot.exists() ? "Shared project joined." : "Legacy shared checklist joined.");
  } catch (error) { setCloudStatus("Could not join shared planner", error.message, "Not joined"); }
};

/** Link Google to the current Firebase user; this does not create a second account. */
$("linkGoogleBtn").onclick = async () => {
  if (!auth.currentUser) return notify("Sign in to your existing account first.");
  try {
    const linkedAccount = await linkWithPopup(auth.currentUser, new GoogleAuthProvider());
    cloudUser = linkedAccount.user;
    setCloudStatus("Google account linked",
      "You can now sign in to this same checklist account with either your email and password or Google.",
      "Linked");
    $("linkGoogleBtn").classList.add("hidden");
    setAuthControls(true);
    notify("Google sign-in is now linked to this account.");
  } catch (error) {
    const messages = {
      "auth/credential-already-in-use": "That Google account is already connected to a different account on this site. Nothing has been merged or changed. Do not create or delete accounts; ask for help before attempting any account migration.",
      "auth/email-already-in-use": "That Google email is already associated with another account on this site. No account data was changed.",
      "auth/popup-closed-by-user": "The Google sign-in window was closed before linking finished.",
      "auth/popup-blocked": "Your browser blocked the Google window. Allow pop-ups for this site and try again.",
      "auth/unauthorized-domain": "This website domain is not authorized for Google sign-in in Firebase Authentication."
    };
    setCloudStatus("Google account was not linked", messages[error.code] || friendlyAuthMessage(error), "Not linked");
  }
};

$("signOutBtn").onclick = async () => {
  // Finish any debounced checklist save while the original account and
  // workspace are still active. Block new cloud writes during this handoff.
  cloudSignOutInProgress = true;

  try {
    await waitForCloudSave();

    if (cloudUnsubscribe) {
      cloudUnsubscribe();
      cloudUnsubscribe = null;
    }

    cloudReady = false;

    if (!activeWorkspaceId) {
      let localEntry = localChecklistStore.checklists.find(
        entry => entry.id === activePersonalChecklistId
      );
      if (!localEntry) {
        localEntry = {
          id: activePersonalChecklistId,
          name: personalChecklistEntries.find(entry => entry.id === activePersonalChecklistId)?.name || DEFAULT_CHECKLIST_NAME,
          type: DEFAULT_CHECKLIST_TYPE,
          items: []
        };
        localChecklistStore.checklists.push(localEntry);
      }
      localEntry.items = data.map(item => ({ ...item }));
      activeLocalChecklistId = localEntry.id;
      localChecklistStore.activeId = activeLocalChecklistId;
      saveLocalChecklistStore(localChecklistStore);

      // Keep the browser-only project index consistent when a cloud checklist
      // has to be materialized as a local copy during sign-out.
      localProjectStore = normalizeProjectStore(
        localProjectStore,
        localChecklistStore.checklists.map(entry => ({
          id: entry.id,
          name: entry.name,
          type: entry.type,
          kind: "personal"
        })),
        createProjectResource({
          type: PROJECT_RESOURCE_TYPES.CHECKLIST,
          sourceId: activeLocalChecklistId,
          sourceKind: "personal"
        })
      );
      localProjectStore.activeProjectId = findProjectForResource(localProjectStore, {
        type: PROJECT_RESOURCE_TYPES.CHECKLIST,
        sourceId: activeLocalChecklistId,
        sourceKind: "personal"
      })?.id || localProjectStore.activeProjectId;
      localStorage.setItem(PROJECTS_STORAGE_KEY, JSON.stringify(localProjectStore));
    }

    cloudUser = null;
    baseCloudItems = null;
    projectStore = cloneProjectStore(localProjectStore);
    activeProjectId = projectStore.activeProjectId;
    renderWorkspaceTabs();
    await signOut(auth);

    // The signed-out view returns to the browser's personal checklist collection.
    const localFallback = localChecklistStore.checklists.find(
      entry => entry.id === activeLocalChecklistId
    ) || localChecklistStore.checklists[0];
    if (localFallback) data = localFallback.items.map(normalizeItem);

    setAuthControls(false);
    render();
    setCloudStatus(
      "Signed out",
      "This browser will keep its local copy. Sign in again to synchronize.",
      "Local only"
    );
  } catch (error) {
    cloudSignOutInProgress = false;
    setCloudStatus("Could not sign out", "Sign-out could not be completed. Please try again.", "Still signed in");
  }
};

// Do not render browser-local checklist or notebook content until owner auth succeeds.
let appInitialized = false;
const OWNER_UID = "hpAeTN9r4jfTBkTMa13CGOzKlze2";
document.addEventListener("focusout", event => {
  if (event.target && event.target.matches("input, select, textarea, button")) setTimeout(applyPendingCloudItems, 0);
});
onAuthStateChanged(auth, async user => {
  document.body.classList.remove("owner-access-granted");
  if (user && user.uid !== OWNER_UID) {
    showRequiredSignIn("That account is not authorized to use this workspace.");
    try { await signOut(auth); } catch { /* Keep the locked screen visible. */ }
    return;
  }
  if (user) {
    document.body.classList.add("owner-access-granted");
    if (!appInitialized) {
      setup();
      save();
      renderWorkspaceTabs();
      applyProjectSidebarLayout();
      void saveProjectIndex();
      render();
      appInitialized = true;
    }
      if (notebookCacheOwner && notebookCacheOwner !== user.uid) {
        try {
          await flushPendingNotebookSaves();
        } catch (error) {
          notify("A notebook could not be saved before switching accounts: " + error.message);
        }
        resetNotebookContext(user.uid);
      }
      const authDialog = $("authDialog");
      if (authDialog?.open) authDialog.close();
      cloudSignOutInProgress = false;
      const inviteMatch = location.hash.match(/^#join=([a-f0-9]{64})$/i);
      if (inviteMatch) {
        try {
          // A first-time household member may arrive through an invitation before ever
          // creating a personal cloud checklist. Save this browser's local
          // personal list first so switching back later cannot seed the
          // personal planner with the shared household list.
          if (!activeWorkspaceId) {
            const personalReference = doc(db, "users", user.uid, "checklist", "current");
            const personalSnapshot = await getDoc(personalReference);
            if (!personalSnapshot.exists()) {
              await setDoc(personalReference, {
                items: data.map(item => ({ ...item })),
                updatedAt: serverTimestamp(),
                schemaVersion: 1
              });
            }
          }

          const id = await acceptInvite(db, user, inviteMatch[1]);
          const [household, projectSnapshot] = await Promise.all([
            getDoc(doc(db, "households", id)), getDoc(sharedProjectRef(db, id))
          ]);
          if (projectSnapshot.exists() && projectSnapshot.data()?.deleted !== true) {
            await saveWorkspaceEntry(user, id, projectSnapshot.data().name || "Shared project", "project");
            activeWorkspaceId = null;
            activeSharedProjectId = id;
            activeSharedProjectChecklistId = null;
            localStorage.removeItem(WORKSPACE_STORAGE_KEY);
            localStorage.setItem("apartmentMovingActiveSharedProjectId", id);
            localStorage.removeItem("apartmentMovingActiveSharedProjectChecklistId");
          } else {
            await saveWorkspaceEntry(user, id, household.exists() ? household.data().name : "Shared checklist");
            activeWorkspaceId = id;
            activeSharedProjectId = null;
            activeSharedProjectChecklistId = null;
            localStorage.setItem(WORKSPACE_STORAGE_KEY, id);
            localStorage.removeItem("apartmentMovingActiveSharedProjectId");
            localStorage.removeItem("apartmentMovingActiveSharedProjectChecklistId");
          }
          history.replaceState(null, "", location.pathname + location.search);
          updateWorkspaceControls();
        } catch (error) {
          setCloudStatus("Invitation could not be accepted", error.message, "Not joined");
        }
      }
      await connectCloud(user);
      return;
    }

    showRequiredSignIn();
    // Authentication can also end outside the sign-out button (for
    // example, an expired session). Stop scheduling new writes and flush any
    // queued save while the original account and workspace are still active.
    cloudSignOutInProgress = true;
    await waitForCloudSave();
    if (auth.currentUser) {
      cloudSignOutInProgress = false;
      return;
    }

    if (!activeWorkspaceId) {
      let localEntry = localChecklistStore.checklists.find(
        entry => entry.id === activePersonalChecklistId
      );
      if (localEntry) {
        localEntry.items = data.map(item => ({ ...item }));
        activeLocalChecklistId = localEntry.id;
        localChecklistStore.activeId = activeLocalChecklistId;
        saveLocalChecklistStore(localChecklistStore);
      }
    }

    try {
      await flushPendingNotebookSaves();
    } catch (error) {
      notify("A notebook could not be saved before signing out: " + error.message);
    }
    resetNotebookContext("local");
    cloudUser = null;
    cloudReady = false;
    baseCloudItems = null;
    projectStore = cloneProjectStore(localProjectStore);
    activeProjectId = projectStore.activeProjectId;
    renderWorkspaceTabs();

    // A session timeout also returns to the browser-local personal list.
    const localFallback = localChecklistStore.checklists.find(
      entry => entry.id === activeLocalChecklistId
    ) || localChecklistStore.checklists[0];
    if (localFallback) data = localFallback.items.map(normalizeItem);

    if (cloudUnsubscribe) {
      cloudUnsubscribe();
      cloudUnsubscribe = null;
    }
    cloudSignOutInProgress = false;

    if (!$("cloudHeading").textContent.startsWith("Signed out")) {
      setCloudStatus(
        "Cloud sync not connected",
        "Sign in to sync this checklist between your devices. On first setup, use the device with your most up-to-date checklist.",
        "Local changes are saved in this browser."
      );
    }
 });
