import { validStoreBusinessPhone } from "@/lib/storefront/store-business-contact";

/** Account approval needs one reachable contact. Checkout checks the full profile separately. */
type AccountFacts = {
  name: string;
  contactEmail: string | null;
  contactPhone: string | null;
  ownerUser: {
    status: string;
    emailVerifiedAt: Date | null;
    _count?: { ownedStores: number };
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
  const legacy = (owner?._count?.ownedStores ?? 1) === 1 ? owner?.storeProfile : null;
  const email = (store.contactEmail ?? legacy?.businessEmail ?? "").trim();
  const phone = store.contactPhone ?? legacy?.businessPhone ?? "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && !validStoreBusinessPhone(phone)) blockers.push("BUSINESS_CONTACT_MISSING");
  return blockers;
}
