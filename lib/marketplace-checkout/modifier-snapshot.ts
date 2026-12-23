import { parseZarToCents } from "./policy";

type Modifier = {
  groupReference: string;
  optionReference: string;
  optionName: string;
  quantity: number;
  priceDelta: string;
};

/** A matching aggregate price alone can hide swapped option charges. Match
 * the complete multiset without depending on the database's row order. */
export function sameModifierSelection(before: readonly Modifier[], current: readonly Modifier[]) {
  if (before.length !== current.length) return false;
  const remaining = [...before];
  for (const item of current) {
    const index = remaining.findIndex(old =>
      old.groupReference === item.groupReference && old.optionReference === item.optionReference &&
      old.quantity === item.quantity && parseZarToCents(old.priceDelta) === parseZarToCents(item.priceDelta) &&
      // Older records stored the option reference as a placeholder title.
      (old.optionName === item.optionName || old.optionName === old.optionReference));
    if (index < 0) return false;
    remaining.splice(index, 1);
  }
  return true;
}
