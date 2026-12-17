import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
const { tx, post, canonical, wallet, account } = vi.hoisted(() => ({
  tx: {
    $queryRaw: vi.fn(), promoterAgreementAcceptance: { findFirst: vi.fn() }, promoterQualification: { findUnique: vi.fn(), update: vi.fn() },
    payment: { findUnique: vi.fn() }, promoterFraudCase: { findFirst: vi.fn() },
    promoterReconciliationCase: { findFirst: vi.fn(), updateMany: vi.fn(), create: vi.fn() },
    promoterEarning: { create: vi.fn(), update: vi.fn() },
    commissionPlan: { findUnique: vi.fn() }, driverEarning: { findFirst: vi.fn() },
    commissionAccrual: { findMany: vi.fn() }, promoterRevenueFunding: { groupBy: vi.fn() },
    ledgerAccount: { findUnique: vi.fn() }, withdrawalEarningAllocation: { findFirst: vi.fn() },
    promoterEventIntent: { create: vi.fn() },
  }, post: vi.fn(), canonical: vi.fn(), wallet: vi.fn(), account: vi.fn(),
}));
vi.mock("@/lib/db/prisma", () => ({ prisma: { $transaction: (fn: (db: unknown) => unknown) => fn(tx) } }));
vi.mock("@/lib/promoters/production-readiness", () => ({ assertPromotersGovernedReady: vi.fn() }));
vi.mock("@/lib/promoters/canonical-reconciliation", () => ({ canonicalPromoterQualification: canonical }));
vi.mock("@/lib/services/ledger-posting.service", () => ({ postLedgerJournalWithinTransaction: post }));
vi.mock("@/lib/services/wallet-account.service", () => ({ ensureWalletForOwnerInTx: wallet, ensureLedgerAccountInTx: account }));
import { processPromoterRevenueQualification } from "@/lib/promoters/revenue-funding.service";
const dec = (n: string | number) => new Prisma.Decimal(n);
const now = new Date("2026-12-01T00:00:00Z");
const source = { id: "source", amount: dec(10), status: "ACCRUED", accrual: { status: "ACCRUED", reversalLedgerJournalId: null }, ledgerAccount: { purpose: "PLATFORM_REVENUE", wallet: { ownerType: "PLATFORM", ownerId: "platform", isQaIsolated: false } } };
const earning = { id: "earning", publicReference: "PER-1", status: "ACCRUED_HELD", fundingLedgerJournalId: "fund", grossAmount: dec(2), withdrawnAmount: dec(0), holdUntil: now, revenueFunding: [{ sourceAllocation: source }] };
const qualification = { id: "qual", publicReference: "PQ-1", holdUntil: now, qualifiedAt: now, status: "QUALIFIED_HELD", paymentId: "payment", courierOrderId: "order", programVersionId: "version", attributionId: "attr", attribution: { publicReference: "PA-1", attributedAt: now, status: "QUALIFIED", programVersion: { commissionPlanVersionId: "plan", program: { code: "KT50" } }, promoterAccount: { id: "promoter", status: "ACTIVE", identityStatus: "VERIFIED", taxProfileStatus: "READY", payoutReadinessStatus: "READY", agreementStatus: "ACCEPTED", complianceEvidence: { evidenceReference: "EVIDENCE-001", reviewedByUserId: "admin", reviewedAt: "2026-12-01T00:00:00Z" }, user: { isQaAcceptance: false, status: "ACTIVE" } } } };
beforeEach(() => {
  vi.resetAllMocks();
  tx.promoterAgreementAcceptance.findFirst.mockResolvedValue({ id: "agreement" });
  tx.promoterQualification.findUnique.mockResolvedValue(qualification);
  tx.payment.findUnique.mockResolvedValue({ status: "SUCCEEDED", totalRefundedAmount: dec(0), totalRefundReservedAmount: dec(0), disputes: [] });
  canonical.mockResolvedValue(true);
  tx.commissionPlan.findUnique.mockResolvedValue({ id: "plan", scopeKey: "PROMOTER:KT50", approvedByUserId: "checker", createdByUserId: "maker", effectiveFrom: now, effectiveUntil: null, status: "ACTIVE", basisType: "ORDER_SUBTOTAL", calculationVersion: "v1", rules: [{ id: "rule", publicReference: "rule-ref", ruleCode: "REWARD", priority: 1, beneficiaryType: "PROMOTER", allocationType: "BENEFICIARY_COMMISSION_PAYABLE", calculationMethod: "PERCENTAGE_BPS", rateBasisPoints: 200, fixedAmount: null, minimumAmount: null, maximumAmount: null, isRequired: true }] });
  tx.driverEarning.findFirst.mockResolvedValue({ commissionCharges: [{ commissionAllocation: { accrualId: "source-accrual" } }] });
  tx.commissionAccrual.findMany.mockResolvedValue([{ id: "source-accrual", subjectType: "COURIER_ORDER", subjectId: "order", basisSnapshot: { subjectType: "COURIER_ORDER", subjectId: "order", subjectPublicReference: "ORD-1", pricingReference: "quote", pricingVersion: "v1", authoritativeAt: now.toISOString(), subtotal: "100.00", tax: "0.00", total: "100.00", currency: "ZAR" }, allocations: [source] }]);
  tx.promoterRevenueFunding.groupBy.mockResolvedValue([]);
  wallet.mockImplementation((_tx, input) => ({ id: input.ownerId + "-wallet", status: "ACTIVE", isQaIsolated: false }));
  account.mockImplementation((_tx, input) => ({ id: input.purpose, walletId: input.walletId, currentBalance: "2.00" }));
  post.mockResolvedValue({ id: "ledger" });
  tx.promoterEarning.create.mockResolvedValue({ id: "earning" });
});
describe("KT50 financial worker", () => {
  it("accrues exactly R2 from platform expense, never the driver's earning", async () => {
    expect(await processPromoterRevenueQualification("qual")).toBe("accrued");
    expect(post).toHaveBeenCalledWith(tx, expect.objectContaining({ entries: [
      expect.objectContaining({ accountId: "PLATFORM_PROMOTION_EXPENSE", direction: "DEBIT", amount: "2.00" }),
      expect.objectContaining({ accountId: "COMMISSION_PAYABLE", direction: "CREDIT", amount: "2.00" }),
    ] }));
    expect(tx.promoterEarning.create).toHaveBeenCalledWith({ data: expect.objectContaining({ fundingLedgerJournalId: "ledger", revenueFunding: { create: [{ sourceAllocationId: "source", amount: dec(2) }] } }) });
  });
  it("does not accrue when the sale is unverified or the platform revenue is exhausted", async () => {
    canonical.mockResolvedValueOnce(false);
    expect(await processPromoterRevenueQualification("qual")).toBe("deferred");
    tx.promoterRevenueFunding.groupBy.mockResolvedValueOnce([{ sourceAllocationId: "source", _sum: { amount: dec(9) } }]);
    expect(await processPromoterRevenueQualification("qual")).toBe("reconciliation");
    expect(post).not.toHaveBeenCalled();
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
