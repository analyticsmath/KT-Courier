import { describe, expect, it } from "vitest";
import { hasCompleteStoreBusinessContact, validStoreBusinessPhone } from "@/lib/storefront/store-business-contact";
import { activePublicStoreDocumentSql, activePublicProductDocumentSql } from "@/lib/storefront/sql-store-publication";
import { StoreSignupSchema } from "@/lib/validation/auth";
import { StoreProfileUpdateSchema } from "@/lib/validation/profile";
const contact = { contactName: "Store owner", contactEmail: "owner@example.test", contactPhone: "+27 (82) 000 1234" };
describe("complete merchant contact authority", () => {
  it("requires all three actual business contact fields, without treating an email alone as a complete submission", () => {
    expect(hasCompleteStoreBusinessContact(contact)).toBe(true);
    for (const key of ["contactName", "contactEmail", "contactPhone"] as const) {
      expect(hasCompleteStoreBusinessContact({ ...contact, [key]: "" })).toBe(false);
    }
    expect(hasCompleteStoreBusinessContact({ ...contact, contactEmail: "invalid@test" })).toBe(false);
    expect(hasCompleteStoreBusinessContact({ ...contact, contactName: "  " })).toBe(false);
    expect(validStoreBusinessPhone("call us")).toBe(false);
  });
  it("preserves explicit draft clearing and rejects malformed non-empty business phones", () => {
    expect(StoreProfileUpdateSchema.safeParse({ businessPhone: "" }).success).toBe(true);
    expect(StoreProfileUpdateSchema.safeParse({ businessPhone: "fake" }).success).toBe(false);
    const draft = { accountType: "STORE", storeName: "Draft shop", contactPerson: "Owner here", email: "owner@example.test", phone: "0821234567", password: "Strongpassword1!", confirmPassword: "Strongpassword1!" };
    expect(StoreSignupSchema.safeParse(draft).success).toBe(true);
    expect(StoreSignupSchema.safeParse({ ...draft, storeName: "  " }).success).toBe(false);
    expect(StoreSignupSchema.safeParse({ ...draft, contactPerson: "  " }).success).toBe(false);
    expect(StoreSignupSchema.safeParse({ ...draft, phone: "hello" }).success).toBe(false);
  });
  it.each([activePublicStoreDocumentSql, activePublicProductDocumentSql])("uses matching contact conditions on public catalogue and storefront queries", fragment => {
    expect(fragment.sql).toContain('store."contactName"');
    expect(fragment.sql).toContain('store."contactEmail"');
    expect(fragment.sql).toContain('store."contactPhone"');
    expect(fragment.sql).toContain("'^[0-9]{7,15}$'");
  });
});
