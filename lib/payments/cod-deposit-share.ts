/** Stored share of the authoritative total, at the precision of PaymentMethodPolicy.
 * Both components remain positive; no new full cash or full-online-as-COD. */
export function validCodDepositShare(value: unknown): boolean {
  if (value == null) return false;
  const text = String(value);
  return /^0\.\d{1,4}$/.test(text) && Number(text) > 0 && Number(text) < 1;
}

/** Existing 50/50 approvals pre-date explicit share binding. Alternate shares
 * require the independently approved version to name the exact stored value. */
export function reviewedCodDepositShare(value: unknown, evidence: unknown): boolean {
  if (!validCodDepositShare(value)) return false;
  const recorded = evidence && typeof evidence === "object" && !Array.isArray(evidence)
    ? (evidence as Record<string, unknown>).approvedDepositPercent : undefined;
  if (recorded === undefined) return Number(String(value)) === 0.5;
  return typeof recorded === "string" && validCodDepositShare(recorded) && Number(recorded) === Number(String(value));
}
