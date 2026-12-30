/*
 * Shared household workspaces.
 *
 * Each household has a private membership list and a shared checklist document.
 * Invitation tokens contain 256 bits of randomness and live in the URL fragment,
 * which is not sent to the hosting server in HTTP requests.
 */
import { doc, collection, getDocs, getDoc, setDoc, serverTimestamp, runTransaction } from "./firebase.js";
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
  await setDoc(householdRef(db, id), {
    ownerUid: user.uid,
    name: String(name || "Moving household").trim().slice(0, 60),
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
    name: String(name || "Moving household").trim().slice(0, 60),
    type: DEFAULT_CHECKLIST_TYPE,
    updatedAt: serverTimestamp(),
    schemaVersion: 1
  });
  return id;
}

/** Create an invitation that expires after seven days. */
export async function createInvite(db, user, workspaceId) {
  const sharedChecklist = await getDoc(checklistRef(db, workspaceId));
  if (!sharedChecklist.exists() || sharedChecklist.data().deleted === true) {
    throw new Error("This shared checklist has been deleted.");
  }
  const members = await getDocs(collection(db, "households", workspaceId, "members"));
  if (members.size >= 10) {
    throw new Error("This shared checklist already has its maximum of 10 users.");
  }
  const token = createToken();
  await setDoc(doc(db, "householdInvites", token), {
    workspaceId,
    createdBy: user.uid,
    memberCountAtCreation: members.size,
    createdAt: serverTimestamp(),
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
  });
  return token;
}

/** Redeem an invite. Firestore rules independently validate the token. */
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

    const membershipReference = memberRef(db, invite.workspaceId, user.uid);
    const membership = await transaction.get(membershipReference);
    if (membership.exists()) return invite.workspaceId;

    if (invite.usedBy && invite.usedBy !== user.uid) {
      throw new Error("This invitation has already been used.");
    }

    // Increment the household counter atomically with membership creation.
    // Concurrent acceptances therefore retry against the latest count.
    const householdReference = householdRef(db, invite.workspaceId);
    const householdSnapshot = await transaction.get(householdReference);
    const sharedChecklistSnapshot = await transaction.get(checklistRef(db, invite.workspaceId));
    if (!householdSnapshot.exists() || !sharedChecklistSnapshot.exists() || sharedChecklistSnapshot.data().deleted === true) {
      throw new Error("This shared checklist no longer exists.");
    }
    const storedCount = householdSnapshot.data().memberCount;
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
    return invite.workspaceId;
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
