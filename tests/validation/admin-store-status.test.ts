import { describe, expect, it } from "vitest";
import { StoreStatusUpdateSchema, AdminStoreUpdateSchema } from "@/lib/validation/admin";
describe("store status changes", () => {
  it.each(["SUSPENDED", "DISABLED"] as const)("requires an audited reason for %s", status => {
    expect(StoreStatusUpdateSchema.safeParse({ status }).success).toBe(false);
    expect(StoreStatusUpdateSchema.safeParse({ status, reason: "Unpaid" }).success).toBe(false);
    expect(StoreStatusUpdateSchema.safeParse({ status, reason: "Repeated unpaid delivery invoices" }).success).toBe(true);
  });
  it("preserves legacy reason-omitted approvals while rejecting blank or trivial approval reasons when supplied", () => {
    expect(StoreStatusUpdateSchema.safeParse({ status: "ACTIVE" }).success).toBe(true);
    expect(StoreStatusUpdateSchema.safeParse({ status: "ACTIVE", reason: "" }).success).toBe(false);
    expect(StoreStatusUpdateSchema.safeParse({ status: "ACTIVE", reason: "ok" }).success).toBe(false);
    expect(StoreStatusUpdateSchema.safeParse({ status: "ACTIVE", reason: "Verified owner email and phone contact details" }).success).toBe(true);
  });
  it("denies direct status and featured changes through generic store updates", () => {
    expect(AdminStoreUpdateSchema.safeParse({ status: "DISABLED" }).success).toBe(false);
    expect(AdminStoreUpdateSchema.safeParse({ featured: true }).success).toBe(false);
    expect(AdminStoreUpdateSchema.safeParse({ name: "New store title" }).success).toBe(true);
  });
  it("rejects arbitrary fields", () => {
    expect(StoreStatusUpdateSchema.safeParse({ status: "DISABLED", reason: "Repeated unpaid delivery invoices", userId: "victim" }).success).toBe(false);
  });
});

it("binds a status change to a valid review timestamp and previous status", () => {
  const data = { status: "ACTIVE", expectedStatus: "PENDING", expectedUpdatedAt: "2027-01-01T10:00:00.000Z" };
  expect(StoreStatusUpdateSchema.parse(data)).toEqual(data);
  expect(StoreStatusUpdateSchema.safeParse({ ...data, expectedStatus: "VERIFIED" }).success).toBe(false);
  expect(StoreStatusUpdateSchema.safeParse({ ...data, expectedUpdatedAt: "yesterday" }).success).toBe(false);
});
