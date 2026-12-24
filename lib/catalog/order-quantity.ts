// Cart lines count whole sellable units. The amount inside a pack is independent.
export const MAX_ORDER_LINE_QUANTITY = 99;
type QuantitySource = { minimumQuantity?: unknown; quantityStep?: unknown };

export function orderQuantities(source?: QuantitySource | null) {
  const minimumQuantity = Math.max(1, Math.ceil(Number(source?.minimumQuantity ?? 1)));
  const quantityStep = Math.max(1, Math.ceil(Number(source?.quantityStep ?? 1)));
  return { minimumQuantity, quantityStep };
}

export function quantityControls(source: QuantitySource | null, quantity: number) {
  const { minimumQuantity, quantityStep } = orderQuantities(source);
  const offset = (quantity - minimumQuantity) / quantityStep;
  const previous = minimumQuantity + (Math.ceil(offset) - 1) * quantityStep;
  const next = minimumQuantity + Math.max(0, Math.floor(offset) + 1) * quantityStep;
  return {
    valid: quantity >= minimumQuantity && quantity <= MAX_ORDER_LINE_QUANTITY && Number.isInteger(offset),
    previous: previous >= minimumQuantity ? previous : null,
    next: next <= MAX_ORDER_LINE_QUANTITY ? next : null,
  };
}
