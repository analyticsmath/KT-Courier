import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { createPromoterQualificationAuthorities } from "@/lib/promoters/qualification-authorities";

describe("canonical KT50 qualification authority", () => {
  it("requires customer ownership, completed delivery, non-QA and ledger payment evidence", async () => {
    const findFirst = vi.fn().mockResolvedValue({ id: "order", payments: [{ id: "payment", amount: 100, successLedgerJournalId: "journal" }], statusHistory: [{ createdAt: new Date("2026-12-10") }] });
    const db = { order: { findFirst } } as unknown as Prisma.TransactionClient;
    const result = await createPromoterQualificationAuthorities(db).courierOrder("order", "customer");
    expect(result).toMatchObject({ id: "order", paymentId: "payment", ledgerJournalId: "journal" });
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ customerId: "customer", isQaAcceptance: false, status: { in: ["DELIVERED", "COMPLETED"] }, payments: { some: expect.objectContaining({ status: "SUCCEEDED", userId: "customer", successLedgerJournalId: { not: null }, totalRefundedAmount: 0, totalRefundReservedAmount: 0 }) } }) }));
    findFirst.mockResolvedValueOnce({ id: "order", payments: [], statusHistory: [] });
    expect(await createPromoterQualificationAuthorities(db).courierOrder("order", "customer")).toBeNull();
  });

  it("rejects later courier completions even when the latest event arrives first", async () => {
    const findMany = vi.fn().mockResolvedValue([{ id: "earlier" }]);
    const findFirst = vi.fn().mockResolvedValue({ id: "earlier", payments: [{ id: "p", amount: 100, successLedgerJournalId: "j" }], statusHistory: [{ createdAt: new Date("2026-12-10") }] });
    const db = { order: { findMany, findFirst } } as unknown as Prisma.TransactionClient;
    const authority = createPromoterQualificationAuthorities(db);
    const event = { eventType: "CUSTOMER_FIRST_COMPLETED_SETTLED_COURIER_ORDER", subjectId: "customer", id: "later", completedAt: new Date("2026-12-11") };
    expect(await authority.isFirstQualifiedEvent(event)).toBe(false);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: { not: "later" }, customerId: "customer", isQaAcceptance: false }) }));
    findFirst.mockResolvedValueOnce(null);
    expect(await authority.isFirstQualifiedEvent(event)).toBe(true);
  });

  it("requires every constituent marketplace order to be delivered and settled", async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const db = { marketplaceOrder: { findFirst } } as unknown as Prisma.TransactionClient;
    expect(await createPromoterQualificationAuthorities(db).marketplaceOrder("order", "customer")).toBeNull();
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ status: "CONFIRMED", cashRequired: 0, storeOrders: { some: {}, every: { status: "SETTLED", derivedStatus: "DELIVERED", operationalScope: "LIVE" } } }) }));
  });

  it("fails closed for a store settlement without canonical earning evidence", async () => {
    const db = { marketplaceSettlementSnapshot: { findFirst: vi.fn().mockResolvedValue({ id: "snapshot", storeEarningReference: "earning", sourcePaymentId: "payment" }) }, storeEarning: { findFirst: vi.fn().mockResolvedValue(null) } } as unknown as Prisma.TransactionClient;
    expect(await createPromoterQualificationAuthorities(db).storeSettlement("order", "store")).toBeNull();
  });
});

it("links business activity to the verified customer profile and checks both channels", async () => {
  const completedAt = new Date("2026-12-11");
  const findProfile = vi.fn().mockResolvedValue({ userId: "customer", createdAt: new Date("2026-12-09") });
  const findOrder = vi.fn().mockResolvedValue({ id: "parcel", payments: [{ id: "payment", amount: 100, successLedgerJournalId: "journal" }], statusHistory: [{ createdAt: completedAt }] });
  const findMarket = vi.fn().mockResolvedValue([]);
  const db = { customerProfile: { findFirst: findProfile }, order: { findFirst: findOrder, findMany: vi.fn().mockResolvedValue([]) }, marketplaceOrder: { findMany: findMarket } } as unknown as Prisma.TransactionClient;
  const authority = createPromoterQualificationAuthorities(db);
  expect(await authority.businessOrder("parcel", "business", "COURIER")).toMatchObject({ id: "parcel", paymentId: "payment" });
  expect(findProfile).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "business", businessName: { not: null }, user: expect.objectContaining({ status: "ACTIVE", emailVerifiedAt: { not: null } }) }) }));
  expect(findOrder).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ customerId: "customer" }) }));
  expect(await authority.isFirstQualifiedEvent({ eventType: "BUSINESS_FIRST_COMPLETED_SETTLED_ORDER", subjectId: "business", id: "parcel", completedAt })).toBe(true);
  expect(findMarket).toHaveBeenCalledOnce();
  findProfile.mockResolvedValue(null);
  expect(await authority.businessOrder("parcel", "business", "COURIER")).toBeNull();
});
