/*
 * Cost display and editing helpers.
 *
 * Costs are stored on each checklist item in Canadian dollars. While an input
 * is focused, update the totals without rebuilding the row; save on blur so
 * typing never loses keyboard focus.
 */

/** Format a value as Canadian currency. */
export function formatMoney(value) {
  return new Intl.NumberFormat("en-CA", {
    style: "currency",
    currency: "CAD"
  }).format(Number(value) || 0);
}

/** Recalculate both headline totals and their explanatory captions. */
export function updateCostSummary(items, getElement) {
  const remainingTotal = items
    .filter(item => item.status === "Need to buy")
    .reduce((sum, item) => sum + (Number(item.cost) || 0), 0);

  const potentialTotal = items.reduce(
    (sum, item) => sum + (Number(item.cost) || 0),
    0
  );

  const pricedCount = items.filter(
    item => item.cost !== "" && item.cost !== undefined && Number(item.cost) > 0
  ).length;

  const pricedToBuyCount = items.filter(
    item =>
      item.status === "Need to buy" &&
      item.cost !== "" &&
      item.cost !== undefined &&
      Number(item.cost) > 0
  ).length;

  getElement("remainingCost").textContent = formatMoney(remainingTotal);
  getElement("allCost").textContent = formatMoney(potentialTotal);
  getElement("pricedCount").textContent =
    `${pricedCount} item${pricedCount === 1 ? "" : "s"} have a potential purchase estimate`;
  getElement("remainingCostNote").textContent =
    `${pricedToBuyCount} priced item${pricedToBuyCount === 1 ? "" : "s"} marked Need to buy; blank prices are not included.`;
}

/**
 * Attach the cost input handlers after each render.
 *
 * The input event updates the live totals only. The blur event commits the
 * value to local storage and cloud sync; only cost-group mode needs a rerender.
 */
export function attachCostInputs({
  getItems,
  save,
  render,
  getGroupByMode,
  refreshSummary
}) {
  document.querySelectorAll("[data-cost]").forEach(input => {
    input.oninput = () => {
      const item = getItems().find(entry => entry.id === input.dataset.cost);
      if (!item) return;

      item.cost = input.value === ""
        ? ""
        : Math.max(0, Number(input.value) || 0);

      refreshSummary();
    };

    input.onblur = () => {
      const item = getItems().find(entry => entry.id === input.dataset.cost);
      if (!item) return;

      item.cost = input.value === ""
        ? ""
        : Math.max(0, Number(input.value) || 0);

      save();

      if (getGroupByMode() === "cost") {
        render();
      }
    };
  });
}
