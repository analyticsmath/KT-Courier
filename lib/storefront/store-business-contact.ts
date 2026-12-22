/** Drafts may have incomplete contacts. Completed merchant readiness must use
 * the actual store's named contact, business email and reachable phone field.
 * This is a structural check, not proof of a successful verification call. */
export function validStoreBusinessPhone(raw: string | null | undefined): boolean {
  const value = raw?.trim() ?? "";
  return /^[+()0-9 .-]+$/.test(value) && /^[0-9]{7,15}$/.test(value.replace(/[^0-9]/g, ""));
}

export function hasCompleteStoreBusinessContact(store: {
  contactName?: string | null;
  contactEmail?: string | null;
  contactPhone?: string | null;
}): boolean {
  return [...(store.contactName?.trim() ?? "")].length >= 2 &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(store.contactEmail?.trim() ?? "") &&
    validStoreBusinessPhone(store.contactPhone);
}
