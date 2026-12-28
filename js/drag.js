/*
 * Manual checklist reordering.
 *
 * Dragging is available only in category grouping with category sorting.
 * Items can never cross category boundaries. Touch and pen users must hold
 * the grip briefly before dragging, reducing accidental drags while scrolling.
 */

export function createDragController({ getItems, save, render, notify }) {
  /** Move one item before or after another item in the same category. */
  function reorderItemRelative(sourceId, targetId, insertAfter) {
    if (!sourceId || !targetId || sourceId === targetId) return false;

    const items = getItems();
    const sourceIndex = items.findIndex(item => item.id === sourceId);
    const targetIndex = items.findIndex(item => item.id === targetId);

    if (sourceIndex < 0 || targetIndex < 0) return false;

    const source = items[sourceIndex];
    const target = items[targetIndex];

    if (source.cat !== target.cat) return false;

    const [movedItem] = items.splice(sourceIndex, 1);
    const newTargetIndex = items.findIndex(item => item.id === targetId);

    if (newTargetIndex < 0) {
      items.splice(sourceIndex, 0, movedItem);
      return false;
    }

    items.splice(newTargetIndex + (insertAfter ? 1 : 0), 0, movedItem);
    save();
    render();
    return true;
  }

  /** Move an item using the visible up/down controls or keyboard. */
  function moveItemWithinVisibleCategory(itemId, direction, visibleIds) {
    const items = getItems();
    const item = items.find(entry => entry.id === itemId);
    const visibleIndex = visibleIds.indexOf(itemId);

    if (!item || visibleIndex < 0 || visibleIds.length === 0) return false;

    let targetId = null;
    let insertAfter = false;

    if (direction === "up") {
      targetId = visibleIndex > 0
        ? visibleIds[visibleIndex - 1]
        : items.find(entry => entry.cat === item.cat)?.id || null;
    } else if (direction === "down") {
      targetId = visibleIndex < visibleIds.length - 1
        ? visibleIds[visibleIndex + 1]
        : [...items].reverse().find(entry => entry.cat === item.cat)?.id || null;
      insertAfter = true;
    } else {
      return false;
    }

    if (!targetId || targetId === itemId) return false;

    const moved = reorderItemRelative(itemId, targetId, insertAfter);
    if (moved) notify(`${item.name} moved ${direction}`);
    return moved;
  }

  /**
   * Attach drag listeners to the currently rendered rows.
   * Called after every render because rendering replaces the row elements.
   */
  function attachDragHandlers() {
    const list = getItems();

    let pointerId = null;
    let draggedItemId = null;
    let dragStarted = false;
    let startX = 0;
    let startY = 0;
    let pointerX = 0;
    let pointerY = 0;
    let targetItemId = null;
    let insertAfter = false;
    let autoScrollFrame = 0;
    let holdTimer = 0;
    let holdArmed = false;
    let requiresHold = false;
    let sourceHandle = null;
    let dragGhost = null;
    let grabOffsetX = 0;
    let grabOffsetY = 0;

    /** Remove the insertion line from every row. */
    function clearDragMarkers() {
      document.querySelectorAll(".item").forEach(row => {
        row.classList.remove("drag-over-before", "drag-over-after");
      });
    }

    /** Remove temporary drag visuals and cancel any pending hold timer. */
    function clearDragVisuals() {
      if (holdTimer) {
        clearTimeout(holdTimer);
        holdTimer = 0;
      }

      if (dragGhost) {
        dragGhost.remove();
        dragGhost = null;
      }

      clearDragMarkers();

      document.querySelectorAll(".item").forEach(row => {
        row.classList.remove("dragging");
      });

      document.querySelectorAll(".drag-handle").forEach(handle => {
        handle.classList.remove("is-dragging", "is-armed");
      });

      document.querySelectorAll(".reorder-tools").forEach(tools => {
        tools.classList.remove("is-armed");
      });
    }

    /** Keep the floating preview within the visible browser window. */
    function positionDragGhost(x, y) {
      if (!dragGhost) return;

      const width = dragGhost.offsetWidth || 0;
      const height = dragGhost.offsetHeight || 0;
      const maxLeft = Math.max(4, window.innerWidth - width - 4);
      const maxTop = Math.max(4, window.innerHeight - height - 4);
      const left = Math.max(4, Math.min(x - grabOffsetX, maxLeft));
      const top = Math.max(4, Math.min(y - grabOffsetY, maxTop));

      dragGhost.style.transform =
        `translate3d(${left}px, ${top}px, 0) rotate(1deg) scale(.985)`;
    }

    /** Create a non-interactive visual copy of the row being moved. */
    function createDragGhost(handle, x, y) {
      const row = handle.closest(".item[data-item-id]");
      if (!row) return;

      const rect = row.getBoundingClientRect();
      grabOffsetX = Math.max(0, Math.min(rect.width, x - rect.left));
      grabOffsetY = Math.max(0, Math.min(rect.height, y - rect.top));

      const ghost = row.cloneNode(true);
      ghost.classList.remove("dragging", "drag-over-before", "drag-over-after");
      ghost.classList.add("drag-ghost");
      ghost.removeAttribute("data-item-id");
      ghost.setAttribute("aria-hidden", "true");

      // A cloned row must not duplicate IDs or expose active controls.
      ghost.querySelectorAll("[id]").forEach(element => {
        element.removeAttribute("id");
      });
      ghost.querySelectorAll(".move-buttons").forEach(element => element.remove());
      ghost.querySelectorAll(".drag-handle").forEach(element => {
        element.classList.remove("is-armed", "is-dragging");
      });
      ghost.querySelectorAll("button, input, select, textarea, a").forEach(element => {
        element.tabIndex = -1;
        if ("disabled" in element) element.disabled = true;
      });

      ghost.style.width = `${rect.width}px`;
      ghost.style.height = `${rect.height}px`;
      document.body.appendChild(ghost);

      dragGhost = ghost;
      positionDragGhost(x, y);
    }

    /** Work out which same-category row the dragged item would be placed beside. */
    function updateDragTarget(x, y) {
      targetItemId = null;
      insertAfter = false;
      clearDragMarkers();

      if (!dragStarted || !draggedItemId) return;

      const sourceRow = [...document.querySelectorAll(".item[data-item-id]")]
        .find(row => row.dataset.itemId === draggedItemId);
      const sourceItem = list.find(item => item.id === draggedItemId);
      const sourceGroup = sourceRow?.closest(".group-items");

      if (!sourceItem || !sourceGroup) return;

      const groupRows = [...sourceGroup.querySelectorAll(".item[data-item-id]")];
      if (groupRows.length === 0) return;

      const hit = document.elementFromPoint(x, y);
      const hitRow = hit?.closest(".item[data-item-id]");
      let targetRow = null;

      if (hitRow) {
        if (!sourceGroup.contains(hitRow)) return;
        targetRow = hitRow;
      } else {
        if (!document.getElementById("list").contains(hit)) return;

        const firstRect = groupRows[0].getBoundingClientRect();
        const lastRect = groupRows[groupRows.length - 1].getBoundingClientRect();

        if (y < firstRect.top) {
          targetRow = groupRows[0];
        } else if (y > lastRect.bottom) {
          targetRow = groupRows[groupRows.length - 1];
          insertAfter = true;
        } else {
          return;
        }
      }

      if (targetRow.dataset.itemId === draggedItemId) return;

      const targetItem = list.find(item => item.id === targetRow.dataset.itemId);
      if (!targetItem || targetItem.cat !== sourceItem.cat) return;

      if (hitRow) {
        const rect = targetRow.getBoundingClientRect();
        insertAfter = y >= rect.top + rect.height / 2;
      }

      targetItemId = targetRow.dataset.itemId;
      targetRow.classList.add(insertAfter ? "drag-over-after" : "drag-over-before");
    }

    /** Scroll the page when a drag approaches the top or bottom edge. */
    function autoScrollWhileDragging() {
      if (pointerId === null || !dragStarted) return;

      const edgeSize = 76;
      const maxStep = 16;
      let scrollDelta = 0;

      if (pointerY < edgeSize) {
        scrollDelta = -Math.ceil((edgeSize - pointerY) / edgeSize * maxStep);
      } else if (pointerY > window.innerHeight - edgeSize) {
        scrollDelta = Math.ceil(
          (pointerY - (window.innerHeight - edgeSize)) / edgeSize * maxStep
        );
      }

      if (scrollDelta) {
        window.scrollBy(0, scrollDelta);
        positionDragGhost(pointerX, pointerY);
        updateDragTarget(pointerX, pointerY);
      }

      autoScrollFrame = requestAnimationFrame(autoScrollWhileDragging);
    }

    /** Finish or cancel the active pointer gesture and persist a valid drop. */
    function finishPointerDrag(event, commit) {
      if (pointerId === null || (event && event.pointerId !== pointerId)) return;

      if (commit && dragStarted) {
        pointerX = event.clientX;
        pointerY = event.clientY;
        updateDragTarget(pointerX, pointerY);
      }

      const sourceId = draggedItemId;
      const destinationId = targetItemId;
      const placeAfter = insertAfter;

      if (autoScrollFrame) cancelAnimationFrame(autoScrollFrame);
      autoScrollFrame = 0;

      document.body.classList.remove("reordering");
      clearDragVisuals();

      pointerId = null;
      draggedItemId = null;
      dragStarted = false;
      holdArmed = false;
      requiresHold = false;
      sourceHandle = null;
      targetItemId = null;
      insertAfter = false;
      grabOffsetX = 0;
      grabOffsetY = 0;

      if (commit && sourceId && destinationId) {
        reorderItemRelative(sourceId, destinationId, placeAfter);
      }
    }

    // Pointer Events provide one implementation for mouse, touch, and pen.
    document.querySelectorAll(".drag-handle").forEach(handle => {
      handle.onpointerdown = event => {
        if (
          pointerId !== null ||
          event.isPrimary === false ||
          (event.pointerType === "mouse" && event.button !== 0)
        ) {
          return;
        }

        const row = handle.closest(".item[data-item-id]");
        if (!row) return;

        pointerId = event.pointerId;
        draggedItemId = row.dataset.itemId;
        sourceHandle = handle;
        startX = pointerX = event.clientX;
        startY = pointerY = event.clientY;
        dragStarted = false;
        targetItemId = null;
        requiresHold = event.pointerType !== "mouse";
        holdArmed = !requiresHold;

        handle.focus({ preventScroll: true });

        try {
          handle.setPointerCapture(event.pointerId);
        } catch (error) {
          pointerId = null;
          draggedItemId = null;
          sourceHandle = null;
          return;
        }

        if (requiresHold) {
          const activePointerId = event.pointerId;

          holdTimer = setTimeout(() => {
            if (
              pointerId !== activePointerId ||
              dragStarted ||
              !sourceHandle
            ) {
              return;
            }

            holdTimer = 0;
            holdArmed = true;
            sourceHandle.classList.add("is-armed");
            sourceHandle.closest(".reorder-tools")?.classList.add("is-armed");
          }, 320);
        }

        event.preventDefault();
      };

      handle.onpointermove = event => {
        if (event.pointerId !== pointerId) return;

        pointerX = event.clientX;
        pointerY = event.clientY;

        const distance = Math.hypot(event.clientX - startX, event.clientY - startY);

        // Before the hold timer finishes, movement cancels the gesture so the
        // user can still scroll the page normally.
        if (requiresHold && !holdArmed) {
          if (distance > 12) finishPointerDrag(event, false);
          return;
        }

        if (!dragStarted && distance < 6) return;

        if (!dragStarted) {
          if (holdTimer) {
            clearTimeout(holdTimer);
            holdTimer = 0;
          }

          dragStarted = true;
          handle.classList.add("is-dragging");
          handle.closest(".item").classList.add("dragging");
          document.body.classList.add("reordering");

          createDragGhost(handle, pointerX, pointerY);
          autoScrollFrame = requestAnimationFrame(autoScrollWhileDragging);
        }

        event.preventDefault();
        positionDragGhost(pointerX, pointerY);
        updateDragTarget(pointerX, pointerY);
      };

      handle.onpointerup = event => finishPointerDrag(event, true);
      handle.onpointercancel = event => finishPointerDrag(event, false);
      handle.onlostpointercapture = event => finishPointerDrag(event, false);
    });

    // These larger buttons are easier to use on touchscreens and remain
    // available to keyboard users when drag-and-drop is inconvenient.
    document.querySelectorAll("[data-move-item]").forEach(button => {
      button.onclick = () => {
        const group = button.closest(".group-items");
        const visibleIds = group
          ? [...group.querySelectorAll(".item[data-item-id]")]
              .map(row => row.dataset.itemId)
          : [];

        moveItemWithinVisibleCategory(
          button.dataset.moveItem,
          button.dataset.moveDirection,
          visibleIds
        );
      };
    });
  }

  return { attachDragHandlers };
}
