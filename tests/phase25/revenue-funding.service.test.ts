import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
const { tx, post, canonical, wallet, account, candidates, fundingValidity, recurringCandidates, activityValidity, rewardNotice, adminAlert } = vi.hoisted(() => ({
  tx: {
    $queryRaw: vi.fn(), promoterAgreementAcceptance: { findFirst: vi.fn() }, promoterQualification: { findUnique: vi.fn(), findMany: vi.fn(), update: vi.fn() },
    promoterTeamEdge: { findMany: vi.fn() }, payment: { findUnique: vi.fn() }, promoterFraudCase: { findFirst: vi.fn() },
    promoterReconciliationCase: { findFirst: vi.fn(), updateMany: vi.fn(), create: vi.fn() },
    promoterEarning: { create: vi.fn(), update: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn() },
    commissionPlan: { findUnique: vi.fn() }, driverEarning: { findFirst: vi.fn() },
    commissionAccrual: { findMany: vi.fn() }, promoterRevenueFunding: { groupBy: vi.fn() },
    ledgerAccount: { findUnique: vi.fn() }, withdrawalEarningAllocation: { findFirst: vi.fn() },
    promoterEventIntent: { create: vi.fn() },
  }, post: vi.fn(), canonical: vi.fn(), wallet: vi.fn(), account: vi.fn(), candidates: vi.fn(), fundingValidity: vi.fn(), recurringCandidates: vi.fn(), activityValidity: vi.fn(), rewardNotice: vi.fn(), adminAlert: vi.fn(),
}));
vi.mock("@/lib/db/prisma", () => ({ prisma: { $transaction: (fn: (db: unknown) => unknown) => fn(tx) } }));
vi.mock("@/lib/promoters/production-readiness", () => ({ assertPromotersGovernedReady: vi.fn() }));
vi.mock("@/lib/promoters/canonical-reconciliation", () => ({ canonicalPromoterQualification: canonical }));
vi.mock("@/lib/services/ledger-posting.service", () => ({ postLedgerJournalWithinTransaction: post }));
vi.mock("@/lib/services/wallet-account.service", () => ({ ensureWalletForOwnerInTx: wallet, ensureLedgerAccountInTx: account }));
vi.mock("@/lib/promoters/supplemental-reward-candidates", () => ({ resolveSupplementalCandidates: candidates }));
vi.mock("@/lib/promoters/supplemental-funding-validity", () => ({ supplementalFundingValidity: fundingValidity }));
vi.mock("@/lib/promoters/recurring-commission.service", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/promoters/recurring-commission.service")>(), resolveRecurringCandidates: recurringCandidates, recurringCommissionValidity: activityValidity }));
vi.mock("@/lib/promoters/reward-notification", () => ({ recordRewardNotice: rewardNotice }));
vi.mock("@/lib/notifications/admin-alert-dispatch.service", () => ({ recordAdminAlertIntentInTx: adminAlert }));
import { processPromoterRevenueQualification } from "@/lib/promoters/revenue-funding.service";
const dec = (n: string | number) => new Prisma.Decimal(n);
const now = new Date("2026-12-01T00:00:00Z");
const source = { id: "source", amount: dec(10), status: "ACCRUED", accrual: { status: "ACCRUED", reversalLedgerJournalId: null }, ledgerAccount: { purpose: "PLATFORM_REVENUE", wallet: { ownerType: "PLATFORM", ownerId: "platform", isQaIsolated: false } } };
const earning = { id: "earning", publicReference: "PER-1", status: "ACCRUED_HELD", fundingLedgerJournalId: "fund", grossAmount: dec(2), withdrawnAmount: dec(0), holdUntil: now, revenueFunding: [{ sourceAllocation: source }] };
const qualification = { id: "qual", publicReference: "PQ-1", holdUntil: now, qualifiedAt: now, status: "QUALIFIED_HELD", paymentId: "payment", courierOrderId: "order", programVersionId: "version", attributionId: "attr", attribution: { promoterAccountId: "promoter", publicReference: "PA-1", attributedAt: now, status: "QUALIFIED", programVersion: { commissionPlanVersionId: "plan", program: { code: "KT50" } }, promoterAccount: { id: "promoter", status: "ACTIVE", identityStatus: "VERIFIED", taxProfileStatus: "READY", payoutReadinessStatus: "READY", agreementStatus: "ACCEPTED", complianceEvidence: { evidenceReference: "EVIDENCE-001", reviewedByUserId: "admin", reviewedAt: "2026-12-01T00:00:00Z" }, user: { isQaAcceptance: false, status: "ACTIVE" } } } };
beforeEach(() => {
  vi.resetAllMocks();
  tx.promoterAgreementAcceptance.findFirst.mockResolvedValue({ id: "agreement" });
  tx.promoterQualification.findUnique.mockResolvedValue(qualification);
  tx.payment.findUnique.mockResolvedValue({ status: "SUCCEEDED", totalRefundedAmount: dec(0), totalRefundReservedAmount: dec(0), disputes: [] });
  canonical.mockResolvedValue(true);
  candidates.mockResolvedValue([]);
  fundingValidity.mockResolvedValue("VALID");
  activityValidity.mockResolvedValue("VALID");
  tx.commissionPlan.findUnique.mockResolvedValue({ id: "plan", scopeKey: "PROMOTER:KT50", approvedByUserId: "checker", createdByUserId: "maker", effectiveFrom: now, effectiveUntil: null, status: "ACTIVE", basisType: "ORDER_SUBTOTAL", calculationVersion: "v1", rules: [{ id: "rule", publicReference: "rule-ref", ruleCode: "REWARD", priority: 1, beneficiaryType: "PROMOTER", allocationType: "BENEFICIARY_COMMISSION_PAYABLE", calculationMethod: "PERCENTAGE_BPS", rateBasisPoints: 200, fixedAmount: null, minimumAmount: null, maximumAmount: null, isRequired: true }] });
  tx.driverEarning.findFirst.mockResolvedValue({ commissionCharges: [{ commissionAllocation: { accrualId: "source-accrual" } }] });
  tx.commissionAccrual.findMany.mockResolvedValue([{ id: "source-accrual", subjectType: "COURIER_ORDER", subjectId: "order", basisSnapshot: { subjectType: "COURIER_ORDER", subjectId: "order", subjectPublicReference: "ORD-1", pricingReference: "quote", pricingVersion: "v1", authoritativeAt: now.toISOString(), subtotal: "100.00", tax: "0.00", total: "100.00", currency: "ZAR" }, allocations: [source] }]);
  tx.promoterRevenueFunding.groupBy.mockResolvedValue([]);
  wallet.mockImplementation((_tx, input) => ({ id: input.ownerId + "-wallet", status: "ACTIVE", isQaIsolated: false }));
  account.mockImplementation((_tx, input) => ({ id: input.purpose, walletId: input.walletId, currentBalance: "2.00" }));
  post.mockResolvedValue({ id: "ledger" });
  tx.promoterEarning.create.mockResolvedValue({ id: "earning" });
  tx.promoterReconciliationCase.create.mockResolvedValue({ publicReference: "CASE-1" });
});
describe("KT50 financial worker", () => {
  it("accrues exactly R2 from platform expense, never the driver's earning", async () => {
    expect(await processPromoterRevenueQualification("qual")).toBe("accrued");
    expect(post).toHaveBeenCalledWith(tx, expect.objectContaining({ entries: [
      expect.objectContaining({ accountId: "PLATFORM_PROMOTION_EXPENSE", direction: "DEBIT", amount: "2.00" }),
      expect.objectContaining({ accountId: "COMMISSION_PAYABLE", direction: "CREDIT", amount: "2.00" }),
    ] }));
    expect(rewardNotice).toHaveBeenCalledWith(tx, expect.objectContaining({ phase: "accrued" }));
    expect(tx.promoterEarning.create).toHaveBeenCalledWith({ data: expect.objectContaining({ fundingLedgerJournalId: "ledger", revenueFunding: { create: [{ sourceAllocationId: "source", amount: dec(2) }] } }) });
  });
  it("does not accrue when the sale is unverified or the platform revenue is exhausted", async () => {
    canonical.mockResolvedValueOnce(false);
    expect(await processPromoterRevenueQualification("qual")).toBe("deferred");
    tx.promoterRevenueFunding.groupBy.mockResolvedValueOnce([{ sourceAllocationId: "source", _sum: { amount: dec(9) } }]);
    expect(await processPromoterRevenueQualification("qual")).toBe("reconciliation");
    expect(post).not.toHaveBeenCalled();
    expect(adminAlert).toHaveBeenCalledWith(tx, expect.objectContaining({ eventType: "KT50_RECONCILIATION_REQUIRED", aggregateReference: "CASE-1" }));
  });
  it("releases a mature reward through an immutable ledger transfer", async () => {
    tx.promoterQualification.findUnique.mockResolvedValue({ ...qualification, earning });
    expect(await processPromoterRevenueQualification("qual")).toBe("released");
    expect(post).toHaveBeenCalledWith(tx, expect.objectContaining({ type: "ACCOUNT_TRANSFER", entries: [expect.objectContaining({ accountId: "COMMISSION_PAYABLE" }), expect.objectContaining({ accountId: "OWNER_WITHDRAWABLE" })] }));
    expect(tx.promoterEarning.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "PAYABLE", releaseLedgerJournalId: "ledger" }) }));
  });
  it("reverses an actually refunded reward but sends already-reserved funds to finance reconciliation", async () => {
    tx.promoterQualification.findUnique.mockResolvedValue({ ...qualification, earning });
    tx.payment.findUnique.mockResolvedValue({ totalRefundedAmount: dec(100), disputes: [] });
    expect(await processPromoterRevenueQualification("qual")).toBe("reversed");
    expect(tx.promoterEarning.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "REVERSED", reversalLedgerJournalId: "ledger" }) }));
    post.mockClear();
    tx.withdrawalEarningAllocation.findFirst.mockResolvedValue({ id: "active-withdrawal" });
    expect(await processPromoterRevenueQualification("qual")).toBe("reconciliation");
    expect(post).not.toHaveBeenCalled();
  });
});

describe("KT50 supplemental accounting", () => {
  const released = { ...earning, status: "PAYABLE", releasedAt: now };
  const candidate = { key: "reward-key", accountId: "promoter", kind: "TRANSACTION_BONUS", rule: { code: "SALE_BONUS", requiredRankCode: "STARTER", amountType: "PERCENTAGE", amount: 50, trigger: "QUALIFIED_TRANSACTION" }, periodKey: "2026-11", evaluationId: "eval", edgeIds: [] };
  beforeEach(() => {
    tx.promoterQualification.findUnique.mockResolvedValue({ ...qualification, status: "RELEASED", earning: released });
    candidates.mockResolvedValue([candidate]);
    tx.promoterRevenueFunding.groupBy.mockResolvedValue([{ sourceAllocationId: "source", _sum: { amount: dec(2) } }]);
  });
  it("shares the original platform revenue limit, and creates an independently keyed earning from a frozen rule", async () => {
    expect(await processPromoterRevenueQualification("qual", "accrual", { key: "reward-key" })).toBe("accrued");
    expect(tx.promoterEarning.create).toHaveBeenCalledWith({ data: expect.objectContaining({ supplementalQualificationId: "qual", rewardKind: "TRANSACTION_BONUS", rewardKey: "reward-key", grossAmount: dec(5), revenueFunding: { create: [{ sourceAllocationId: "source", sourceQualificationId: "qual", amount: dec(5) }] } }) });
    tx.promoterEarning.findUnique.mockResolvedValue({ id: "already-paid" });
    expect(await processPromoterRevenueQualification("qual", "accrual", { key: "reward-key" })).toBe("unchanged");
    expect(post).toHaveBeenCalledTimes(1);
  });
  it("never exceeds remaining platform revenue", async () => {
    tx.promoterRevenueFunding.groupBy.mockResolvedValue([{ sourceAllocationId: "source", _sum: { amount: dec(6) } }]);
    expect(await processPromoterRevenueQualification("qual", "accrual", { key: "reward-key" })).toBe("deferred");
    expect(post).not.toHaveBeenCalled();
  });
  it("funds a fixed monthly bonus across multiple real commission sources", async () => {
    candidates.mockResolvedValue([{ ...candidate, kind: "MONTHLY_BONUS", rule: { ...candidate.rule, amountType: "FIXED", amount: 12, trigger: "MONTHLY_QUALIFICATION" } }]);
    tx.promoterQualification.findMany.mockResolvedValue([{ ...qualification, id: "qual2", courierOrderId: "order2", paymentId: "pay2" }]);
    const original = await tx.commissionAccrual.findMany();
    tx.commissionAccrual.findMany.mockResolvedValueOnce(original).mockResolvedValueOnce([{ ...original[0], subjectId: "order2", allocations: [{ ...source, id: "source2", amount: dec(10) }] }]);
    expect(await processPromoterRevenueQualification("qual", "accrual", { key: "reward-key" })).toBe("accrued");
    expect(tx.promoterEarning.create).toHaveBeenCalledWith({ data: expect.objectContaining({ rewardKind: "MONTHLY_BONUS", grossAmount: dec(12), revenueFunding: { create: [{ sourceAllocationId: "source", sourceQualificationId: "qual", amount: dec(8) }, { sourceAllocationId: "source2", sourceQualificationId: "qual2", amount: dec(4) }] } }) });
  });
  it("pools funding from historical team acquisitions but excludes members who joined after the sale", async () => {
    candidates.mockResolvedValue([{ ...candidate, kind: "MONTHLY_BONUS", rule: { ...candidate.rule, amountType: "FIXED", amount: 12, trigger: "MONTHLY_QUALIFICATION", fundingScope: "DIRECT_AND_TEAM", maximumTeamDepth: 1 } }]);
    const childSale = { ...qualification, id: "qual2", courierOrderId: "order2", paymentId: "pay2", qualifiedAt: new Date("2026-11-10"), attribution: { ...qualification.attribution, promoterAccountId: "child" } };
    const lateSale = { ...childSale, id: "late", attribution: { ...childSale.attribution, promoterAccountId: "late-child" } };
    tx.promoterQualification.findMany.mockResolvedValue([lateSale, childSale]);
    tx.promoterTeamEdge.findMany.mockImplementation(({ where }) => where.parentPromoterAccountId ? [{ childPromoterAccountId: "child" }, { childPromoterAccountId: "late-child" }] : where.childPromoterAccountId === "child" ? [{ id: "edge", parentPromoterAccountId: "promoter" }] : []);
    const original = await tx.commissionAccrual.findMany();
    tx.commissionAccrual.findMany.mockResolvedValueOnce(original).mockResolvedValueOnce([{ ...original[0], subjectId: "order2", allocations: [{ ...source, id: "source2", amount: dec(10) }] }]);
    expect(await processPromoterRevenueQualification("qual", "accrual", { key: "reward-key" })).toBe("accrued");
    expect(tx.promoterEarning.create).toHaveBeenCalledWith({ data: expect.objectContaining({ grossAmount: dec(12), revenueFunding: { create: [{ sourceAllocationId: "source", sourceQualificationId: "qual", amount: dec(8) }, { sourceAllocationId: "source2", sourceQualificationId: "qual2", amount: dec(4) }] } }) });
    expect(tx.promoterTeamEdge.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ childPromoterAccountId: "late-child", effectiveFrom: { lte: lateSale.qualifiedAt } }) }));
  });
  it("uses the repeat transaction source, separately from the acquisition payment", async () => {
    const input = { type: "COURIER_CUSTOMER" as const, id: "repeat-order" };
    const activity = { ...input, paymentId: "repeat-payment", ledgerJournalId: "repeat-ledger", completedAt: "2026-11-15T00:00:00.000Z", amount: "100.00" };
    recurringCandidates.mockResolvedValue([{ ...candidate, kind: "CUSTOMER_SPENDING_COMMISSION", activity }]);
    tx.promoterQualification.findUnique.mockResolvedValue({ ...qualification, status: "RELEASED", earning: released, attribution: { ...qualification.attribution, programVersion: { ...qualification.attribution.programVersion, qualificationHoldDays: 7 } } });
    const original = await tx.commissionAccrual.findMany();
    tx.commissionAccrual.findMany.mockResolvedValue([{ ...original[0], subjectId: "repeat-order", allocations: [{ ...source, id: "repeat-source" }] }]);
    expect(await processPromoterRevenueQualification("qual", "accrual", { key: "reward-key", activity: input })).toBe("accrued");
    expect(tx.driverEarning.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ orderId: "repeat-order", paymentId: "repeat-payment" }) }));
    expect(tx.promoterEarning.create).toHaveBeenCalledWith({ data: expect.objectContaining({ supplementalQualificationId: "qual", rewardKind: "CUSTOMER_SPENDING_COMMISSION", rewardEvidence: expect.objectContaining({ activity }), holdUntil: new Date("2026-11-22T00:00:00.000Z"), revenueFunding: { create: [{ sourceAllocationId: "repeat-source", sourceQualificationId: "qual", amount: dec(5) }] } }) });
    tx.promoterEarning.findFirst.mockResolvedValue({ ...released, id: "repeat", rewardKey: "reward-key", rewardKind: "CUSTOMER_SPENDING_COMMISSION", rewardEvidence: { activity } });
    activityValidity.mockResolvedValue("INVALID");
    expect(await processPromoterRevenueQualification("qual", "reversal", { earningId: "repeat" })).toBe("reversed");
    expect(tx.promoterQualification.update).not.toHaveBeenCalled();
  });
  it("reverses a lost pooled funding source independently, without modifying the direct qualification", async () => {
    tx.promoterEarning.findFirst.mockResolvedValue({ ...released, id: "bonus", rewardKey: "reward-key" });
    fundingValidity.mockResolvedValue("INVALID");
    expect(await processPromoterRevenueQualification("qual", "reversal", { earningId: "bonus" })).toBe("reversed");
    expect(tx.promoterEarning.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "bonus" }, data: expect.objectContaining({ status: "REVERSED" }) }));
    expect(tx.promoterQualification.update).not.toHaveBeenCalled();
  });
});
