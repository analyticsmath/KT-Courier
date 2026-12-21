import { Prisma } from "@prisma/client";

export class AdminWalletReversalError extends Error {
  constructor(readonly code: "INVALID_REVERSAL" | "UNAUTHORIZED" | "GRANT_NOT_FOUND" | "GRANT_NOT_REVERSIBLE", message: string) {
    super(message);
    this.name = "AdminWalletReversalError";
  }
}

export function validateAdminWalletReversal(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new AdminWalletReversalError("INVALID_REVERSAL", "A wallet grant correction request is required.");
  }
  const data = input as Record<string, unknown>;
  if (Object.keys(data).some(key => !["grantReference", "reason", "operationId"].includes(key)) ||
      typeof data.grantReference !== "string" || !/^LJ-[A-Fa-f0-9]{8}(?:-[A-Fa-f0-9]{4}){3}-[A-Fa-f0-9]{12}$/.test(data.grantReference)) {
    throw new AdminWalletReversalError("INVALID_REVERSAL", "Select an original wallet grant journal.");
  }
  if (typeof data.reason !== "string" || data.reason.trim().length < 12 || data.reason.trim().length > 220) {
    throw new AdminWalletReversalError("INVALID_REVERSAL", "A meaningful correction reason of 12–220 characters is required.");
  }
  if (typeof data.operationId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:_-]{7,95}$/.test(data.operationId)) {
    throw new AdminWalletReversalError("INVALID_REVERSAL", "A stable operation identifier is required.");
  }
  return Object.freeze({ grantReference: data.grantReference.toUpperCase(), reason: data.reason.trim(), operationId: data.operationId });
}

/** Funds are fungible. Do not take other credits to recover a spent grant.
 * Older grants without a debit watermark are reversible only if there has
 * never been a debit on the available account. */
export function isUntouchedAdminWalletGrant(
  debitTotalAtGrant: unknown, debitTotalNow: Prisma.Decimal,
  available: Prisma.Decimal, amount: Prisma.Decimal,
): boolean {
  const baseline = debitTotalAtGrant === undefined ? "0.00" : debitTotalAtGrant;
  return typeof baseline === "string" && /^\d+\.\d{2}$/.test(baseline) &&
    amount.gt(0) && debitTotalNow.equals(baseline) && available.gte(amount);
}
