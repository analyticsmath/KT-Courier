import { Prisma } from "@prisma/client";
import { beforeEach, expect, it, vi } from "vitest";
const { canonical, pooled, repeatSale } = vi.hoisted(() => ({ canonical: vi.fn(), pooled: vi.fn(), repeatSale: vi.fn() }));
vi.mock("@/lib/promoters/canonical-reconciliation", () => ({ canonicalPromoterQualification: canonical }));
vi.mock("@/lib/promoters/supplemental-funding-validity", () => ({ supplementalFundingValidity: pooled }));
vi.mock("@/lib/promoters/recurring-commission.service", async importOriginal => ({ ...(await importOriginal<typeof import("@/lib/promoters/recurring-commission.service")>()), recurringCommissionValidity: repeatSale }));
import { allocateEarningsForWithdrawal, assertPromoterWithdrawalEvidence, settleWithdrawalEarningAllocations } from "@/lib/services/withdrawal-earning-allocation.service";
const dec = (amount: number) => new Prisma.Decimal(amount);
const owner = { id: "p", status: "ACTIVE", identityStatus: "VERIFIED", taxProfileStatus: "READY", payoutReadinessStatus: "READY", agreementStatus: "ACCEPTED", complianceEvidence: { evidenceReference: "EVIDENCE-001", reviewedByUserId: "admin", reviewedAt: "2026-12-01T00:00:00Z" }, user: { status: "ACTIVE", isQaAcceptance: false } };
const earning = { id: "e", promoterAccountId: "p", releaseLedgerJournalId: "release", grossAmount: dec(8), reversedAmount: dec(0), withdrawnAmount: dec(2), status: "PARTIALLY_WITHDRAWN", withdrawalAllocations: [{ allocatedAmount: dec(2) }], revenueFunding: [{ sourceAllocation: { status: "ACCRUED", accrual: { status: "ACCRUED" } } }], qualification: { attribution: {} } };
const withdrawal = { id: "w", ownerId: "p", ownerType: "PROMOTER", walletId: "wallet", amount: dec(4) };
const allocations = [{ allocatedAmount: dec(4), promoterEarning: earning }];
const tx = {
  $queryRaw: vi.fn(), promoterAgreementAcceptance: { findFirst: vi.fn() }, promoterAccount: { findUnique: vi.fn() }, promoterFraudCase: { findFirst: vi.fn() }, promoterReconciliationCase: { findFirst: vi.fn() },
  promoterEarning: { findMany: vi.fn(), update: vi.fn() },
  withdrawalEarningAllocation: { create: vi.fn(), findMany: vi.fn(), updateMany: vi.fn() },
};
const db = tx as unknown as Prisma.TransactionClient;
beforeEach(() => {
  vi.resetAllMocks();
  tx.promoterAgreementAcceptance.findFirst.mockResolvedValue({ id: "agreement" });
  canonical.mockResolvedValue(true);
  pooled.mockResolvedValue("VALID");
  repeatSale.mockResolvedValue("VALID");
  tx.$queryRaw.mockResolvedValue([{ id: "e" }]);
  tx.promoterAccount.findUnique.mockResolvedValue(owner);
  tx.promoterEarning.findMany.mockResolvedValue([earning]);
  tx.withdrawalEarningAllocation.findMany.mockResolvedValue(allocations);
});
it("allocates payout against the released reward net of existing allocations", async () => {
  await allocateEarningsForWithdrawal(db, withdrawal);
  expect(tx.withdrawalEarningAllocation.create).toHaveBeenCalledWith({ data: expect.objectContaining({ earningType: "PROMOTER", promoterEarningId: "e", allocatedAmount: dec(4), status: "RESERVED" }) });
});
it("rejects a refund after reservation and prevents further payouts with an open reversal case", async () => {
  canonical.mockResolvedValueOnce(false);
  await expect(assertPromoterWithdrawalEvidence(db, withdrawal)).rejects.toMatchObject({ code: "WITHDRAWAL_INVALID_STATE" });
  tx.promoterReconciliationCase.findFirst.mockResolvedValue({ id: "reversal-case" });
  await expect(assertPromoterWithdrawalEvidence(db, withdrawal)).rejects.toMatchObject({ code: "WITHDRAWAL_OWNER_INELIGIBLE" });
});
it("settles the reserved amount into the promoter earnings projection", async () => {
  await settleWithdrawalEarningAllocations(db, "w", "PROMOTER");
  expect(tx.promoterEarning.update).toHaveBeenCalledWith({ where: { id: "e" }, data: { withdrawnAmount: dec(6), payableAmount: dec(2), status: "PARTIALLY_WITHDRAWN" } });
  expect(tx.withdrawalEarningAllocation.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { withdrawalRequestId: "w", status: "RESERVED" }, data: expect.objectContaining({ status: "SETTLED" }) }));
});

it("requires the exact supplementary repeat sale to remain paid even when the acquisition receipt still qualifies", async () => {
  const supplementary = { ...earning, qualification: null, supplementalQualification: { status: "RELEASED", attribution: {} }, supplementalQualificationId: "source", rewardKind: "DELIVERY_COMMISSION", rewardEvidence: { activity: {} } };
  tx.withdrawalEarningAllocation.findMany.mockResolvedValue([{ allocatedAmount: dec(4), promoterEarning: supplementary }]);
  await expect(assertPromoterWithdrawalEvidence(db, withdrawal)).resolves.toBeUndefined();
  repeatSale.mockResolvedValueOnce("INVALID");
  await expect(assertPromoterWithdrawalEvidence(db, withdrawal)).rejects.toMatchObject({ code: "WITHDRAWAL_INVALID_STATE" });
  tx.promoterFraudCase.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "linked-case" });
  await expect(assertPromoterWithdrawalEvidence(db, withdrawal)).rejects.toMatchObject({ code: "WITHDRAWAL_INVALID_STATE" });
});

it("rejects a repeat team commission payout when its repeat sale is invalid", async () => {
  const supplementary = { ...earning, qualification: null, supplementalQualification: { status: "RELEASED", attribution: {} }, supplementalQualificationId: "source", rewardKind: "TEAM", rewardEvidence: { rule: { activityScope: "BOTH" }, activity: {} } };
  tx.withdrawalEarningAllocation.findMany.mockResolvedValue([{ allocatedAmount: dec(4), promoterEarning: supplementary }]);
  repeatSale.mockResolvedValue("INVALID");
  await expect(assertPromoterWithdrawalEvidence(db, withdrawal)).rejects.toMatchObject({ code: "WITHDRAWAL_INVALID_STATE" });
});
