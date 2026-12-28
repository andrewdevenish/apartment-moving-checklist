/*
 * Shared-workspace helpers.
 *
 * A checklist stays in the same compact array format as the personal planner.
 * Merge by item ID so concurrent edits to different items or fields are kept.
 * If both people edit the same field, the transaction that commits last wins.
 */

function sameValue(first, second) {
  return JSON.stringify(first) === JSON.stringify(second);
}

function mapById(items) {
  return new Map(items.map(item => [item.id, item]));
}

/**
 * Merge local and remote changes relative to the last common server version.
 * A concurrent edit beats a deletion so a changed item is not silently lost.
 */
export function mergeChecklist(baseItems, localItems, remoteItems) {
  const base = mapById(baseItems);
  const local = mapById(localItems);
  const remote = mapById(remoteItems);
  const allIds = new Set([...base.keys(), ...local.keys(), ...remote.keys()]);
  const merged = new Map();

  for (const id of allIds) {
    const before = base.get(id);
    const localItem = local.get(id);
    const remoteItem = remote.get(id);
    const localChanged = !sameValue(localItem, before);
    const remoteChanged = !sameValue(remoteItem, before);

    if (!localChanged) {
      if (remoteItem) merged.set(id, { ...remoteItem });
      continue;
    }
    if (!remoteChanged) {
      if (localItem) merged.set(id, { ...localItem });
      continue;
    }
    if (!localItem && !remoteItem) continue;
    if (!localItem) {
      merged.set(id, { ...remoteItem });
      continue;
    }
    if (!remoteItem) {
      merged.set(id, { ...localItem });
      continue;
    }
    if (!before) {
      merged.set(id, { ...remoteItem, ...localItem });
      continue;
    }

    const combined = {};
    const fields = new Set([
      ...Object.keys(before),
      ...Object.keys(localItem),
      ...Object.keys(remoteItem)
    ]);

    for (const field of fields) {
      const baseValue = before[field];
      const localValue = localItem[field];
      const remoteValue = remoteItem[field];
      const localFieldChanged = !sameValue(localValue, baseValue);
      const remoteFieldChanged = !sameValue(remoteValue, baseValue);
      const chosen = localFieldChanged
        ? localValue
        : remoteFieldChanged
          ? remoteValue
          : baseValue;

      if (chosen !== undefined) combined[field] = chosen;
    }
    merged.set(id, combined);
  }

  // Keep a reorder made on one device. If both reorder, local order wins.
  const baseOrder = baseItems.map(item => item.id);
  const baseIds = new Set(baseOrder);
  const localOrder = localItems.map(item => item.id).filter(id => baseIds.has(id));
  const remoteOrder = remoteItems.map(item => item.id).filter(id => baseIds.has(id));
  const localReordered = !sameValue(localOrder, baseOrder);
  const firstOrder = localReordered ? localItems : remoteItems;
  const secondOrder = localReordered ? remoteItems : localItems;
  const orderedIds = [];

  for (const item of [...firstOrder, ...secondOrder, ...baseItems]) {
    if (merged.has(item.id) && !orderedIds.includes(item.id)) orderedIds.push(item.id);
  }
  return orderedIds.map(id => merged.get(id));
}

/** Generate a high-entropy invitation identifier. */
export function createInviteId() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return [...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

/** Add invitation parameters to the current GitHub Pages URL. */
export function createInviteUrl(workspaceId, inviteId) {
  const url = new URL(location.href);
  url.searchParams.set("join", workspaceId);
  url.searchParams.set("invite", inviteId);
  return url.toString();
}
