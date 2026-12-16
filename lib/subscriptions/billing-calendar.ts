/** A monthly billing boundary never overflows into the following month.
 * Preserve the original billing day when a shorter month requires clamping.
 * All calculations use UTC and retain the billing time and milliseconds.
 */
export function nextMonthlyBillingBoundary(start: Date, anchorDay = start.getUTCDate()): Date {
  if (!Number.isFinite(start.getTime()) || !Number.isInteger(anchorDay) || anchorDay < 1 || anchorDay > 31) {
    throw new RangeError("Invalid subscription billing boundary.");
  }
  const next = new Date(start.getTime());
  next.setUTCDate(1);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const lastDay = new Date(next.getTime());
  lastDay.setUTCMonth(lastDay.getUTCMonth() + 1, 0);
  next.setUTCDate(Math.min(anchorDay, lastDay.getUTCDate()));
  return next;
}
