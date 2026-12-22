import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
const authorities = vi.hoisted(() => ({ courierOrder: vi.fn(), marketplaceOrder: vi.fn(), businessOrder: vi.fn(), driverDelivery: vi.fn(), storeSettlement: vi.fn() }));
vi.mock("@/lib/promoters/qualification-authorities", () => ({ createPromoterQualificationAuthorities: () => authorities }));
import { recurringCommissionValidity, recurringSource, resolveRecurringCandidates, discoverRecurringActivity } from "@/lib/promoters/recurring-commission.service";
const date = (s: string) => new Date(s);
const dec = (n: number) => new Prisma.Decimal(n);
const ranks = [{ id: "s", code: "STARTER", rankOrder: 1, programVersionId: "version" }, { id: "l", code: "LEADER", rankOrder: 2, programVersionId: "version" }];
const repeat = (rule: string, rank: string, amount: number) => ({ code: rule, requiredRankCode: rank, amountType: "PERCENTAGE", amount, trigger: "CUSTOMER_SPENDING_COMMISSION", activityWindowDays: 120 });
const q = { id: "first", programVersionId: "version", status: "RELEASED" as const, qualifiedAt: date("2026-09-01"), paymentId: "first-payment", courierOrderId: "first-order", marketplaceOrderId: null, marketplaceStoreOrderId: null, attribution: { promoterAccountId: "p", customerUserId: "customer", businessAccountId: null, driverProfileId: null, storeId: null, status: "QUALIFIED" as const, attributedAt: date("2026-08-20") } };
const version = { id: "version", startsAt: date("2026-08-01"), activatedAt: date("2026-08-01"), endsAt: null, approvedAt: date("2026-07-31"), approvedByUserId: "checker", draftedByUserId: "maker", rankDefinitions: ranks, bonusRules: { rewards: [repeat("BASE_SPEND", "STARTER", 5), repeat("LEADER_SPEND", "LEADER", 7)] }, teamRules: null };
const db = {
  promoterProgramVersion: { findUnique: vi.fn() }, promoterEnrollment: { findUnique: vi.fn() }, promoterQualificationEvaluation: { findUnique: vi.fn() }, payment: { findUnique: vi.fn() },
  promoterTeamEdge: { findMany: vi.fn() }, marketplaceSettlementSnapshot: { findMany: vi.fn() },
  order: { findMany: vi.fn() }, marketplaceOrder: { findMany: vi.fn() }, systemSetting: { findUnique: vi.fn(), upsert: vi.fn() },
};
const tx = db as unknown as Prisma.TransactionClient;
const canonical = { id: "second-order", paymentId: "second-payment", ledgerJournalId: "receipt2", completedAt: date("2026-10-15"), amount: dec(100) };
const input = { type: "COURIER_CUSTOMER" as const, id: "second-order" };
beforeEach(() => {
  vi.resetAllMocks();
  db.promoterProgramVersion.findUnique.mockResolvedValue(version);
  db.promoterEnrollment.findUnique.mockResolvedValue({ status: "ACTIVE", enrolledAt: date("2026-08-01") });
  db.promoterQualificationEvaluation.findUnique.mockResolvedValue({ id: "eval", status: "COMPLETED", qualified: true, rankDefinition: ranks[1] });
  db.payment.findUnique.mockResolvedValue({ totalRefundedAmount: dec(0), totalRefundReservedAmount: dec(0), disputes: [] });
  authorities.courierOrder.mockResolvedValue(canonical);
  authorities.marketplaceOrder.mockResolvedValue({ ...canonical, id: "market-2", paymentId: "market-payment" });
  db.promoterTeamEdge.findMany.mockResolvedValue([{ id: "edge", parentPromoterAccountId: "leader" }]);
  authorities.storeSettlement.mockResolvedValue({ ...canonical, id: "store-order", paymentId: "store-payment" });
  db.marketplaceSettlementSnapshot.findMany.mockResolvedValue([{ marketplaceStoreOrderId: "store-order" }]);
  db.order.findMany.mockResolvedValue([{ id: "second-order" }]); db.marketplaceOrder.findMany.mockResolvedValue([{ id: "market-2" }]);
});
describe("KT50 post-acquisition commission", () => {
  it("selects exactly the highest eligible commission tier and binds the original repeat sale", async () => {
    const result = await resolveRecurringCandidates(tx, q, input, date("2026-12-01"));
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ kind: "CUSTOMER_SPENDING_COMMISSION", accountId: "p", rule: { code: "LEADER_SPEND", amount: 7 }, periodKey: "2026-10", activity: { paymentId: "second-payment", ledgerJournalId: "receipt2" } });
    expect(authorities.courierOrder).toHaveBeenCalledWith("second-order", "customer");
    expect(recurringSource(result[0].activity!)).toEqual({ courierOrderId: "second-order", marketplaceOrderId: null, marketplaceStoreOrderId: null, paymentId: "second-payment" });
    const shop = await resolveRecurringCandidates(tx, q, { type: "MARKETPLACE_CUSTOMER", id: "market-2" }, date("2026-12-01"));
    expect(shop[0].key).not.toEqual(result[0].key);
    expect((await resolveRecurringCandidates(tx, q, input, date("2026-12-01")))[0].key).toEqual(result[0].key);
  });
  it("rejects a first payment, unqualified month, out-of-window or unsettled transaction", async () => {
    authorities.courierOrder.mockResolvedValueOnce({ ...canonical, paymentId: q.paymentId });
    expect(await resolveRecurringCandidates(tx, q, input, date("2026-12-01"))).toEqual([]);
    db.promoterQualificationEvaluation.findUnique.mockResolvedValueOnce({ status: "COMPLETED", qualified: false, rankDefinition: ranks[1] });
    expect(await resolveRecurringCandidates(tx, q, input, date("2026-12-01"))).toEqual([]);
    db.promoterProgramVersion.findUnique.mockResolvedValueOnce({ ...version, bonusRules: { rewards: [{ ...repeat("BASE_SPEND", "STARTER", 5), activityWindowDays: 30 }] } });
    expect(await resolveRecurringCandidates(tx, q, input, date("2026-12-01"))).toEqual([]);
    authorities.courierOrder.mockResolvedValueOnce(null);
    expect(await resolveRecurringCandidates(tx, q, input, date("2026-12-01"))).toEqual([]);
  });
  it("revalidates the repeat payment, not the first acquisition, before payout and reversal", async () => {
    const records = await resolveRecurringCandidates(tx, q, input, date("2026-12-01"));
    const evidence = { activity: records[0].activity };
    expect(await recurringCommissionValidity(tx, q, evidence)).toBe("VALID");
    expect(db.payment.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "second-payment" } }));
    db.payment.findUnique.mockResolvedValueOnce({ totalRefundedAmount: dec(10), totalRefundReservedAmount: dec(0), disputes: [] });
    expect(await recurringCommissionValidity(tx, q, evidence)).toBe("INVALID");
    authorities.courierOrder.mockResolvedValueOnce({ ...canonical, ledgerJournalId: "wrong-journal" });
    expect(await recurringCommissionValidity(tx, q, evidence)).toBe("BLOCKED");
  });
  it("discovers parcel and marketplace repeat purchases with separate bounded cursors", async () => {
    expect(await discoverRecurringActivity(tx, q)).toEqual([{ type: "COURIER_CUSTOMER", id: "second-order" }, { type: "MARKETPLACE_CUSTOMER", id: "market-2" }]);
    expect(db.order.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 25, where: expect.objectContaining({ customerId: "customer", isQaAcceptance: false }) }));
    expect(db.systemSetting.upsert).toHaveBeenCalledTimes(2);
  });
});

describe("KT50 historical repeat-sale team attribution", () => {
  const rule = { code: "TEAM_REPEAT", requiredRankCode: "LEADER", amountType: "PERCENTAGE", amount: 5, depth: 1, activityScope: "RECURRING", activityWindowDays: 120 };
  const repeatVersion = { ...version, bonusRules: null, teamRules: { rewards: [rule] } };
  it("funds the ancestor on repeat sales independently of a direct recurring rule", async () => {
    db.promoterProgramVersion.findUnique.mockResolvedValue(repeatVersion);
    const [award] = await resolveRecurringCandidates(tx, q, input, date("2026-12-01"));
    expect(award).toMatchObject({ kind: "TEAM", accountId: "leader", edgeIds: ["edge"], rule, activity: { paymentId: "second-payment" } });
    expect(db.promoterTeamEdge.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ effectiveFrom: { lte: canonical.completedAt } }) }));
    expect(await recurringCommissionValidity(tx, q, { activity: award.activity })).toBe("VALID");
    db.promoterTeamEdge.findMany.mockResolvedValue([]);
    expect(await resolveRecurringCandidates(tx, q, input, date("2026-12-01"))).toEqual([]);
  });
  it("discovers and binds actual subsequent store settlement sources", async () => {
    db.promoterProgramVersion.findUnique.mockResolvedValue(repeatVersion);
    const store = { ...q, attribution: { ...q.attribution, customerUserId: null, storeId: "store" } };
    expect(await discoverRecurringActivity(tx, store)).toEqual([{ type: "MARKETPLACE_STORE", id: "store-order" }]);
    const [award] = await resolveRecurringCandidates(tx, store, { type: "MARKETPLACE_STORE", id: "store-order" }, date("2026-12-01"));
    expect(award.kind).toBe("TEAM");
    expect(recurringSource(award.activity!)).toEqual({ courierOrderId: null, marketplaceOrderId: null, marketplaceStoreOrderId: "store-order", paymentId: "store-payment" });
    expect(authorities.storeSettlement).toHaveBeenCalledWith("store-order", "store");
  });
  it("does not pay acquisition-only team rates for later transactions or outside the approved window", async () => {
    db.promoterProgramVersion.findUnique.mockResolvedValue({ ...repeatVersion, teamRules: { rewards: [{ ...rule, activityScope: "ACQUISITION", activityWindowDays: undefined }] } });
    expect(await resolveRecurringCandidates(tx, q, input, date("2026-12-01"))).toEqual([]);
    db.promoterProgramVersion.findUnique.mockResolvedValue({ ...repeatVersion, teamRules: { rewards: [{ ...rule, activityWindowDays: 30 }] } });
    expect(await resolveRecurringCandidates(tx, q, input, date("2026-12-01"))).toEqual([]);
  });
});
