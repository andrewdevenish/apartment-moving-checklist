/*
 * Shared household workspaces.
 *
 * Each household has a private membership list and a shared checklist document.
 * Invitation tokens contain 256 bits of randomness and live in the URL fragment,
 * which is not sent to the hosting server in HTTP requests.
 */
import { doc, collection, getDoc, setDoc, serverTimestamp, runTransaction } from "./firebase.js";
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
  });

  await setDoc(householdRef(db, id), {
    ownerUid: user.uid,
    name: safeName,
    createdAt: serverTimestamp(),
    schemaVersion: 1,
    memberCount: 1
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
  const [sharedChecklist, household] = await Promise.all([
    getDoc(checklistRef(db, workspaceId)),
    getDoc(householdRef(db, workspaceId))
  ]);
  if (!sharedChecklist.exists() || sharedChecklist.data().deleted === true || !household.exists()) {
    throw new Error("This shared checklist has been deleted.");
  }
  const memberCount = household.data().memberCount;
  if (!Number.isInteger(memberCount)) {
    throw new Error("This shared checklist needs a valid member count before it can accept invitations. Create a new shared checklist to use invitations.");
  }
  if (memberCount >= 10) {
    throw new Error("This shared checklist already has its maximum of 10 users.");
  }

  const token = createToken();
  const inviteReference = doc(db, "householdInvites", token);
  const trackingReference = doc(db, "users", user.uid, "createdInvites", token);

  // Store the invitation and a private owner-side reference atomically. This
  // lets account deletion revoke outstanding invitations without listing the
  // global invitation collection.
  await runTransaction(db, async transaction => {
    transaction.set(inviteReference, {
      workspaceId,
      createdBy: user.uid,
      createdAt: serverTimestamp(),
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
    });
    transaction.set(trackingReference, {
      workspaceId,
      createdAt: serverTimestamp()
    });
  });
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
    const [membership, householdSnapshot, indexSnapshot] = await Promise.all([
      transaction.get(membershipReference),
      transaction.get(householdReference),
      transaction.get(indexReference)
    ]);

    if (!householdSnapshot.exists()) {
      throw new Error("This shared checklist no longer exists.");
    }

    const household = householdSnapshot.data();
    const existingIndex = indexSnapshot.exists() ? indexSnapshot.data() : {};
    const entries = Array.isArray(existingIndex.workspaces) ? existingIndex.workspaces : [];
    const nextEntries = entries.filter(entry => entry && entry.id !== workspaceId);
    nextEntries.push({
      id: workspaceId,
      name: String(household.name || "Shared checklist").slice(0, 60),
      type: DEFAULT_CHECKLIST_TYPE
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

    // The client deliberately does not read the shared checklist before
    // joining: Firestore rules allow checklist reads only after membership.
    // The membership-create rule independently checks that the checklist is
    // not deleted and that the invitation is still valid.
    const storedCount = household.memberCount;
    const currentCount = Number.isInteger(storedCount)
      ? storedCount
      : Number.isInteger(invite.memberCountAtCreation) ? invite.memberCountAtCreation : 10;
    if (currentCount >= 10) {
      throw new Error("This shared checklist already has its maximum of 10 users.");
    }

    transaction.set(membershipReference, {
      role: "member",
      inviteToken: token,
      joinedAt: serverTimestamp()
    });
    transaction.update(householdReference, { memberCount: currentCount + 1 });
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
