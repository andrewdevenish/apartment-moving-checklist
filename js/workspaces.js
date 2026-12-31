/*
 * Shared household workspaces.
 *
 * Each household has a private membership list and a shared checklist document.
 * Invitation tokens contain 256 bits of randomness and live in the URL fragment,
 * which is not sent to the hosting server in HTTP requests.
 */
import { doc, collection, getDoc, getDocs, setDoc, serverTimestamp, runTransaction, increment, writeBatch } from "./firebase.js";
import { DEFAULT_CHECKLIST_TYPE } from "./checklists.js";

export const WORKSPACE_STORAGE_KEY = "apartmentMovingSharedWorkspaceId";

export function householdRef(db, id) {
  return doc(db, "households", id);
}

export function memberRef(db, id, uid) {
  return doc(db, "households", id, "members", uid);
}

export function checklistRef(db, id) {
  return doc(db, "households", id, "checklist", "current");
}

function createToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

/** Create a separate household and seed it with a copy of the current list. */
export async function createHousehold(db, user, items, name = "Moving household") {
  const id = crypto.randomUUID();
  const safeName = String(name || "Moving household").trim().slice(0, 60) || "Moving household";
  const indexReference = doc(db, "users", user.uid, "workspaces", "index");

  // Register the ID first so account deletion can still find and clean up a
  // household if a later Firestore write is interrupted.
  await runTransaction(db, async transaction => {
    const snapshot = await transaction.get(indexReference);
    const existing = snapshot.exists() ? snapshot.data() : {};
    const entries = Array.isArray(existing.workspaces) ? existing.workspaces : [];
    const nextEntries = entries.filter(entry => entry && entry.id !== id);
    nextEntries.push({ id, name: safeName, type: DEFAULT_CHECKLIST_TYPE });
    transaction.set(indexReference, {
      ...existing,
      workspaces: nextEntries,
      updatedAt: serverTimestamp()
    });
    transaction.set(householdRef(db, id), {
      ownerUid: user.uid,
      name: safeName,
      createdAt: serverTimestamp(),
      schemaVersion: 1,
      memberCount: 1
    });
  });
  await setDoc(memberRef(db, id, user.uid), {
    role: "owner",
    joinedAt: serverTimestamp()
  });
  await setDoc(checklistRef(db, id), {
    items,
    name: safeName,
    type: DEFAULT_CHECKLIST_TYPE,
    updatedAt: serverTimestamp(),
    schemaVersion: 1
  });
  return id;
}

/** Create a private, single-use invitation that expires after seven days. */
export async function createInvite(db, user, workspaceId) {
  const [sharedChecklist, household, project] = await Promise.all([
    getDoc(checklistRef(db, workspaceId)),
    getDoc(householdRef(db, workspaceId)),
    getDoc(sharedProjectRef(db, workspaceId))
  ]);
  const isProjectRecord = project.exists() || sharedChecklist.data()?.type === "project-container";
  if ((isProjectRecord && (!project.exists() || project.data()?.deleted === true)) || (!isProjectRecord && (!sharedChecklist.exists() || sharedChecklist.data().deleted === true)) || !household.exists()) {
    throw new Error("This shared project or checklist has been deleted.");
  }
  const memberCount = household.data().memberCount;
  if (!Number.isInteger(memberCount)) {
    throw new Error(`This shared ${isProjectRecord ? "project" : "checklist"} needs a valid member count before it can accept invitations.`);
  }
  if (memberCount >= 10) {
    throw new Error(`This shared ${isProjectRecord ? "project" : "checklist"} already has its maximum of 10 users.`);
  }

  const token = createToken();
  const inviteReference = doc(db, "householdInvites", token);
  const trackingReference = doc(db, "users", user.uid, "createdInvites", token);

  // Store the invitation and a private owner-side reference atomically. This
  // lets account deletion revoke outstanding invitations without listing the
  // global invitation collection.
  const batch = writeBatch(db);
  batch.set(inviteReference, {
    workspaceId,
    workspaceName: String(isProjectRecord ? project.data().name : household.data().name || "Shared checklist").slice(0, 60),
    workspaceType: isProjectRecord ? "project" : "checklist",
    createdBy: user.uid,
    createdAt: serverTimestamp(),
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
  });
  batch.set(trackingReference, {
    workspaceId,
    createdAt: serverTimestamp()
  });
  await batch.commit();
  return token;
}

/** Redeem an invitation and record the membership in the same transaction. */
export async function acceptInvite(db, user, token) {
  if (!/^[a-f0-9]{64}$/i.test(token)) {
    throw new Error("That invitation link is not valid.");
  }

  const inviteReference = doc(db, "householdInvites", token);
  return runTransaction(db, async transaction => {
    const inviteSnapshot = await transaction.get(inviteReference);
    if (!inviteSnapshot.exists()) {
      throw new Error("This invitation has expired or is invalid.");
    }

    const invite = inviteSnapshot.data();
    const expiry = invite.expiresAt?.toDate?.();
    if (!invite.workspaceId || !expiry || expiry <= new Date()) {
      throw new Error("This invitation has expired or is invalid.");
    }

    const workspaceId = invite.workspaceId;
    const membershipReference = memberRef(db, workspaceId, user.uid);
    const householdReference = householdRef(db, workspaceId);
    const indexReference = doc(db, "users", user.uid, "workspaces", "index");
    const [membership, indexSnapshot] = await Promise.all([
      transaction.get(membershipReference),
      transaction.get(indexReference)
    ]);
    if (invite.workspaceType === "project") {
      const projectSnapshot = await transaction.get(sharedProjectRef(db, workspaceId));
      if (!projectSnapshot.exists() || projectSnapshot.data()?.deleted === true) {
        throw new Error("This project invitation is no longer valid.");
      }
    }

    const existingIndex = indexSnapshot.exists() ? indexSnapshot.data() : {};
    const entries = Array.isArray(existingIndex.workspaces) ? existingIndex.workspaces : [];
    const nextEntries = entries.filter(entry => entry && entry.id !== workspaceId);
    nextEntries.push({
      id: workspaceId,
      name: String(invite.workspaceName || "Shared checklist").slice(0, 60),
      type: invite.workspaceType === "project" ? "project" : DEFAULT_CHECKLIST_TYPE
    });

    // Make acceptance idempotent while repairing a missing private index.
    if (membership.exists()) {
      transaction.set(indexReference, {
        ...existingIndex,
        workspaces: nextEntries,
        updatedAt: serverTimestamp()
      });
      return workspaceId;
    }

    if (invite.usedBy && invite.usedBy !== user.uid) {
      throw new Error("This invitation has already been used.");
    }

    // No household or checklist read is needed before joining. The rules
    // validate the deleted state and capacity against the server documents.
    transaction.set(membershipReference, {
      role: "member",
      inviteToken: token,
      joinedAt: serverTimestamp()
    });
    transaction.update(householdReference, { memberCount: increment(1) });
    transaction.update(inviteReference, {
      usedBy: user.uid,
      usedAt: serverTimestamp()
    });
    transaction.set(indexReference, {
      ...existingIndex,
      workspaces: nextEntries,
      updatedAt: serverTimestamp()
    });
    return workspaceId;
  });
}


/** Shared project metadata lives separately from each member private index. */
export function sharedProjectRef(db, projectId) {
  return doc(db, "households", projectId, "project", "current");
}

/** Every project tool stores its complete working record below this shared path. */
export function sharedProjectResourcesRef(db, projectId) {
  return collection(db, "households", projectId, "resources");
}

export function sharedProjectResourceRef(db, projectId, resourceId) {
  return doc(db, "households", projectId, "resources", resourceId);
}

/**
 * Create a shared project container. Resource documents are written only
 * after the owner membership exists, so Firestore rules can enforce membership.
 */
export async function createSharedProject(db, user, name, resources = []) {
  if (!user?.uid) throw new Error("Sign in before sharing a project.");
  if (!Array.isArray(resources) || resources.length > 5000) {
    throw new Error("This project has too many resources to share in one operation.");
  }
  const id = crypto.randomUUID();
  const safeName = String(name || "New project").trim().slice(0, 60) || "New project";
  const indexReference = doc(db, "users", user.uid, "workspaces", "index");

  // Create the household shell first. The project is not discoverable by other
  // members until the complete resource copy has succeeded and the owner index is written.
  await setDoc(householdRef(db, id), {
    ownerUid: user.uid, name: safeName, createdAt: serverTimestamp(),
    schemaVersion: 1, memberCount: 1
  });
  try {
    await setDoc(memberRef(db, id, user.uid), { role: "owner", joinedAt: serverTimestamp() });
    await setDoc(sharedProjectRef(db, id), {
      ownerUid: user.uid, name: safeName, createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(), schemaVersion: 1, deleted: false
    });
    // Existing invitation rules require this empty checklist marker. It contains no checklist content.
    await setDoc(checklistRef(db, id), {
      items: [], name: safeName, type: "project-container", projectContainer: true,
      updatedAt: serverTimestamp(), schemaVersion: 1
    });
    for (let offset = 0; offset < resources.length; offset += 400) {
      const batch = writeBatch(db);
      const chunk = resources.slice(offset, offset + 400);
      for (let index = 0; index < chunk.length; index += 1) {
        const resource = chunk[index];
        const resourceId = String(resource?.id || "");
        const toolType = String(resource?.toolType || "");
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(resourceId) ||
            !/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(toolType)) {
          throw new Error("A project resource could not be validated.");
        }
        const content = resource.content && typeof resource.content === "object" && !Array.isArray(resource.content)
          ? resource.content : {};
        batch.set(sharedProjectResourceRef(db, id, resourceId), {
          resourceType: toolType,
          title: String(resource.title || content.name || content.title || toolType).slice(0, 120),
          order: offset + index, payload: content, updatedAt: serverTimestamp(), schemaVersion: 1
        });
      }
      await batch.commit();
    }

    // Publish the membership index entry last, only after every resource is present.
    await runTransaction(db, async transaction => {
      const snapshot = await transaction.get(indexReference);
      const existing = snapshot.exists() ? snapshot.data() : {};
      const entries = Array.isArray(existing.workspaces) ? existing.workspaces : [];
      const nextEntries = entries.filter(entry => entry && entry.id !== id);
      nextEntries.push({ id, name: safeName, type: "project" });
      transaction.set(indexReference, { ...existing, workspaces: nextEntries, updatedAt: serverTimestamp() });
    });
    return id;
  } catch (error) {
    // Close the project first. The resource rules allow permanent cleanup only
    // after this tombstone, while the owner membership still exists.
    try {
      const projectReference = sharedProjectRef(db, id);
      const projectSnapshot = await getDoc(projectReference);
      if (projectSnapshot.exists()) {
        if (projectSnapshot.data()?.deleted !== true) {
          if (projectSnapshot.data()?.ownerUid !== user.uid) {
            throw new Error("The incomplete project owner could not be verified.");
          }
          await setDoc(projectReference, {
            ...projectSnapshot.data(), deleted: true,
            deletedAt: serverTimestamp(), updatedAt: serverTimestamp()
          });
        }
        const resourcesSnapshot = await getDocs(sharedProjectResourcesRef(db, id));
        for (let offset = 0; offset < resourcesSnapshot.docs.length; offset += 400) {
          const batch = writeBatch(db);
          for (const resource of resourcesSnapshot.docs.slice(offset, offset + 400)) batch.delete(resource.ref);
          await batch.commit();
        }
      }
      await runTransaction(db, async transaction => {
        const checklistReference = checklistRef(db, id);
        const householdReference = householdRef(db, id);
        const membershipReference = memberRef(db, id, user.uid);
        const [checklist, household, membership] = await Promise.all([
          transaction.get(checklistReference), transaction.get(householdReference),
          transaction.get(membershipReference)
        ]);
        if (household.exists() && household.data().ownerUid === user.uid) {
          if (!checklist.exists() || checklist.data()?.deleted !== true) {
            transaction.set(checklistReference, {
              items: [], name: "Deleted shared checklist", deleted: true,
              deletedAt: serverTimestamp(), updatedAt: serverTimestamp(), schemaVersion: 1
            });
          }
          const oldCount = Number.isInteger(household.data().memberCount) ? household.data().memberCount : 1;
          transaction.update(householdReference, { ownerUid: null, name: "Deleted shared checklist", memberCount: Math.max(0, oldCount - (membership.exists() ? 1 : 0)) });
        }
        if (membership.exists()) transaction.delete(membershipReference);
      });
    } catch (cleanupError) {
      // Preserve the original failure. If the project is already closed, add a
      // private recovery entry so the owner can finish cleanup on the next load.
      try {
        const incomplete = await getDoc(sharedProjectRef(db, id));
        if (incomplete.exists() && incomplete.data()?.deleted === true && incomplete.data()?.ownerUid === user.uid) {
          await runTransaction(db, async transaction => {
            const indexSnapshot = await transaction.get(indexReference);
            const existing = indexSnapshot.exists() ? indexSnapshot.data() : {};
            const entries = Array.isArray(existing.workspaces) ? existing.workspaces : [];
            if (!entries.some(entry => entry?.id === id)) {
              transaction.set(indexReference, {
                ...existing,
                workspaces: [...entries, { id, name: safeName, type: "project" }],
                updatedAt: serverTimestamp()
              });
            }
          });
        }
      } catch (recoveryError) {
        // No safe recovery record could be written; leave the tombstone closed.
      }
    }
    throw error;
  }
}

/** Read a shared project and its typed resource records for an authorized member. */
export async function loadSharedProject(db, projectId) {
  const projectSnapshot = await getDoc(sharedProjectRef(db, projectId));
  if (!projectSnapshot.exists()) return null;
  const project = projectSnapshot.data();
  if (project?.deleted === true) return { ...project, id: projectId, deleted: true, resources: [] };
  const resourcesSnapshot = await getDocs(sharedProjectResourcesRef(db, projectId));
  return { ...project, id: projectId,
    resources: resourcesSnapshot.docs
      .filter(snapshot => snapshot.data()?.deleted !== true)
      .map(snapshot => ({ id: snapshot.id, ...snapshot.data() }))
      .sort((first, second) => Number(first.order ?? 0) - Number(second.order ?? 0))
  };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const itemIds = items => items.map(item => item.id);

/**
 * Three-way merge: last server version, local edits, and latest transaction
 * snapshot. Changes to different items/fields are combined. If both people
 * edit the same field, the latest server value wins. A remote deletion wins
 * over a locally unchanged item.
 */
export function mergeItems(baseItems, localItems, remoteItems) {
  const base = new Map(baseItems.map(item => [item.id, item]));
  const local = new Map(localItems.map(item => [item.id, item]));
  const remote = new Map(remoteItems.map(item => [item.id, item]));
  const merged = new Map(remoteItems.map(item => [item.id, { ...item }]));

  for (const [id, original] of base) {
    const mine = local.get(id);
    const theirs = remote.get(id);

    if (!mine) {
      if (theirs && same(theirs, original)) merged.delete(id);
      continue;
    }
    if (same(mine, original)) continue;

    if (!theirs) {
      merged.set(id, { ...mine });
      continue;
    }
    if (same(theirs, original)) {
      merged.set(id, { ...mine });
      continue;
    }

    const combined = { ...theirs };
    const keys = new Set([...Object.keys(original), ...Object.keys(mine)]);
    for (const key of keys) {
      if (!same(mine[key], original[key]) &&
          (same(theirs[key], original[key]) || same(theirs[key], mine[key]))) {
        if (key in mine) combined[key] = mine[key];
        else delete combined[key];
      }
    }
    merged.set(id, combined);
  }

  // Keep newly added items from both devices.
  for (const [id, item] of local) {
    if (!base.has(id) && !merged.has(id)) merged.set(id, { ...item });
  }

  // Honour a local reorder only if the remote order has not also changed.
  const baseIds = itemIds(baseItems);
  const localBaseOrder = itemIds(localItems).filter(id => base.has(id));
  const remoteBaseOrder = itemIds(remoteItems).filter(id => base.has(id));
  const localReordered = !same(localBaseOrder, baseIds.filter(id => local.has(id)));
  const remoteReordered = !same(remoteBaseOrder, baseIds.filter(id => remote.has(id)));
  const preferred = localReordered && !remoteReordered
    ? itemIds(localItems).filter(id => merged.has(id))
    : itemIds(remoteItems).filter(id => merged.has(id));

  for (const id of merged.keys()) if (!preferred.includes(id)) preferred.push(id);
  return preferred.map(id => merged.get(id)).filter(Boolean);
}
