/** Persisted sign-off only. Legacy same-actor records have no owner attestation. */
export function hasPolicyApproval(author: unknown, reviewer: unknown, ownerApproved?: unknown): boolean {
  return typeof author === "string" && !!author.trim() && typeof reviewer === "string" && !!reviewer.trim()
    && (author !== reviewer || ownerApproved === true);
}
