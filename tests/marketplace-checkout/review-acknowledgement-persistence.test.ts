import { describe, expect, it, vi } from "vitest";
import { acknowledgeMarketplaceCheckoutReviewPersisted, reviewMarketplaceCheckout } from "@/lib/marketplace-checkout/checkout-review-persistence.service";
import { MarketplaceCheckoutError } from "@/lib/marketplace-checkout/errors";
import type { ReviewLine } from "@/lib/marketplace-checkout/checkout-review.service";

const owner = { type: "CUSTOMER" as const, userId: "customer-1" };
const ineligibleWelcomeAdapter = {
  checkEligibility: vi.fn().mockResolvedValue({ eligible: false, discountAmountZar: "0.00" }),
};
const checkout = {
  id: "checkout-id", publicReference: "checkout-1", status: "VALIDATING", version: 2, reviewVersion: 1, currency: "ZAR", grandTotal: "10.00",
  commercialFingerprint: null, acceptedFingerprint: null, contactSnapshotId: "contact-1", addressSnapshotId: "address-1", addressServiceAreaReference: "area-1", sourceGroups: [{ id: "group-1", storeId: "store-1" }],
  settlementEvidenceVersions: ["settlement-evidence:v1:frozen"],
  groups: [{ storeReference: "store-1", pickupLocationReference: "pickup-1", fulfilmentMode: "COURIER_DELIVERY", lines: [{ lineReference: "line-1", storeReference: "store-1", offerReference: "offer-1", variantReference: "variant-1", quantity: 1, priceVersion: "price-1", publicationVersion: "pub-1", baseUnitPrice: "10.00", modifierUnitTotal: "0.00", lineTotal: "10.00" }] }],
};

describe("marketplace checkout review and acknowledgement persistence", () => {
  it.each([
    ["DIGITAL_ONLY", "CHANGES_REQUIRED"],
    ["DEPOSIT_PLUS_COD", "READY_FOR_REVIEW"],
  ] as const)("only makes an explicit eligible split acknowledgeable under a restricted policy (%s)", async (paymentPreference, expectedStatus) => {
    const persistReview = vi.fn();
    const repository = { transaction: async (work: () => Promise<unknown>) => work(), lockCheckout: vi.fn().mockResolvedValue(checkout), findOperation: vi.fn().mockResolvedValue(null), freezeSettlementEvidence: vi.fn().mockResolvedValue({ commercialFingerprint: "frozen-fingerprint", evidence: [], paymentPlans: [], cashEligibility: { eligible: true, payInFullWhenCashEligible: false } }), persistReview };
    const result = await reviewMarketplaceCheckout(repository as never, {
      reference: "checkout-1", owner, paymentPreference, operationId: "review-0001", requestHash: "same", expectedVersion: 2, commissionPolicyVersion: "plan-1",
      welcomeEligibilityAdapter: ineligibleWelcomeAdapter,
      quoteAdapter: { quoteStoreGroup: async () => ({ fee: "5.00", currency: "ZAR", publicReference: "quote-1", version: "rule-1", expiresAt: new Date(Date.now() + 60_000), serviceabilityReference: "area-1", serviceLevel: "SAME_DAY" }) },
      resolveLine: async (line: ReviewLine) => ({ lineReference: line.lineReference, available: true, quantity: 1, priceVersion: "price-1", publicationVersion: "pub-1", baseUnitPrice: "10.00", modifierUnitTotal: "0.00", lineTotal: "10.00", modifierValid: true }),
    });
    expect(result.status).toBe(expectedStatus);
    expect(persistReview.mock.calls[0][0].result.status).toBe(expectedStatus);
  });
  it("persists exact review snapshots and replays equal operations", async () => {
    const persistReview = vi.fn();
    const repository = { transaction: async (work: () => Promise<unknown>) => work(), lockCheckout: vi.fn().mockResolvedValue(checkout), findOperation: vi.fn().mockResolvedValue(null), freezeSettlementEvidence: vi.fn().mockResolvedValue({ commercialFingerprint: "frozen-fingerprint", evidence: [] }), persistReview };
    const result = await reviewMarketplaceCheckout(repository as never, {
      reference: "checkout-1", owner, operationId: "review-0001", requestHash: "same", expectedVersion: 2, commissionPolicyVersion: "plan-1",
      welcomeEligibilityAdapter: ineligibleWelcomeAdapter,
      quoteAdapter: { quoteStoreGroup: async () => ({ fee: "5.00", currency: "ZAR", publicReference: "quote-1", version: "rule-1", expiresAt: new Date(Date.now() + 60_000), serviceabilityReference: "area-1", serviceLevel: "SAME_DAY" }) },
      resolveLine: async (line: ReviewLine) => ({ lineReference: line.lineReference, available: true, quantity: 1, priceVersion: "price-1", publicationVersion: "pub-1", baseUnitPrice: "10.00", modifierUnitTotal: "0.00", lineTotal: "10.00", modifierValid: true }),
    });
    expect(result).toMatchObject({ status: "READY_FOR_REVIEW", grandTotal: "15.00", reviewVersion: 2 });
    expect(persistReview).toHaveBeenCalledOnce();
    repository.findOperation.mockResolvedValueOnce({ requestHash: "same", response: result });
    await expect(reviewMarketplaceCheckout(repository as never, { reference: "checkout-1", owner, operationId: "review-0001", requestHash: "same", expectedVersion: 2, commissionPolicyVersion: "plan-1", quoteAdapter: {} as never, resolveLine: async () => { throw new Error("not replayed"); } })).resolves.toEqual(result);
  });
  it("rejects changed operation meaning and stale acknowledgement", async () => {
    const reviewRepository = { transaction: async (work: () => Promise<unknown>) => work(), lockCheckout: vi.fn().mockResolvedValue(checkout), findOperation: vi.fn().mockResolvedValue({ requestHash: "first", response: {} }), freezeSettlementEvidence: vi.fn(), persistReview: vi.fn() };
    await expect(reviewMarketplaceCheckout(reviewRepository as never, { reference: "checkout-1", owner, operationId: "review-0001", requestHash: "other", expectedVersion: 2, commissionPolicyVersion: "plan-1", quoteAdapter: {} as never, resolveLine: async () => { throw new Error("not reached"); } })).rejects.toThrow();
    const acknowledgementRepository = { transaction: async (work: () => Promise<unknown>) => work(), lockCheckout: vi.fn().mockResolvedValue({ ...checkout, status: "READY_FOR_REVIEW", reviewVersion: 2, commercialFingerprint: "fingerprint", changes: [] }), findOperation: vi.fn().mockResolvedValue(null), createAcknowledgement: vi.fn() };
    await expect(acknowledgeMarketplaceCheckoutReviewPersisted(acknowledgementRepository as never, { reference: "checkout-1", owner, operationId: "ack-0001", requestHash: "ack", expectedVersion: 2, reviewVersion: 1, commercialFingerprint: "fingerprint", acknowledgedTotalReference: "15.00", termsVersion: "terms-1", privacyVersion: "privacy-1", refundPolicyReferences: ["refund-1"] })).rejects.toThrow();
  });
  it("fails the whole review before persistence when one store lacks frozen settlement evidence", async () => {
    const persistReview = vi.fn();
    const repository = { transaction: async (work: () => Promise<unknown>) => work(), lockCheckout: vi.fn().mockResolvedValue(checkout), findOperation: vi.fn().mockResolvedValue(null), freezeSettlementEvidence: vi.fn().mockRejectedValue(new MarketplaceCheckoutError("SELLER_SETTLEMENT_EVIDENCE_INCOMPLETE", "missing seller settlement authority")), persistReview };
    await expect(reviewMarketplaceCheckout(repository as never, {
      reference: "checkout-1", owner, operationId: "review-evidence-missing", requestHash: "same", expectedVersion: 2, commissionPolicyVersion: "plan-1",
      welcomeEligibilityAdapter: ineligibleWelcomeAdapter,
      quoteAdapter: { quoteStoreGroup: async () => ({ fee: "5.00", currency: "ZAR", publicReference: "quote-1", version: "rule-1", expiresAt: new Date(Date.now() + 60_000), serviceabilityReference: "area-1", serviceLevel: "SAME_DAY" }) },
      resolveLine: async (line: ReviewLine) => ({ lineReference: line.lineReference, available: true, quantity: 1, priceVersion: "price-1", publicationVersion: "pub-1", baseUnitPrice: "10.00", modifierUnitTotal: "0.00", lineTotal: "10.00", modifierValid: true }),
    })).rejects.toMatchObject({ code: "SELLER_SETTLEMENT_EVIDENCE_INCOMPLETE" });
    expect(persistReview).not.toHaveBeenCalled();
  });
  it("applies first-store welcome discount for an eligible customer and persists distributed allocation evidence", async () => {
    const persistReview = vi.fn();
    const repository = { transaction: async (work: () => Promise<unknown>) => work(), lockCheckout: vi.fn().mockResolvedValue(checkout), findOperation: vi.fn().mockResolvedValue(null), freezeSettlementEvidence: vi.fn().mockResolvedValue({ commercialFingerprint: "frozen-fingerprint-welcome", evidence: [] }), persistReview };
    const eligibleAdapter = {
      checkEligibility: vi.fn().mockResolvedValue({ eligible: true, discountAmountZar: "10.00" }),
    };
    const result = await reviewMarketplaceCheckout(repository as never, {
      reference: "checkout-1", owner, operationId: "review-welcome-001", requestHash: "same-welcome", expectedVersion: 2, commissionPolicyVersion: "plan-1",
      welcomeEligibilityAdapter: eligibleAdapter,
      quoteAdapter: { quoteStoreGroup: async () => ({ fee: "5.00", currency: "ZAR", publicReference: "quote-1", version: "rule-1", expiresAt: new Date(Date.now() + 60_000), serviceabilityReference: "area-1", serviceLevel: "SAME_DAY" }) },
      resolveLine: async (line: ReviewLine) => ({ lineReference: line.lineReference, available: true, quantity: 1, priceVersion: "price-1", publicationVersion: "pub-1", baseUnitPrice: "10.00", modifierUnitTotal: "0.00", lineTotal: "10.00", modifierValid: true }),
    });
    expect(result).toMatchObject({
      status: "READY_FOR_REVIEW",
      merchandiseSubtotal: "10.00",
      deliveryFeeTotal: "5.00",
      promotionDiscount: "10.00",
      grandTotal: "5.00",
      promotionEvidence: expect.objectContaining({
        type: "FIRST_STORE_WELCOME",
        discountAmount: "10.00",
        totalPlatformFunding: "10.00",
        allocations: [{ storeReference: "store-1", platformFundedDiscount: "10.00", storeFundedDiscount: "0.00" }],
      }),
    });
    expect(persistReview).toHaveBeenCalledOnce();
  });
  it("fails closed with CHECKOUT_REVIEW_REQUIRED when welcome eligibility lookup fails", async () => {
    const persistReview = vi.fn();
    const repository = { transaction: async (work: () => Promise<unknown>) => work(), lockCheckout: vi.fn().mockResolvedValue(checkout), findOperation: vi.fn().mockResolvedValue(null), freezeSettlementEvidence: vi.fn(), persistReview };
    const failingAdapter = {
      checkEligibility: vi.fn().mockRejectedValue(new Error("Lookup timeout or database failure")),
    };
    await expect(reviewMarketplaceCheckout(repository as never, {
      reference: "checkout-1", owner, operationId: "review-welcome-fail", requestHash: "same", expectedVersion: 2, commissionPolicyVersion: "plan-1",
      welcomeEligibilityAdapter: failingAdapter,
      quoteAdapter: { quoteStoreGroup: async () => ({ fee: "5.00", currency: "ZAR", publicReference: "quote-1", version: "rule-1", expiresAt: new Date(Date.now() + 60_000), serviceabilityReference: "area-1", serviceLevel: "SAME_DAY" }) },
      resolveLine: async (line: ReviewLine) => ({ lineReference: line.lineReference, available: true, quantity: 1, priceVersion: "price-1", publicationVersion: "pub-1", baseUnitPrice: "10.00", modifierUnitTotal: "0.00", lineTotal: "10.00", modifierValid: true }),
    })).rejects.toMatchObject({
      code: "CHECKOUT_REVIEW_REQUIRED",
      message: expect.stringContaining("Welcome promotion eligibility could not be verified safely"),
    });
    expect(persistReview).not.toHaveBeenCalled();
  });
  it("persists an exact acknowledgement after matching commercial evidence", async () => {
    const createAcknowledgement = vi.fn();
    const repository = { transaction: async (work: () => Promise<unknown>) => work(), lockCheckout: vi.fn().mockResolvedValue({ ...checkout, status: "READY_FOR_REVIEW", reviewVersion: 2, grandTotal: "15.00", commercialFingerprint: "fingerprint", changes: [{ type: "DELIVERY_FEE_CHANGED" }] }), findOperation: vi.fn().mockResolvedValue(null), createAcknowledgement };
    await expect(acknowledgeMarketplaceCheckoutReviewPersisted(repository as never, { reference: "checkout-1", owner, operationId: "ack-0001", requestHash: "ack", expectedVersion: 2, reviewVersion: 2, commercialFingerprint: "fingerprint", acknowledgedTotalReference: "15.00", termsVersion: "terms-1", privacyVersion: "privacy-1", refundPolicyReferences: ["refund-1"] })).resolves.toEqual({ acknowledged: true, reviewVersion: 2, checkoutVersion: 3 });
    expect(createAcknowledgement).toHaveBeenCalledOnce();
    expect(createAcknowledgement).toHaveBeenCalledWith(expect.objectContaining({ checkoutVersion: 3, settlementEvidenceVersions: ["settlement-evidence:v1:frozen"] }));
  });
  it("replays the saved version after later checkout changes instead of inventing a new version", async () => {
    const response = { acknowledged: true as const, reviewVersion: 2, checkoutVersion: 3 };
    const repository = { transaction: async (work: () => Promise<unknown>) => work(), lockCheckout: vi.fn().mockResolvedValue({ ...checkout, version: 8 }), findOperation: vi.fn().mockResolvedValue({ requestHash: "ack", response }), createAcknowledgement: vi.fn() };
    await expect(acknowledgeMarketplaceCheckoutReviewPersisted(repository as never, { reference: "checkout-1", owner, operationId: "ack-0001", requestHash: "ack", expectedVersion: 2, reviewVersion: 2, commercialFingerprint: "fingerprint", acknowledgedTotalReference: "15.00", termsVersion: "terms-1", privacyVersion: "privacy-1", refundPolicyReferences: ["refund-1"] })).resolves.toEqual(response);
    expect(repository.createAcknowledgement).not.toHaveBeenCalled();
  });
  it("requires refresh when a historical receipt has no stored checkout version", async () => {
    const repository = { transaction: async (work: () => Promise<unknown>) => work(), lockCheckout: vi.fn().mockResolvedValue({ ...checkout, version: 8 }), findOperation: vi.fn().mockResolvedValue({ requestHash: "ack", response: { acknowledged: true, reviewVersion: 2 } }), createAcknowledgement: vi.fn() };
    await expect(acknowledgeMarketplaceCheckoutReviewPersisted(repository as never, { reference: "checkout-1", owner, operationId: "ack-0001", requestHash: "ack", expectedVersion: 2, reviewVersion: 2, commercialFingerprint: "fingerprint", acknowledgedTotalReference: "15.00", termsVersion: "terms-1", privacyVersion: "privacy-1", refundPolicyReferences: ["refund-1"] })).rejects.toMatchObject({ code: "CHECKOUT_OPERATION_CONFLICT" });
    expect(repository.createAcknowledgement).not.toHaveBeenCalled();
  });
});
