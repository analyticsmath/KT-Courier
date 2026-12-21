import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db/prisma";
import { ensureLedgerAccount, ensureWalletForOwner } from "@/lib/services/wallet-account.service";
import { postLedgerJournal } from "@/lib/services/ledger-posting.service";
import { reconcileCustomerCashback } from "@/lib/rewards/cashback.service";
import { listCashbackCandidates } from "@/lib/rewards/cashback-batch";
import { requireDisposableStoreSettlementDatabase } from "@/scripts/disposable-store-settlement-guard";

describe("cashback PostgreSQL evidence, selection and recovery", () => {
  const ids = { userId: "", payments: [] as string[], orders: [] as string[] };
  let assetAccountId = "";
  let heldAccountId = "";

  beforeAll(async () => {
    requireDisposableStoreSettlementDatabase();
    const suffix = randomUUID();
    const user = await prisma.user.create({
      data: { email: "cashback-verified-" + suffix + "@example.test", role: "CUSTOMER", status: "ACTIVE" },
    });
    ids.userId = user.id;
    const wallet = await ensureWalletForOwner({
      ownerType: "PLATFORM", ownerId: "platform", currency: "ZAR",
    });
    const asset = await ensureLedgerAccount({
      walletId: wallet.id, code: "PLATFORM-CASH-CLEARING-ZAR",
      purpose: "CASH_CLEARING", category: "ASSET", currency: "ZAR",
    });
    const held = await ensureLedgerAccount({
      walletId: wallet.id, code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR",
      purpose: "HELD", category: "LIABILITY", currency: "ZAR",
    });
    assetAccountId = asset.id;
    heldAccountId = held.id;
  });

  async function verifiedParcel(amount: string, vat: string, signatureVerified = true, initialStatus: "PENDING" | "DELIVERED" = "DELIVERED", qa: { order?: boolean; payment?: boolean } = {}) {
    const suffix = randomUUID();
    const order = await prisma.order.create({
      data: {
        orderNumber: "LOY-ORDER-" + suffix,
        source: "CUSTOMER", status: initialStatus, deliveryType: "PARCEL_DOCUMENT",
        customerId: ids.userId, pricingTaxAmount: new Prisma.Decimal(vat),
        priceEstimate: new Prisma.Decimal(amount), isQaAcceptance: qa.order ?? false,
      },
    });
    ids.orders.push(order.id);
    const journal = await postLedgerJournal({
      idempotencyKey: "loyalty-test-" + suffix,
      type: "EXTERNAL_PAYMENT_RECEIPT",
      currency: "ZAR",
      sourceReference: "LOYALTY_TEST:" + suffix.replaceAll("-", "_").toUpperCase(),
      correlationId: "LOY-PAY-" + suffix,
      actor: { kind: "SYSTEM" },
      entries: [
        { accountId: assetAccountId, direction: "DEBIT", amount, lineCode: "PROVIDER-ASSET" },
        { accountId: heldAccountId, direction: "CREDIT", amount, lineCode: "CUSTOMER-FUNDS-HELD" },
      ],
    });
    const payment = await prisma.payment.create({
      data: {
        publicReference: "LOY-PAY-" + suffix, userId: ids.userId, orderId: order.id,
        subjectType: "COURIER_ORDER", provider: "PAYSTACK",
        status: "PENDING", purpose: "ORDER", amount: new Prisma.Decimal(amount),
        currency: "ZAR", creationIdempotencyKey: "loyalty-pm-" + suffix,
        creationRequestHash: "a".repeat(64), isQaAcceptance: qa.payment ?? false,
      },
    });
    ids.payments.push(payment.id);
    const attempt = await prisma.paymentAttempt.create({
      data: {
        paymentId: payment.id, attemptNumber: 1, provider: "PAYSTACK",
        idempotencyKey: "loyalty-attempt-" + suffix, requestHash: "b".repeat(64),
        merchantReference: "loyalty-merchant-" + suffix, status: "SUCCEEDED",
        amount: new Prisma.Decimal(amount), currency: "ZAR", providerEnvironment: qa.payment ? "SANDBOX" : "PRODUCTION",
      },
    });
    const webhook = await prisma.paymentWebhookEvent.create({
      data: {
        publicReference: "pwe_" + suffix, provider: "PAYSTACK",
        environment: qa.payment ? "SANDBOX" : "PRODUCTION", eventFingerprint: createHash("sha256").update(suffix).digest("hex"),
        merchantReference: attempt.merchantReference, providerStatus: "success",
        normalizedStatus: "COMPLETE", processingStatus: signatureVerified ? "APPLIED" : "RECEIVED",
        paymentId: payment.id, attemptId: attempt.id,
        sourceAddressVerified: signatureVerified, signatureVerified, merchantVerified: true, amountVerified: true,
        providerDataVerified: true, verifiedAt: signatureVerified ? new Date() : null, appliedAt: signatureVerified ? new Date() : null,
        ledgerJournalId: journal.id,
      },
    });
    await prisma.payment.update({
      where: { id: payment.id },
      data: { status: "SUCCEEDED", successfulAttemptId: attempt.id, successWebhookEventId: webhook.id, successLedgerJournalId: journal.id, providerConfirmedAt: new Date(), succeededAt: new Date(), version: { increment: 1 } },
    });
    return { paymentId: payment.id, orderId: order.id };
  }

  // Payment webhook events, payment receipt journals and their audit trails
  // are deliberately immutable even in a disposable database. Never weaken
  // production triggers to clean a test fixture; discard the isolated DB.
  afterAll(async () => { await prisma.$disconnect(); });


  it("posts verified wallet awards once, enforces gross budget and recovers cancellation", async () => {
    const offer = await prisma.customerCashbackOffer.create({ data: {
      publicReference: "CB-" + randomUUID(), operationId: randomUUID(), requestHash: "a".repeat(64),
      name: "Test-only cashback", description: "Isolated test fixture", mechanism: "PERCENTAGE",
      value: new Prisma.Decimal(10), minimumAmount: new Prisma.Decimal(40), maximumAmount: new Prisma.Decimal(10),
      approvedBudget: new Prisma.Decimal(10), perCustomerLimit: 2, customerIds: [ids.userId],
      startsAt: new Date(Date.now() - 60000), endsAt: new Date(Date.now() + 600000), status: "ACTIVE",
      createdByUserId: "fixture-creator", approvedByUserId: "fixture-approver", approvedAt: new Date(), activatedAt: new Date(),
    } });
    const parcel = await verifiedParcel("102.99", "2.00");
    const pending = await verifiedParcel("100", "0", true, "PENDING");
    const qa = await verifiedParcel("100", "0", true, "DELIVERED", { payment: true });
    const candidates = await listCashbackCandidates(200);
    expect(candidates).toContainEqual({ customerId: ids.userId, paymentId: parcel.paymentId });
    expect(candidates).not.toContainEqual({ customerId: ids.userId, paymentId: pending.paymentId });
    expect(candidates).not.toContainEqual({ customerId: ids.userId, paymentId: qa.paymentId });
    expect(await reconcileCustomerCashback(ids.userId, pending.paymentId)).toBe("DEFERRED");
    await expect(reconcileCustomerCashback(ids.userId, qa.paymentId)).rejects.toThrow(/QA_ISOLATION/);
    expect(await reconcileCustomerCashback(ids.userId, parcel.paymentId)).toBe("AWARDED");
    expect(await reconcileCustomerCashback(ids.userId, parcel.paymentId)).toBe("UNCHANGED");
    const receipt = await prisma.customerCashbackEvaluation.findUniqueOrThrow({ where: { paymentId: parcel.paymentId } });
    expect(receipt.issuedAmount.toFixed(2)).toBe("10.00");
    expect(receipt.offerId).toBe(offer.id);
    expect(receipt.awardJournalId).toBeTruthy();
    const exhausted = await verifiedParcel("100", "0");
    expect(await reconcileCustomerCashback(ids.userId, exhausted.paymentId)).toBe("NOT_ELIGIBLE");
    await prisma.order.update({ where: { id: parcel.orderId }, data: { status: "CANCELLED" } });
    expect(await reconcileCustomerCashback(ids.userId, parcel.paymentId)).toBe("RECOVERED");
    expect(await reconcileCustomerCashback(ids.userId, parcel.paymentId)).toBe("UNCHANGED");
    const reversed = await prisma.customerCashbackEvaluation.findUniqueOrThrow({ where: { paymentId: parcel.paymentId } });
    expect(reversed.status).toBe("REVERSED");
    expect(reversed.recoveredAmount.toFixed(2)).toBe("10.00");
    const later = await verifiedParcel("100", "0");
    expect(await reconcileCustomerCashback(ids.userId, later.paymentId)).toBe("NOT_ELIGIBLE");
  });
});
