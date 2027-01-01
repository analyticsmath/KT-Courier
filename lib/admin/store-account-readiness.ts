/** Account approval needs one reachable contact. Checkout checks the full profile separately. */
type AccountFacts = {
  name: string;
  contactEmail: string | null;
  contactPhone: string | null;
  ownerUser: {
    status: string;
    emailVerifiedAt: Date | null;
    storeProfile: { businessEmail: string | null; businessPhone: string | null } | null;
  } | null;
};

export const accountRemedies = {
  STORE_NAME_MISSING: "Enter the store name.",
  STORE_OWNER_MISSING: "Link the owner to this store.",
  OWNER_ACCOUNT_NOT_ACTIVE: "The owner needs an active account.",
  OWNER_EMAIL_NOT_VERIFIED: "Ask the owner to verify their sign-in email.",
  BUSINESS_CONTACT_MISSING: "Add a reachable business email or phone number.",
} as const;

export function accountApprovalBlockers(store: AccountFacts) {
  const blockers: (keyof typeof accountRemedies)[] = [];
  if (!store.name.trim()) blockers.push("STORE_NAME_MISSING");
  const owner = store.ownerUser;
  if (!owner) blockers.push("STORE_OWNER_MISSING");
  else {
    if (owner.status !== "ACTIVE") blockers.push("OWNER_ACCOUNT_NOT_ACTIVE");
    if (!owner.emailVerifiedAt) blockers.push("OWNER_EMAIL_NOT_VERIFIED");
  }
  const email = (store.contactEmail ?? owner?.storeProfile?.businessEmail ?? "").trim();
  const phone = store.contactPhone ?? owner?.storeProfile?.businessPhone ?? "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && phone.replace(/\D/g, "").length < 7) blockers.push("BUSINESS_CONTACT_MISSING");
  return blockers;
}
