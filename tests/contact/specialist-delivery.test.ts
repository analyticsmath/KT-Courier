import { describe, expect, it, vi, beforeEach } from "vitest";
import { ContactFormSchema, canReviewSpecialistDelivery, SpecialistReviewSchema } from "@/lib/validation/contact";
import { publicServicePages } from "@/lib/public-services/service-page-registry";
import type { SpecialistDeliveryInput } from "@/lib/validation/contact";

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  findUniqueOrThrow: vi.fn(),
  updateMany: vi.fn(),
  create: vi.fn(),
  audit: vi.fn(),
  adminAlert: vi.fn(),
}));
vi.mock("@/lib/db/prisma", () => {
  const tx = {
    contactMessage: { findUnique: mocks.findUnique, findUniqueOrThrow: mocks.findUniqueOrThrow, updateMany: mocks.updateMany, create: mocks.create },
    adminActivityLog: { create: mocks.audit },
  };
  return { prisma: { ...tx, $transaction: (run: (t: typeof tx) => unknown) => run(tx) } };
});
vi.mock("@/lib/notifications/admin-alert-dispatch.service", () => ({ recordAdminAlertIntentInTx: mocks.adminAlert }));
vi.mock("@/lib/services/admin-activity.service", () => ({ recordAdminActivity: vi.fn() }));
import { createContactMessage, reviewSpecialistDelivery, updateContactMessageStatus } from "@/lib/services/admin-contact.service";

const intake: SpecialistDeliveryInput = {
  kind: "RECURRING", collectionLocality: "Johannesburg, South Africa", destinationLocality: "Pretoria, South Africa", collectionDate: "2027-01-20",
  pieceCount: 8, totalWeightKg: 70, frequency: "Each weekday", dimensions: "8 x 60 cm cartons", manualReviewAcknowledged: true, permittedContentsAcknowledged: true,
};
const body = { name: "Customer Example", email: "customer@example.invalid", message: "Packaged stock for transfer.", enquiryType: "specialist_delivery" as const, specialistDelivery: intake };
const row = { id: "request-1", ...body, phone: null, status: "NEW", specialistDecision: null, specialistReviewNote: null, specialistReviewedAt: null, specialistReviewedByUserId: null, specialistReviewVersion: 0, createdAt: new Date(), updatedAt: new Date() };
const decision = { decision: "CAPACITY_CONFIRMED" as const, version: 0, note: "Reviewed route and vehicle capacity." };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findUnique.mockResolvedValue(row);
  mocks.findUniqueOrThrow.mockResolvedValue({ ...row, specialistDecision: decision.decision, specialistReviewVersion: 1 });
  mocks.updateMany.mockResolvedValue({ count: 1 });
  mocks.create.mockResolvedValue(row);
});

describe("specialist review intake", () => {
  it("requires dedicated details, accurate dimensions, permitted contents and acknowledgement", () => {
    expect(ContactFormSchema.safeParse(body).success).toBe(true);
    for (const specialistDelivery of [undefined, { ...intake, frequency: undefined }, { ...intake, totalWeightKg: 0 }, { ...intake, pieceCount: 1.5 }, { ...intake, dimensions: "" }, { ...intake, manualReviewAcknowledged: false }, { ...intake, permittedContentsAcknowledged: false }]) {
      expect(ContactFormSchema.safeParse({ ...body, specialistDelivery }).success).toBe(false);
    }
    expect(ContactFormSchema.safeParse({ ...body, enquiryType: "general_support" }).success).toBe(false);
    expect(ContactFormSchema.safeParse({ ...body, enquiryType: "general_support", specialistDelivery: undefined }).success).toBe(true);
  });
  it("preserves structured details without creating a checkout", async () => {
    const parsed = ContactFormSchema.parse(body);
    const created = await createContactMessage(parsed);
    expect(mocks.create).toHaveBeenCalledWith({ data: expect.objectContaining({ enquiryType: "specialist_delivery", specialistDelivery: intake, status: "NEW" }) });
    expect(mocks.adminAlert).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: "NEW_SUPPORT_MESSAGE", adminPath: "/admin/contact-messages/request-1", metadata: { enquiryType: "specialist_delivery" } }));
    expect(created.specialistDelivery).toEqual(intake);
    expect(created.specialistDecision).toBeNull();
  });
  it("routes freight, moving and business to individual review", () => {
    for (const id of ["freight", "moving", "business"]) {
      const service = publicServicePages.find(x => x.id === id)!;
      expect(service.primaryAction.href).toContain("enquiry=specialist_delivery");
      expect(service.primaryActionIsQuote).toBe(false);
    }
  });
});

describe("specialist administrative review", () => {
  it("records an attributable review with an optimistic version and audit record", async () => {
    const result = await reviewSpecialistDelivery("reviewer", row.id, decision);
    expect(result).toHaveProperty("message.specialistReviewVersion", 1);
    expect(mocks.updateMany).toHaveBeenCalledWith({
      where: { id: row.id, specialistReviewVersion: 0, status: "NEW" },
      data: expect.objectContaining({ specialistDecision: "CAPACITY_CONFIRMED", specialistReviewedByUserId: "reviewer", specialistReviewVersion: { increment: 1 }, status: "READ" }),
    });
    expect(mocks.audit).toHaveBeenCalledWith({ data: expect.objectContaining({ entityId: row.id, actorUserId: "reviewer", metadata: expect.objectContaining({ decision: "CAPACITY_CONFIRMED", version: 1 }) }) });
  });
  it("rejects premature quotation, stale reviews, archived records and unrelated messages", async () => {
    expect(await reviewSpecialistDelivery("reviewer", row.id, { ...decision, decision: "QUOTE_PREPARED" })).toHaveProperty("error");
    expect(await reviewSpecialistDelivery("reviewer", row.id, { ...decision, version: 1 })).toHaveProperty("error");
    mocks.findUnique.mockResolvedValueOnce({ ...row, status: "ARCHIVED" });
    expect(await reviewSpecialistDelivery("reviewer", row.id, decision)).toHaveProperty("error");
    mocks.findUnique.mockResolvedValueOnce({ ...row, enquiryType: "general_support" });
    expect(await reviewSpecialistDelivery("reviewer", row.id, decision)).toHaveProperty("error");
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });
  it("does not write a false audit record if another reviewer wins the update", async () => {
    mocks.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await reviewSpecialistDelivery("reviewer", row.id, decision)).toHaveProperty("error");
    expect(mocks.audit).not.toHaveBeenCalled();
  });
  it("requires capacity then quotation, never permits reopening a terminal decision, and prevents archiving unfinished review", async () => {
    expect(canReviewSpecialistDelivery("CAPACITY_CONFIRMED", "QUOTE_PREPARED")).toBe(true);
    expect(canReviewSpecialistDelivery("DECLINED", "CAPACITY_CONFIRMED")).toBe(false);
    expect(canReviewSpecialistDelivery("QUOTE_PREPARED", "DECLINED")).toBe(false);
    expect(SpecialistReviewSchema.safeParse({ ...decision, note: " " }).success).toBe(false);
    expect(await updateContactMessageStatus("reviewer", row.id, "ARCHIVED")).toHaveProperty("error");
  });
});
