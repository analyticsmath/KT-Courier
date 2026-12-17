import { describe, it, expect, vi, beforeEach } from "vitest";
const h = vi.hoisted(() => ({
  transaction: vi.fn(), ready: vi.fn(), ledger: vi.fn(), canonical: vi.fn(),
}));
vi.mock("@/lib/db/prisma", () => ({ prisma: { $transaction: h.transaction } }));
vi.mock("@/lib/promoters/production-readiness", () => ({ assertPromotersGovernedReady: h.ready }));
vi.mock("@/lib/services/ledger-posting.service", () => ({ postLedgerJournalWithinTransaction: h.ledger }));
vi.mock("@/lib/promoters/canonical-reconciliation", () => ({ canonicalPromoterQualification: h.canonical }));
vi.mock("@/lib/ledger/retry", () => ({ withLedgerRetry: (f: () => unknown) => f() }));
import { recoverPromoterFinancialEvidence } from "@/lib/promoters/financial-recovery";

describe("promoter financial recovery", () => {
  beforeEach(() => { vi.resetAllMocks(); h.ready.mockResolvedValue(undefined); });
  it("cannot recover from an absent case or create a ledger posting", async () => {
    h.transaction.mockImplementation((f) => f({ promoterReconciliationCase: { findUnique: vi.fn().mockResolvedValue(null) } }));
    await expect(recoverPromoterFinancialEvidence("unknown", "release")).rejects.toThrow();
    expect(h.ledger).not.toHaveBeenCalled();
  });
  it("cannot infer a commission amount from a qualification without a real frozen allocation", async () => {
    const tx = {
      promoterReconciliationCase: { findUnique: vi.fn().mockResolvedValue({ status: "OPEN", qualificationId: "q" }) },
      $queryRaw: vi.fn(), promoterQualification: { findUnique: vi.fn().mockResolvedValue({
        id: "q", courierOrderId: "order", attribution: { publicReference: "attr", programVersion: { commissionPlanVersionId: "plan" }, promoterAccount: { id: "promoter" } },
      }) },
      commissionAllocation: { findMany: vi.fn().mockResolvedValue([]) },
    };
    h.transaction.mockImplementation(f => f(tx));
    await expect(recoverPromoterFinancialEvidence("case", "accrual")).rejects.toThrow();
    expect(tx.commissionAllocation.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ attributionReference: "attr", beneficiaryOwnerId: "promoter", accrual: expect.objectContaining({ planId: "plan", isQaAcceptance: false }) }) }));
    expect(h.ledger).not.toHaveBeenCalled();
  });
});
