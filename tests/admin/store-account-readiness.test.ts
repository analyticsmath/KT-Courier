import { expect, it } from "vitest";
import { accountApprovalBlockers } from "@/lib/admin/store-account-readiness";

const store = { name: "Bakery", ownerUser: { status: "ACTIVE", emailVerifiedAt: new Date(), storeProfile: null },
  contactPhone: null, contactEmail: null };
it("requires only one reachable business contact for account approval", () => {
  expect(accountApprovalBlockers(store)).toEqual(["BUSINESS_CONTACT_MISSING"]);
  expect(accountApprovalBlockers({ ...store, contactPhone: "+27 123456789" })).toEqual([]);
  expect(accountApprovalBlockers({ ...store, contactEmail: "store@example.test" })).toEqual([]);
  expect(accountApprovalBlockers({ ...store, ownerUser: { ...store.ownerUser,
    storeProfile: { businessPhone: null, businessEmail: "store@example.test" } } })).toEqual([]);
});
it("lists all owner blockers without treating checkout setup as an account prerequisite", () => {
  expect(accountApprovalBlockers({ ...store, ownerUser: null })).toEqual(["STORE_OWNER_MISSING", "BUSINESS_CONTACT_MISSING"]);
  expect(accountApprovalBlockers({ ...store, contactEmail: "store@example.test",
    ownerUser: { ...store.ownerUser, status: "SUSPENDED", emailVerifiedAt: null } }))
    .toEqual(["OWNER_ACCOUNT_NOT_ACTIVE", "OWNER_EMAIL_NOT_VERIFIED"]);
});

it("rejects malformed numbers and ambiguous legacy contacts", () => {
  expect(accountApprovalBlockers({ ...store, contactPhone: "wrong 12345678" })).toEqual(["BUSINESS_CONTACT_MISSING"]);
  expect(accountApprovalBlockers({ ...store, ownerUser: { ...store.ownerUser, _count: { ownedStores: 2 },
    storeProfile: { businessPhone: "0115550123", businessEmail: "first@example.test" } } })).toEqual(["BUSINESS_CONTACT_MISSING"]);
});
