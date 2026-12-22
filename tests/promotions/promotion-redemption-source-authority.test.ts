import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/promotions/production-lock", () => ({
  assertPromotionsProductionReady: vi.fn(),
}));
vi.mock("@/lib/promotions/promotion-budget.service", () => ({
  recordBudgetMovement: vi.fn(),
}));
vi.mock("@/lib/services/ledger-posting.service", () => ({
  postLedgerJournalWithinTransaction: vi.fn(),
}));
vi.mock("@/lib/services/wallet-account.service", () => ({
  ensureWalletForOwnerInTx: vi.fn(async () => ({ id: "wallet-1" })),
  ensureLedgerAccountInTx: vi.fn(async (_tx, input) => ({ id: input.purpose === "HELD" ? "account-held" : "account-expense" })),
}));

import { commitMarketplacePromotionRedemptions, type RedemptionCommitInput } from "@/lib/promotions/promotion-redemption.service";
import { postLedgerJournalWithinTransaction } from "@/lib/services/ledger-posting.service";
import { normalizeLedgerPosting } from "@/lib/ledger/posting-normalization";

const money = (value: string) => new Prisma.Decimal(value);
const payment = () => ({
  id: "pay-1", publicReference: "PAY-PROMOTION-1", provider: "PAYSTACK", successLedgerJournalId: "provider-receipt", marketplaceCheckoutId: "ck-1", marketplaceOrderId: "order-1",
  createdAt: new Date("2026-11-08T11:00:00Z"),
  subjectType: "MARKETPLACE_CHECKOUT", status: "SUCCEEDED", currency: "ZAR",
  amount: money("50.00"),
  successfulAttemptId: "attempt", successWebhookEventId: "event",
  successfulAttempt: { id: "attempt", paymentId: "pay-1", status: "SUCCEEDED", amount: money("50.00"), currency: "ZAR", provider: "PAYSTACK", providerEnvironment: "SANDBOX", merchantReference: "merchant" },
  successWebhookEvent: {
    id: "event", paymentId: "pay-1", attemptId: "attempt", ledgerJournalId: "provider-receipt", provider: "PAYSTACK", environment: "SANDBOX", merchantReference: "merchant", normalizedStatus: "COMPLETE", sourceAddressVerified: true,
    processingStatus: "APPLIED", signatureVerified: true, merchantVerified: true,
    amountVerified: true, providerDataVerified: true,
  },
  successLedgerJournal: { id: "provider-receipt", correlationId: "PAY-PROMOTION-1", reversalOfJournalId: null, reversalJournal: null,
    type: "EXTERNAL_PAYMENT_RECEIPT", currency: "ZAR",
    totalDebits: money("50.00"), totalCredits: money("50.00"),
    entries: [
      { direction: "DEBIT", amount: money("50.00"), account: { code: "PLATFORM-CASH-CLEARING-ZAR", purpose: "CASH_CLEARING", category: "ASSET" } },
      { direction: "CREDIT", amount: money("50.00"), account: { code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY" } },
    ],
  },
});
const input = (): RedemptionCommitInput => ({
  checkoutId: "ck-1", checkoutReviewVersion: 2,
  acknowledgementFingerprint: "fingerprint-accepted",
  paymentId: "pay-1", paymentStatus: "SUCCEEDED", marketplaceOrderId: "order-1",
  reservationIds: ["res-1"], operationId: "commit-1", requestHash: "digest-commit",
  now: new Date("2026-11-08T12:00:00Z"),
  frozenEvaluation: {
    eligible: [], applied: [], rejected: [],
    stackingEvidence: { selectedPromotionIds: [], rejectedPromotionIds: [], rejectionReasons: {} },
    totalDiscount: money("0.00"), totalPlatformFunding: money("0.00"),
    totalStoreFunding: money("0.00"), allocations: [],
  },
});

function database() {
  const tx = {
    marketplaceCheckout: { findUnique: vi.fn(async () => ({
      id: "ck-1", customerUserId: "customer-1", reviewVersion: 2,
      acceptedFingerprint: "fingerprint-accepted", reviewAcceptedAt: new Date(),
      digitalRequired: money("50.00"), grandTotal: money("50.00"),
    })) },
    marketplaceOrder: { findUnique: vi.fn(async () => ({
      id: "order-1", checkoutId: "ck-1", paymentId: "pay-1",
      customerUserId: "customer-1", status: "CONFIRMED",
      commercialFingerprint: "fingerprint-accepted",
      cashRequired: money("0.00"), digitalRequired: money("50.00"),
    })) },
    payment: { findUnique: vi.fn(async () => payment()) },
    promotionRedemption: { findMany: vi.fn(async () => [] as unknown[]) },
    promotionReservation: { findMany: vi.fn() },
    promotionOperation: { create: vi.fn() },
    $queryRaw: vi.fn(),
  };
  return tx;
}
const asTx = (tx: ReturnType<typeof database>): Prisma.TransactionClient =>
  tx as unknown as Prisma.TransactionClient;

describe("promotion commitment provider and marketplace source authority", () => {
  beforeEach(() => vi.clearAllMocks());

  it("rejects a fabricated caller success flag when provider payment is not successful", async () => {
    const tx = database();
    tx.payment.findUnique.mockResolvedValue({ ...payment(), status: "CREATED" });
    await expect(commitMarketplacePromotionRedemptions(input(), asTx(tx)))
      .rejects.toThrow("source-bound verified digital receipt");
    expect(tx.promotionRedemption.findMany).not.toHaveBeenCalled();
    expect(postLedgerJournalWithinTransaction).not.toHaveBeenCalled();
  });

  it("rejects a success receipt with the wrong held-funds ledger account", async () => {
    const tx = database(), p = payment();
    p.successLedgerJournal.entries[1].account.code = "UNTRUSTED-ACCOUNT";
    tx.payment.findUnique.mockResolvedValue(p);
    await expect(commitMarketplacePromotionRedemptions(input(), asTx(tx)))
      .rejects.toThrow("source-bound verified digital receipt");
    expect(postLedgerJournalWithinTransaction).not.toHaveBeenCalled();
  });

  it("rejects a stale accepted fingerprint and a crossed merchant checkout", async () => {
    const tx = database();
    await expect(commitMarketplacePromotionRedemptions({
      ...input(), acknowledgementFingerprint: "changed-after-approval",
    }, asTx(tx))).rejects.toThrow("source-owned accepted checkout");
    tx.marketplaceOrder.findUnique.mockResolvedValue({
      ...await tx.marketplaceOrder.findUnique(), checkoutId: "other-user-checkout",
    });
    await expect(commitMarketplacePromotionRedemptions(input(), asTx(tx)))
      .rejects.toThrow("source-owned accepted checkout");
    expect(postLedgerJournalWithinTransaction).not.toHaveBeenCalled();
  });

  it("rejects duplicate reservation IDs before any payment or ledger calls", async () => {
    const tx = database();
    await expect(commitMarketplacePromotionRedemptions({
      ...input(), reservationIds: ["res-1", "res-1"],
    }, asTx(tx))).rejects.toThrow("distinct reservation evidence");
    expect(tx.payment.findUnique).not.toHaveBeenCalled();
  });

  it("replays an already committed source-matched redemption without funding it twice", async () => {
    const tx = database();
    tx.promotionRedemption.findMany.mockResolvedValue([{
      id: "redemption-1", publicReference: "PROMO-REDEMPTION-1",
      campaignVersionId: "campaign-1", promotionCodeId: null,
      reservationId: "res-1", checkoutId: "ck-1", marketplaceOrderId: "order-1",
      customerUserId: "customer-1", status: "COMMITTED",
      discountAmount: money("5.00"), platformFunding: money("5.00"), storeFunding: money("0.00"),
      operationId: "commit-1", requestHash: "digest-commit",
    }]);
    const result = await commitMarketplacePromotionRedemptions(input(), asTx(tx));
    expect(result.redemptions).toHaveLength(1);
    expect(result.redemptions[0].id).toBe("redemption-1");
    expect(postLedgerJournalWithinTransaction).not.toHaveBeenCalled();
    await expect(commitMarketplacePromotionRedemptions({
      ...input(), reservationIds: ["somebody-elses-reservation"],
    }, asTx(tx))).rejects.toThrow("replay does not match");
  });

  it("submits a ledger-valid, balanced subsidy for a verified redemption", async () => {
    const tx = database();
    const reservation = { id: "res-1", publicReference: "reservation-ref", campaignVersionId: "campaign-1", checkoutId: "ck-1", checkoutReviewVersion: 2, customerUserId: "customer-1", status: "RESERVED", createdAt: new Date("2026-11-08T10:00:00Z"), expiresAt: new Date("2027-01-01"), promotionCodeId: null, reservedDiscountAmount: money("5.00"), reservedPlatformFunding: money("5.00"), reservedStoreFunding: money("0.00"), allocationEvidence: [{ lineReference: "line-1", storeGroupReference: "group-1", allocationType: "MERCHANDISE", basisAmount: "20.00", discountAmount: "5.00", platformFunding: "5.00", storeFunding: "0.00" }] };
    tx.promotionReservation.findMany.mockResolvedValue([reservation] as never);
    Object.assign(tx, {
      promotionBudget: { findMany: vi.fn(async () => [{ id: "budget-1", campaignVersionId: "campaign-1" }]) },
      promotionEventIntent: { create: vi.fn() },
      promotionFinancialAllocation: { createMany: vi.fn() },
      marketplaceCheckoutStoreGroup: { findMany: vi.fn(async () => [{ id: "group-1", storeId: "store-1", deliveryFee: money("0.00"), lines: [{ id: "line-1", lineTotal: money("20.00") }] }]) },
    });
    Object.assign(tx.promotionRedemption, { create: vi.fn() });
    Object.assign(tx.promotionReservation, { update: vi.fn() });
    const request = input();
    request.frozenEvaluation.applied = [{ campaignVersionId: "campaign-1", calculatedDiscount: money("5.00"), platformFunding: money("5.00"), storeFunding: money("0.00") }] as typeof request.frozenEvaluation.applied;
    await commitMarketplacePromotionRedemptions(request, asTx(tx));
    const posting = vi.mocked(postLedgerJournalWithinTransaction).mock.calls[0][1];
    const normalized = normalizeLedgerPosting(posting);
    expect(normalized.sourceReference).toMatch(/^PROMO:[A-F0-9]{64}$/);
    expect(normalized.totalDebits.toString()).toBe(normalized.totalCredits.toString());
    expect((tx as unknown as { promotionFinancialAllocation: { createMany: ReturnType<typeof vi.fn> } }).promotionFinancialAllocation.createMany).toHaveBeenCalledWith(expect.objectContaining({ data: [expect.objectContaining({ lineReference: "line-1", storeGroupReference: "group-1" })] }));
  });

  it("isolates QA acceptance coupon subsidies to sandbox ledger accounts and rejects QA/commercial mismatches", async () => {
    const tx = database();
    const reservation = { id: "res-qa-1", publicReference: "reservation-qa-ref", campaignVersionId: "campaign-1", checkoutId: "ck-1", checkoutReviewVersion: 2, customerUserId: "customer-1", status: "RESERVED", createdAt: new Date("2026-11-08T10:00:00Z"), expiresAt: new Date("2027-01-01"), promotionCodeId: null, reservedDiscountAmount: money("5.00"), reservedPlatformFunding: money("5.00"), reservedStoreFunding: money("0.00"), allocationEvidence: [{ lineReference: "line-1", storeGroupReference: "group-1", allocationType: "MERCHANDISE", basisAmount: "20.00", discountAmount: "5.00", platformFunding: "5.00", storeFunding: "0.00" }] };
    tx.promotionReservation.findMany.mockResolvedValue([reservation] as never);
    const walletFindUnique = vi.fn(async () => ({ id: "qa-wallet-1", ownerType: "PLATFORM", ownerId: "platform-sandbox-acceptance", currency: "ZAR", status: "ACTIVE", isQaIsolated: true }));
    Object.assign(tx, {
      promotionBudget: { findMany: vi.fn(async () => [{ id: "budget-1", campaignVersionId: "campaign-1" }]) },
      promotionEventIntent: { create: vi.fn() },
      promotionFinancialAllocation: { createMany: vi.fn() },
      marketplaceCheckoutStoreGroup: { findMany: vi.fn(async () => [{ id: "group-1", storeId: "store-1", deliveryFee: money("0.00"), lines: [{ id: "line-1", lineTotal: money("20.00") }] }]) },
      wallet: {
        findUnique: walletFindUnique,
        create: vi.fn(),
        update: vi.fn(),
      },
      ledgerAccount: {
        findUnique: vi.fn(async ({ where }: { where: { code?: string; walletId_purpose_currency?: { purpose: string } } }) => {
          const code = where.code ?? "";
          if (code.includes("FUNDS-HELD") || where.walletId_purpose_currency?.purpose === "HELD") return { id: "qa-held-1", code: "PLATFORM-SANDBOX-ACCEPTANCE-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY", currency: "ZAR", status: "ACTIVE" };
          if (code.includes("PROMOTION-EXPENSE") || where.walletId_purpose_currency?.purpose === "PLATFORM_PROMOTION_EXPENSE") return { id: "qa-exp-1", code: "PLATFORM-SANDBOX-ACCEPTANCE-PROMOTION-EXPENSE-ZAR", purpose: "PLATFORM_PROMOTION_EXPENSE", category: "EXPENSE", currency: "ZAR", status: "ACTIVE" };
          return { id: `qa-other-${code}`, code, currency: "ZAR", status: "ACTIVE" };
        }),
        create: vi.fn(),
        update: vi.fn(),
      },
    });
    Object.assign(tx.promotionRedemption, { create: vi.fn() });
    Object.assign(tx.promotionReservation, { update: vi.fn() });

    const qaCheckoutBase = await tx.marketplaceCheckout.findUnique();
    tx.marketplaceCheckout.findUnique.mockResolvedValue({ ...qaCheckoutBase, isQaAcceptance: true } as never);
    await expect(commitMarketplacePromotionRedemptions(input(), asTx(tx))).rejects.toThrow("strictly isolated");

    const qaOrderBase = await tx.marketplaceOrder.findUnique();
    tx.marketplaceOrder.findUnique.mockResolvedValue({ ...qaOrderBase, isQaAcceptance: true } as never);
    const p = payment();
    p.successLedgerJournal.entries[0].account.code = "PLATFORM-SANDBOX-ACCEPTANCE-CASH-CLEARING-ZAR";
    p.successLedgerJournal.entries[1].account.code = "PLATFORM-SANDBOX-ACCEPTANCE-FUNDS-HELD-ZAR";
    tx.payment.findUnique.mockResolvedValue({ ...p, isQaAcceptance: true, qaAcceptanceRunId: "qa-run" } as never);

    const request = input();
    request.reservationIds = ["res-qa-1"];
    request.frozenEvaluation.applied = [{ campaignVersionId: "campaign-1", calculatedDiscount: money("5.00"), platformFunding: money("5.00"), storeFunding: money("0.00") }] as typeof request.frozenEvaluation.applied;
    const committed = await commitMarketplacePromotionRedemptions(request, asTx(tx));
    expect(committed.fundingIntents[0]?.lines.map((l) => l.accountCode)).toEqual([
      "PLATFORM-SANDBOX-ACCEPTANCE-PROMOTION-EXPENSE-ZAR",
      "PLATFORM-SANDBOX-ACCEPTANCE-FUNDS-HELD-ZAR",
    ]);
    const { ensureLedgerAccountInTx } = await import("@/lib/services/wallet-account.service");
    expect(walletFindUnique).toHaveBeenCalledWith(expect.objectContaining({
      where: { ownerType_ownerId_currency: { ownerType: "PLATFORM", ownerId: "platform-sandbox-acceptance", currency: "ZAR" } },
    }));
    expect(ensureLedgerAccountInTx).toHaveBeenCalledWith(tx, expect.objectContaining({
      code: "PLATFORM-SANDBOX-ACCEPTANCE-PROMOTION-EXPENSE-ZAR",
      purpose: "PLATFORM_PROMOTION_EXPENSE",
    }));
    expect(ensureLedgerAccountInTx).toHaveBeenCalledWith(tx, expect.objectContaining({
      code: "PLATFORM-SANDBOX-ACCEPTANCE-FUNDS-HELD-ZAR",
      purpose: "HELD",
    }));
    const posting = vi.mocked(postLedgerJournalWithinTransaction).mock.calls[0]?.[1];
    expect(posting?.entries.map((e) => e.accountId)).toEqual(["account-expense", "account-held"]);
  });
});
