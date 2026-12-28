/*
 * Apartment Moving Checklist — application entry point.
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
  PREVIEW_MODE,
  auth,
  db,
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  onSnapshot,
  serverTimestamp,
  writeBatch,
  runTransaction,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  linkWithPopup,
  linkWithRedirect,
  signOut
} from "./firebase.js";

import {
  STORAGE_KEY,
  STATUSES,
  normalizeItem,
  loadChecklist
} from "./checklist.js";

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
  mergeChecklist,
  createInviteId,
  createInviteUrl
} from "./workspaces.js";

// -----------------------------------------------------------------------------
// Shared application state and small DOM helpers
// -----------------------------------------------------------------------------

const $ = id => document.getElementById(id);

const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, character => ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;"
}[character]));

let data = loadChecklist();
let showSuggestions = true;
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
let cloudWritePromise = Promise.resolve();
let applyingCloud = false;
let pendingCloudItems = null;
let cloudBaseItems = [];
let cloudWriteInFlight = false;

const PERSONAL_WORKSPACE = { id: null, name: "My personal planner", role: "owner" };
let activeWorkspace = PERSONAL_WORKSPACE;
let workspaceOptions = [];
let workspaceFeaturesAvailable = false;
let currentInviteId = null;
let currentInviteUrl = "";
const inviteParams = new URLSearchParams(location.search);
let pendingInvitation = inviteParams.has("join") && inviteParams.has("invite")
  ? { workspaceId: inviteParams.get("join"), inviteId: inviteParams.get("invite") }
  : null;

/** The selected personal checklist or shared workspace checklist document. */
function cloudDocument(workspace = activeWorkspace) {
  return workspace.id
    ? doc(db, "workspaces", workspace.id, "checklist", "current")
    : doc(db, "users", cloudUser.uid, "checklist", "current");
}

function workspaceMemberDocument(workspaceId, userId) {
  return doc(db, "workspaces", workspaceId, "members", userId);
}

function workspaceDirectoryDocument(workspaceId, userId = cloudUser.uid) {
  return doc(db, "users", userId, "workspaces", workspaceId);
}

function workspaceCacheKey(userId, workspaceId = null) {
  return "apartmentMove.cache." + userId + "." + (workspaceId || "personal");
}

function activeWorkspaceKey(userId) {
  return "apartmentMove.activeWorkspace." + userId;
}

/** Keep the legacy local key working while caching each account/workspace separately. */
function persistChecklistLocally() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
  if (cloudUser) {
    localStorage.setItem(
      workspaceCacheKey(cloudUser.uid, activeWorkspace.id),
      JSON.stringify(data)
    );
  }
}

/** Update the account panel with a heading, explanation, and short state label. */
function setCloudStatus(heading, message, state) {
  $("cloudHeading").textContent = heading;
  $("cloudMessage").textContent = message;
  $("syncState").textContent = state;
}

/** Show the correct sign-in, workspace, and sign-out controls. */
function setAuthControls(signedIn) {
  $("authEmail").classList.toggle("hidden", signedIn);
  $("authPassword").classList.toggle("hidden", signedIn);
  $("signInBtn").classList.toggle("hidden", signedIn);
  $("createAccountBtn").classList.toggle("hidden", signedIn);
  $("googleSignInBtn").classList.toggle("hidden", signedIn);
  const hasGoogleProvider = Boolean(cloudUser?.providerData?.some(
    provider => provider.providerId === "google.com"
  ));
  $("linkGoogleBtn").classList.toggle("hidden", !signedIn || hasGoogleProvider);
  $("signOutBtn").classList.toggle("hidden", !signedIn);
  $("workspaceControls").classList.toggle("hidden", !signedIn || PREVIEW_MODE);
}

/** Rebuild the planner selector from the account's private and shared spaces. */
function refreshWorkspaceControls() {
  if (!cloudUser || PREVIEW_MODE) return;

  const options = [PERSONAL_WORKSPACE, ...workspaceOptions];
  $("workspaceSelect").innerHTML = options.map(workspace =>
    '<option value="' + (workspace.id || "personal") + '">' +
      escapeHtml(workspace.name) + '</option>'
  ).join("");
  $("workspaceSelect").value = activeWorkspace.id || "personal";

  $("createWorkspaceBtn").classList.toggle(
    "hidden",
    Boolean(activeWorkspace.id) || !workspaceFeaturesAvailable
  );
  const canManageInvites = Boolean(
    workspaceFeaturesAvailable && activeWorkspace.id && activeWorkspace.role === "owner"
  );
  $("inviteManagement").classList.toggle("hidden", !canManageInvites);

  if (activeWorkspace.id && activeWorkspace.role !== "owner") {
    $("workspaceRoleNote").textContent =
      "You are a member of this shared planner. The owner manages invitations.";
  } else if (!workspaceFeaturesAvailable) {
    $("workspaceRoleNote").textContent =
      "Your private planner is synced. Publish firestore.rules in Firebase Console to enable shared planners.";
  } else if (!activeWorkspace.id) {
    $("workspaceRoleNote").textContent =
      "Your personal planner is private. Create a shared copy to work on one list together.";
  } else {
    $("workspaceRoleNote").textContent =
      "You are the owner. Generate an invitation link to add your roommate.";
  }
}

/** Apply a remote update only when the user is not editing a control. */
function applyPendingCloudItems() {
  if (!pendingCloudItems || cloudWriteInFlight || cloudWriteTimer) return;

  const activeElement = document.activeElement;
  const isEditingControl = activeElement &&
    activeElement.matches("input, select, textarea, button");

  if (isEditingControl || $("dlg").open) return;

  const nextItems = pendingCloudItems;
  pendingCloudItems = null;
  cloudBaseItems = nextItems.map(normalizeItem);

  if (JSON.stringify(nextItems) === JSON.stringify(data)) return;

  applyingCloud = true;
  data = nextItems.map(normalizeItem);
  persistChecklistLocally();
  render();
  applyingCloud = false;

  setCloudStatus(
    "Cloud sync is on · " + activeWorkspace.name,
    "A change from another signed-in device has been received.",
    "Up to date"
  );
}

/** Attach a live listener to the selected planner document. */
function listenToCloudDocument(reference, workspaceId, userId) {
  if (cloudUnsubscribe) cloudUnsubscribe();

  cloudUnsubscribe = onSnapshot(
    reference,
    snapshot => {
      if (
        !snapshot.exists() ||
        !cloudUser ||
        cloudUser.uid !== userId ||
        activeWorkspace.id !== workspaceId
      ) return;

      const remoteItems = snapshot.data().items;
      if (!Array.isArray(remoteItems)) return;

      const normalizedRemote = remoteItems.map(normalizeItem);
      if (
        JSON.stringify(normalizedRemote) !== JSON.stringify(data) &&
        !snapshot.metadata.hasPendingWrites
      ) {
        pendingCloudItems = normalizedRemote;
        applyPendingCloudItems();
      }
    },
    error => setCloudStatus("Cloud sync error", error.message, "Not syncing")
  );
}

/** Load a planner document, optionally seeding a first-time personal checklist. */
async function loadCloudDocument(workspace, seedIfMissing = false) {
  const userId = cloudUser.uid;
  const reference = cloudDocument(workspace);
  const snapshot = await getDoc(reference);

  if (!cloudUser || cloudUser.uid !== userId || activeWorkspace.id !== workspace.id) return;

  if (!snapshot.exists()) {
    if (!seedIfMissing) {
      throw new Error("This shared planner has no checklist document. Ask its owner to check the workspace setup.");
    }

    // Preserve the established first-sign-in behaviour for personal accounts.
    await setDoc(reference, {
      items: data.map(normalizeItem),
      updatedAt: serverTimestamp(),
      schemaVersion: 1
    });
    cloudBaseItems = data.map(normalizeItem);
  } else {
    const remoteItems = snapshot.data().items;
    if (!Array.isArray(remoteItems)) {
      throw new Error("The saved planner data is not in the expected format.");
    }

    applyingCloud = true;
    data = remoteItems.map(normalizeItem);
    cloudBaseItems = data.map(normalizeItem);
    persistChecklistLocally();
    render();
    applyingCloud = false;
  }

  cloudReady = true;
  pendingCloudItems = null;
  persistChecklistLocally();
  listenToCloudDocument(reference, workspace.id, userId);

  setCloudStatus(
    "Cloud sync is on · " + workspace.name,
    workspace.id
      ? "This shared planner is synchronized for all members."
      : "Your private checklist is synchronized across your signed-in devices.",
    "Synced"
  );
}

/** Refresh the shared planners indexed for the signed-in account. */
async function loadWorkspaceDirectory() {
  const snapshot = await getDocs(collection(db, "users", cloudUser.uid, "workspaces"));
  workspaceOptions = snapshot.docs.map(entry => {
    const value = entry.data();
    return {
      id: entry.id,
      name: value.name || "Shared planner",
      role: value.role || "editor"
    };
  });
  workspaceFeaturesAvailable = true;
  refreshWorkspaceControls();
}

/** Remove invitation parameters after a successful join. */
function clearInvitationFromUrl() {
  const url = new URL(location.href);
  url.searchParams.delete("join");
  url.searchParams.delete("invite");
  history.replaceState({}, "", url.pathname + url.search + url.hash);
  pendingInvitation = null;
}

/** Accept a one-time invitation and create membership plus account index atomically. */
async function acceptPendingInvitation(user) {
  if (!pendingInvitation) return null;

  const workspaceId = pendingInvitation.workspaceId;
  const inviteId = pendingInvitation.inviteId;
  const inviteReference = doc(db, "workspaces", workspaceId, "invites", inviteId);
  const memberReference = workspaceMemberDocument(workspaceId, user.uid);
  const directoryReference = workspaceDirectoryDocument(workspaceId, user.uid);

  const joinedWorkspace = await runTransaction(db, async transaction => {
    const invitationSnapshot = await transaction.get(inviteReference);
    if (!invitationSnapshot.exists()) {
      throw new Error("This invitation link does not exist. Ask the planner owner for a new one.");
    }

    const invitation = invitationSnapshot.data();
    const expiresAt = invitation.expiresAt?.toMillis
      ? invitation.expiresAt.toMillis()
      : new Date(invitation.expiresAt).getTime();

    if (invitation.workspaceId !== workspaceId) {
      throw new Error("This invitation does not match the shared planner.");
    }
    if (invitation.acceptedBy === user.uid) {
      return {
        id: workspaceId,
        name: invitation.workspaceName || "Shared planner",
        role: "editor"
      };
    }
    if (invitation.acceptedBy) {
      throw new Error("This invitation has already been used. Ask the owner for a fresh link.");
    }
    if (invitation.revoked || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      throw new Error("This invitation has expired or been revoked. Ask the owner for a fresh link.");
    }

    transaction.update(inviteReference, {
      acceptedBy: user.uid,
      acceptedAt: serverTimestamp()
    });
    transaction.set(memberReference, {
      role: "editor",
      email: user.email || "",
      displayName: user.displayName || "",
      joinedAt: serverTimestamp(),
      inviteId
    });
    transaction.set(directoryReference, {
      workspaceId,
      name: invitation.workspaceName || "Shared planner",
      role: "editor",
      joinedAt: serverTimestamp()
    });

    return {
      id: workspaceId,
      name: invitation.workspaceName || "Shared planner",
      role: "editor"
    };
  });

  clearInvitationFromUrl();
  notify("Joined the shared planner");
  return joinedWorkspace;
}

/** Sign in, load the private list, then restore or accept a shared workspace. */
async function connectCloud(user) {
  cloudUser = user;
  cloudReady = false;
  workspaceFeaturesAvailable = false;
  activeWorkspace = PERSONAL_WORKSPACE;

  if (cloudUnsubscribe) {
    cloudUnsubscribe();
    cloudUnsubscribe = null;
  }

  setAuthControls(true);
  refreshWorkspaceControls();
  setCloudStatus(
    "Signed in · connecting…",
    pendingInvitation
      ? "Opening your invitation to the shared planner."
      : "Checking your private cloud checklist.",
    "Connecting…"
  );

  try {
    await loadCloudDocument(PERSONAL_WORKSPACE, true);

    try {
      await loadWorkspaceDirectory();
    } catch (directoryError) {
      // Keep established private sync working if the owner has not published
      // the new shared-workspace rules in Firebase yet.
      workspaceOptions = [];
      workspaceFeaturesAvailable = false;
      refreshWorkspaceControls();
      setCloudStatus(
        "Private cloud sync is on",
        "Your personal planner is connected. To enable shared planners, publish the firestore.rules file from this project in Firebase Console → Firestore Database → Rules.",
        "Personal planner only"
      );
      return;
    }

    if (pendingInvitation) {
      try {
        const joined = await acceptPendingInvitation(user);
        await loadWorkspaceDirectory();
        const matchingWorkspace = workspaceOptions.find(entry => entry.id === joined.id) || joined;
        await switchWorkspace(matchingWorkspace, true);
        return;
      } catch (error) {
        setCloudStatus("Could not join shared planner", error.message, "Invitation not accepted");
        return;
      }
    }

    const savedWorkspaceId = localStorage.getItem(activeWorkspaceKey(user.uid));
    const savedWorkspace = workspaceOptions.find(entry => entry.id === savedWorkspaceId);
    if (savedWorkspace) {
      await switchWorkspace(savedWorkspace, true);
    } else {
      refreshWorkspaceControls();
      await refreshActiveInvite();
    }
  } catch (error) {
    cloudReady = false;
    setCloudStatus("Could not connect to cloud", error.message, "Not syncing");
  }
}

/** Save pending edits before changing the selected cloud document. */
async function flushCloudSave() {
  const hadPendingTimer = Boolean(cloudWriteTimer);
  if (hadPendingTimer) {
    clearTimeout(cloudWriteTimer);
    cloudWriteTimer = null;
  }

  // Finish any save already in flight before writing the newest local state.
  if (cloudWriteInFlight) await cloudWritePromise;

  if (hadPendingTimer && cloudUser && cloudReady) {
    cloudWritePromise = persistCloudSnapshot();
  }
  await cloudWritePromise;
}

/** Switch between the private planner and one of the user's shared planners. */
async function switchWorkspace(workspace, skipFlush = false) {
  if (!cloudUser) return;
  if (!skipFlush && cloudReady) await flushCloudSave();

  if (cloudUnsubscribe) {
    cloudUnsubscribe();
    cloudUnsubscribe = null;
  }

  activeWorkspace = workspace.id
    ? { id: workspace.id, name: workspace.name, role: workspace.role }
    : PERSONAL_WORKSPACE;
  localStorage.setItem(activeWorkspaceKey(cloudUser.uid), activeWorkspace.id || "personal");

  cloudReady = false;
  pendingCloudItems = null;
  cloudBaseItems = [];
  refreshWorkspaceControls();

  setCloudStatus("Switching planner…", "Loading " + activeWorkspace.name + ".", "Connecting…");

  try {
    await loadCloudDocument(activeWorkspace, false);
    await refreshActiveInvite();
  } catch (error) {
    cloudReady = false;
    setCloudStatus("Could not load planner", error.message, "Not syncing");
  }
}

/** Create a shared copy; the existing private checklist is never moved. */
async function createSharedWorkspace() {
  if (!cloudUser || !cloudReady || activeWorkspace.id) return;

  const enteredName = prompt("Name this shared planner:", "Household move");
  if (enteredName === null) return;
  const name = enteredName.trim();
  if (!name) {
    notify("Enter a planner name first");
    return;
  }

  try {
    await flushCloudSave();

    const workspaceReference = doc(collection(db, "workspaces"));
    const workspaceId = workspaceReference.id;
    const memberReference = workspaceMemberDocument(workspaceId, cloudUser.uid);
    const directoryReference = workspaceDirectoryDocument(workspaceId, cloudUser.uid);
    const checklistReference = doc(db, "workspaces", workspaceId, "checklist", "current");
    const batch = writeBatch(db);

    batch.set(workspaceReference, {
      ownerId: cloudUser.uid,
      name,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
      schemaVersion: 1,
      activeInviteId: null
    });
    batch.set(memberReference, {
      role: "owner",
      email: cloudUser.email || "",
      displayName: cloudUser.displayName || "",
      joinedAt: serverTimestamp()
    });
    batch.set(directoryReference, {
      workspaceId,
      name,
      role: "owner",
      joinedAt: serverTimestamp()
    });
    batch.set(checklistReference, {
      items: data.map(normalizeItem),
      updatedAt: serverTimestamp(),
      schemaVersion: 1
    });

    await batch.commit();
    await loadWorkspaceDirectory();

    const createdWorkspace = workspaceOptions.find(entry => entry.id === workspaceId) || {
      id: workspaceId,
      name,
      role: "owner"
    };
    await switchWorkspace(createdWorkspace, true);
    notify("Shared planner created. Your private planner is unchanged.");
  } catch (error) {
    setCloudStatus("Could not create shared planner", error.message, "Not created");
  }
}

/** Load the current invitation state for the selected workspace owner. */
async function refreshActiveInvite() {
  currentInviteId = null;
  currentInviteUrl = "";
  $("inviteLink").value = "";
  $("inviteLinkRow").classList.add("hidden");
  $("revokeInviteBtn").classList.add("hidden");
  $("inviteMessage").textContent = "";
  $("inviteActionBtn").textContent = "Create invitation link";

  if (!cloudUser || !activeWorkspace.id || activeWorkspace.role !== "owner") return;

  try {
    const workspaceSnapshot = await getDoc(doc(db, "workspaces", activeWorkspace.id));
    if (!workspaceSnapshot.exists()) return;

    const inviteId = workspaceSnapshot.data().activeInviteId;
    if (!inviteId) {
      $("inviteMessage").textContent = "No active invitation link. Create one when ready.";
      return;
    }

    const inviteReference = doc(db, "workspaces", activeWorkspace.id, "invites", inviteId);
    const inviteSnapshot = await getDoc(inviteReference);
    if (!inviteSnapshot.exists()) {
      $("inviteMessage").textContent = "The previous invitation is unavailable. Create a new link.";
      return;
    }

    const invitation = inviteSnapshot.data();
    const expiresAt = invitation.expiresAt?.toMillis
      ? invitation.expiresAt.toMillis()
      : new Date(invitation.expiresAt).getTime();

    currentInviteId = inviteId;
    if (invitation.acceptedBy) {
      $("inviteActionBtn").textContent = "Create new invitation link";
      $("inviteMessage").textContent = "This invitation has been accepted. Create a new link to invite someone else.";
    } else if (invitation.revoked || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      $("inviteActionBtn").textContent = "Create new invitation link";
      $("inviteMessage").textContent = "This invitation is expired or revoked. Create a new link.";
    } else {
      currentInviteUrl = createInviteUrl(activeWorkspace.id, inviteId);
      $("inviteLink").value = currentInviteUrl;
      $("inviteLinkRow").classList.remove("hidden");
      $("inviteMessage").textContent =
        "Active until " + new Date(expiresAt).toLocaleString() +
        ". It can be used once; anyone with the link can accept it before it expires.";
    }

    $("revokeInviteBtn").classList.toggle("hidden", !currentInviteUrl);
  } catch (error) {
    $("inviteMessage").textContent = "Could not load invitation status: " + error.message;
  }
}

/** Create a single-use invitation link that expires after seven days. */
async function createSharedInvite() {
  if (!cloudUser || !activeWorkspace.id || activeWorkspace.role !== "owner") return;

  try {
    const workspaceReference = doc(db, "workspaces", activeWorkspace.id);
    const workspaceSnapshot = await getDoc(workspaceReference);
    if (!workspaceSnapshot.exists()) throw new Error("The shared planner no longer exists.");

    const oldInviteId = workspaceSnapshot.data().activeInviteId;
    const inviteId = createInviteId();
    const inviteReference = doc(db, "workspaces", activeWorkspace.id, "invites", inviteId);
    const batch = writeBatch(db);

    if (oldInviteId) {
      const oldInviteReference = doc(db, "workspaces", activeWorkspace.id, "invites", oldInviteId);
      const oldInviteSnapshot = await getDoc(oldInviteReference);
      if (
        oldInviteSnapshot.exists() &&
        !oldInviteSnapshot.data().acceptedBy &&
        !oldInviteSnapshot.data().revoked
      ) {
        batch.update(oldInviteReference, { revoked: true });
      }
    }

    batch.set(inviteReference, {
      workspaceId: activeWorkspace.id,
      workspaceName: activeWorkspace.name,
      createdBy: cloudUser.uid,
      createdAt: serverTimestamp(),
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      revoked: false,
      acceptedBy: null,
      acceptedAt: null
    });
    batch.update(workspaceReference, {
      activeInviteId: inviteId,
      updatedAt: serverTimestamp()
    });

    await batch.commit();
    await refreshActiveInvite();
    if (currentInviteUrl) {
      try {
        await navigator.clipboard.writeText(currentInviteUrl);
        notify("Invitation link created and copied");
      } catch {
        $("inviteLink").focus();
        $("inviteLink").select();
        notify("Invitation created. Copy the link shown in the box.");
      }
    }
  } catch (error) {
    setCloudStatus("Could not create invitation", error.message, "Not created");
  }
}

/** Revoke the current invitation immediately. */
async function revokeSharedInvite() {
  if (!cloudUser || !activeWorkspace.id || !currentInviteId) return;

  try {
    const batch = writeBatch(db);
    batch.update(
      doc(db, "workspaces", activeWorkspace.id, "invites", currentInviteId),
      { revoked: true }
    );
    batch.update(
      doc(db, "workspaces", activeWorkspace.id),
      { activeInviteId: null, updatedAt: serverTimestamp() }
    );
    await batch.commit();
    await refreshActiveInvite();
    notify("Invitation link revoked");
  } catch (error) {
    setCloudStatus("Could not revoke invitation", error.message, "Not changed");
  }
}

/** Merge local edits with the newest cloud version in an atomic transaction. */
async function persistCloudSnapshot() {
  if (PREVIEW_MODE || !cloudUser || !cloudReady || applyingCloud || cloudWriteInFlight) return;

  const userId = cloudUser.uid;
  const workspaceId = activeWorkspace.id;
  const reference = cloudDocument();
  const localItems = data.map(normalizeItem);
  const baseItems = cloudBaseItems.map(normalizeItem);

  try {
    cloudWriteInFlight = true;
    const mergedItems = await runTransaction(db, async transaction => {
      const snapshot = await transaction.get(reference);
      const remoteItems = snapshot.exists() && Array.isArray(snapshot.data().items)
        ? snapshot.data().items.map(normalizeItem)
        : [];
      const merged = mergeChecklist(baseItems, localItems, remoteItems);
      transaction.set(reference, {
        items: merged,
        updatedAt: serverTimestamp(),
        schemaVersion: 1
      });
      return merged;
    });

    if (!cloudUser || cloudUser.uid !== userId || activeWorkspace.id !== workspaceId) return;

    if (JSON.stringify(mergedItems) !== JSON.stringify(data)) {
      pendingCloudItems = mergedItems;
      applyPendingCloudItems();
    } else {
      cloudBaseItems = mergedItems.map(normalizeItem);
    }

    setCloudStatus(
      "Cloud sync is on · " + activeWorkspace.name,
      "Your changes are saved. Edits to different items or fields are merged if both people save close together.",
      "Synced"
    );
  } catch (error) {
    setCloudStatus(
      "Cloud save failed",
      error.message + " Export a backup if the problem continues.",
      "Not synced"
    );
  } finally {
    cloudWriteInFlight = false;
    applyPendingCloudItems();
  }
}

/** Debounce edits, then save them using the conflict-aware transaction. */
function queueCloudSave() {
  if (PREVIEW_MODE || !cloudUser || !cloudReady || applyingCloud) return;

  clearTimeout(cloudWriteTimer);
  setCloudStatus(
    "Cloud sync is on · " + activeWorkspace.name,
    "Saving your latest changes…",
    "Syncing…"
  );

  cloudWriteTimer = setTimeout(() => {
    cloudWriteTimer = null;
    if (cloudWriteInFlight) {
      queueCloudSave();
      return;
    }
    cloudWritePromise = persistCloudSnapshot();
  }, 450);
}// -----------------------------------------------------------------------------
// Local persistence, notifications, and status styling
// -----------------------------------------------------------------------------

/** Save the current list locally and schedule a cloud write when signed in. */
function save() {
  try {
    persistChecklistLocally();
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
  $("istat").innerHTML = STATUSES
    .map(status => `<option value="${escapeHtml(status)}">${escapeHtml(status)}</option>`)
    .join("");

  $("statusFilter").innerHTML =
    '<option value="">All statuses</option>' +
    STATUSES.map(status =>
      `<option value="${escapeHtml(status)}">${escapeHtml(status)}</option>`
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
        ${STATUSES.map(status => `
          <option value="${escapeHtml(status)}" ${status === item.status ? "selected" : ""}>
            ${escapeHtml(status)}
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
    const matchesSuggestions = showSuggestions || !item.suggested;
    const searchableText = [
      item.name,
      item.notes,
      item.cat,
      item.status,
      item.priority
    ].join(" ").toLocaleLowerCase();
    const matchesQuery = !query || searchableText.includes(query);

    return matchesStatus && matchesCategory && matchesSuggestions && matchesQuery;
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

  const name = $("iname").value.trim();
  const category = $("icat").value.trim();

  if (!name || !category) return;

  const previousItem = editingItemId
    ? data.find(item => item.id === editingItemId)
    : null;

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

$("suggestions").onclick = () => {
  showSuggestions = !showSuggestions;
  $("suggestions").textContent = showSuggestions
    ? "Hide suggestions"
    : "Show suggestions";
  $("suggestions").title = showSuggestions
    ? "Hide items marked as assistant suggestions."
    : "Show items marked as assistant suggestions.";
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

    const backup = JSON.parse(await file.text());
    const importedItems = Array.isArray(backup) ? backup : backup.items;

    if (
      !Array.isArray(importedItems) ||
      !importedItems.every(item => item && typeof item.name === "string")
    ) {
      throw new Error("Invalid checklist backup");
    }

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

$("print").onclick = () => window.print();

// -----------------------------------------------------------------------------
// Account controls and application startup
// -----------------------------------------------------------------------------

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
    setCloudStatus("Sign-in failed", error.message, "Not signed in");
  }
};


$("googleSignInBtn").onclick = async () => {
  try {
    const provider = new GoogleAuthProvider();
    if (window.matchMedia("(max-width: 760px)").matches) {
      // Redirect is more reliable than a popup on narrow/mobile browsers.
      await signInWithRedirect(auth, provider);
    } else {
      await signInWithPopup(auth, provider);
    }
  } catch (error) {
    const messages = {
      "auth/popup-closed-by-user": "The Google sign-in window was closed before sign-in finished.",
      "auth/popup-blocked": "Your browser blocked the Google sign-in window. Allow pop-ups for this site and try again.",
      "auth/unauthorized-domain": "This website domain is not authorized for Google sign-in in Firebase Authentication.",
      "auth/account-exists-with-different-credential": "This email already has a planner account using another sign-in method. Sign in with that method, then use Link Google account to connect Google to the same account."
    };
    setCloudStatus(
      "Google sign-in failed",
      messages[error.code] || error.message,
      "Not signed in"
    );
  }
};

$("linkGoogleBtn").onclick = async () => {
  if (!auth.currentUser) return;
  try {
    const provider = new GoogleAuthProvider();
    if (window.matchMedia("(max-width: 760px)").matches) {
      await linkWithRedirect(auth.currentUser, provider);
      return;
    }
    await linkWithPopup(auth.currentUser, provider);
    cloudUser = auth.currentUser;
    setAuthControls(true);
    notify("Google sign-in linked to this planner account");
  } catch (error) {
    setCloudStatus(
      "Could not link Google account",
      error.message,
      "Account unchanged"
    );
  }
};

$("createAccountBtn").onclick = async () => {
  try {
    await createUserWithEmailAndPassword(
      auth,
      $("authEmail").value.trim(),
      $("authPassword").value
    );
    $("authPassword").value = "";
  } catch (error) {
    setCloudStatus("Account creation failed", error.message, "Not signed in");
  }
};

$("createWorkspaceBtn").onclick = createSharedWorkspace;
$("inviteActionBtn").onclick = createSharedInvite;
$("copyInviteBtn").onclick = async () => {
  if (!currentInviteUrl) return;
  try {
    await navigator.clipboard.writeText(currentInviteUrl);
    notify("Invitation link copied");
  } catch {
    $("inviteLink").focus();
    $("inviteLink").select();
    notify("Select and copy the invitation link.");
  }
};
$("revokeInviteBtn").onclick = revokeSharedInvite;
$("workspaceSelect").onchange = async () => {
  const selected = $("workspaceSelect").value;
  const workspace = selected === "personal"
    ? PERSONAL_WORKSPACE
    : workspaceOptions.find(entry => entry.id === selected);
  if (workspace) await switchWorkspace(workspace);
};

$("signOutBtn").onclick = async () => {
  try {
    await flushCloudSave();
  } catch {
    // Keep sign-out available if offline; the account/workspace cache remains.
  }

  const userId = cloudUser?.uid;
  if (cloudUnsubscribe) {
    cloudUnsubscribe();
    cloudUnsubscribe = null;
  }

  cloudReady = false;
  cloudUser = null;
  workspaceOptions = [];
  workspaceFeaturesAvailable = false;
  activeWorkspace = PERSONAL_WORKSPACE;
  pendingCloudItems = null;
  currentInviteId = null;
  currentInviteUrl = "";

  if (userId) {
    const personalCache = localStorage.getItem(workspaceCacheKey(userId, null));
    if (personalCache) {
      try {
        data = JSON.parse(personalCache).map(normalizeItem);
        localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
        render();
      } catch {
        // Leave the current local copy intact if a cached record is invalid.
      }
    }
  }

  await signOut(auth);
  setAuthControls(false);
  refreshWorkspaceControls();
  setCloudStatus(
    "Signed out",
    "This browser keeps a local copy. Sign in again to synchronize.",
    "Local only"
  );
};

// Load local data, save any starter-list additions, and draw the first view.
setup();
save();
render();
setAuthControls(false);

if (PREVIEW_MODE) {
  $("authForm").classList.add("hidden");
  setCloudStatus(
    "Preview sandbox · local only",
    "This copy is isolated from your live checklist. Changes stay in this browser and are not sent to Firebase. Export a backup if you want to keep your test changes.",
    "Sandbox · not syncing"
  );
} else {
  if (pendingInvitation) {
    setCloudStatus(
      "Shared planner invitation",
      "Sign in with Google or your email account to accept the invitation and join the shared planner.",
      "Invitation waiting"
    );
  }

  // Apply deferred cloud changes after the user leaves an interactive control.
  document.addEventListener("focusout", event => {
    if (event.target && event.target.matches("input, select, textarea, button")) {
      setTimeout(applyPendingCloudItems, 0);
    }
  });

  onAuthStateChanged(auth, user => {
    if (user) {
      connectCloud(user);
      return;
    }

    cloudUser = null;
    cloudReady = false;
    setAuthControls(false);

    if (!$("cloudHeading").textContent.startsWith("Signed out")) {
      setCloudStatus(
        "Cloud sync not connected",
        "Sign in to sync this checklist between your devices. On first setup, use the device with your most up-to-date checklist.",
        "Local changes are saved in this browser."
      );
    }
  });
}
