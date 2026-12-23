import { fundSyntheticManagedCampaign, requireSyntheticMarketingDatabase } from "./managed-marketing-funded-fixture";
import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db/prisma";
import { ManagedMarketingService } from "@/lib/advertising/managed-marketing.service";
import { buildPaystackReceiptPosting } from "@/lib/payments/providers/paystack/paystack-ledger-posting-policy";
import { postLedgerJournal } from "@/lib/services/ledger-posting.service";
import { ensureLedgerAccount, ensureWalletForOwner } from "@/lib/services/wallet-account.service";
import { syncSystemPermissions } from "@/lib/auth/permissions";
import { PrivateMediaOwnerType, PrivateMediaPurpose, PrivateMediaStatus, StoreStatus, UserRole, UserStatus } from "@/types/db";

const marker = `MMRR${randomUUID().replaceAll("-", "").toUpperCase()}`;
const service = new ManagedMarketingService();
let adminId = ""; let storeUserId = ""; let storeId = ""; let packageReference = ""; let channelReference = ""; let placementReference = ""; let creativeReference = "";
const admin = () => ({ actorUserId: adminId, actorRole: UserRole.ADMIN });
const storeActor = () => ({ actorUserId: storeUserId, actorRole: UserRole.STORE });

beforeAll(async () => {
  await requireSyntheticMarketingDatabase();
  await syncSystemPermissions({ actorUserId: `phase-b-${marker}` });
  const [operator, storeUser] = await Promise.all([
    prisma.user.create({ data: { email: `${marker.toLowerCase()}-admin@example.test`, passwordHash: "phase-b-test-only", name: "Marketing reporting admin", role: UserRole.ADMIN, status: UserStatus.ACTIVE } }),
    prisma.user.create({ data: { email: `${marker.toLowerCase()}-store@example.test`, passwordHash: "phase-b-test-only", name: "Marketing reporting store", role: UserRole.STORE, status: UserStatus.ACTIVE } }),
  ]);
  adminId = operator.id; storeUserId = storeUser.id;
  const store = await prisma.store.create({ data: { ownerUserId: storeUserId, name: "Revenue proof store", slug: `${marker.toLowerCase()}-store`, status: StoreStatus.ACTIVE } }); storeId = store.id;
  const channel = await service.createChannel({ ...admin(), code: `${marker}_CHANNEL`, displayName: "Revenue proof channel" }); channelReference = channel.publicReference;
  const placement = await service.createPlacement({ ...admin(), code: `${marker}_PLACEMENT`, displayName: "Revenue proof placement", channelReference, kind: "MANUAL_EXTERNAL", externalPlacementReference: "operator:revenue-proof" }); placementReference = placement.publicReference;
  const packageVersion = await service.createPackage({ ...admin(), code: `${marker}_PACKAGE`, name: "Revenue proof package", channel: "FACEBOOK", channelReferences: [channelReference], packageTerms: { proof: "revenue" }, priceAmount: "100.00", taxRate: "0.1500", effectiveAt: new Date("2031-01-01T00:00:00.000Z") });
  await service.activatePackage(packageVersion.publicReference, admin()); packageReference = packageVersion.publicReference;
  const creative = await prisma.privateMediaObject.create({ data: { publicReference: `PMO-${marker}`, ownerType: PrivateMediaOwnerType.STORE, ownerId: storeId, purpose: PrivateMediaPurpose.OTHER, status: PrivateMediaStatus.READY, storageProvider: "test", storageKey: `revenue-proof/${marker}`, originalFileName: "creative.png", declaredMimeType: "image/png", detectedMimeType: "image/png", byteSize: 42, checksum: marker, createdByUserId: storeUserId } }); creativeReference = creative.publicReference;
});

async function approvedCampaign(operationId: string) {
  const request = await service.createDraft({ actor: storeActor(), packageReference, selections: [{ channelReference, placementReferences: [placementReference] }], objective: "Revenue proof campaign", audience: { segment: "proof" }, message: "Revenue reporting proof campaign.", destinationLink: "https://example.test/revenue", startsAt: new Date("2032-02-01T00:00:00.000Z"), endsAt: new Date("2032-02-20T00:00:00.000Z"), operationId: `${operationId}-DRAFT` });
  await service.attachCreative(storeActor(), request.publicReference, { source: "PRIVATE_MEDIA", mediaReference: creativeReference });
  await service.submitDraft(storeActor(), request.publicReference, `${operationId}-SUBMIT`);
  await service.beginReview(admin(), request.publicReference, `${operationId}-REVIEW`);
  await service.approveRequest(admin(), request.publicReference, `${operationId}-APPROVE`);
  return request;
}

afterEach(() => { vi.useRealTimers(); });

describe("Phase B managed-marketing revenue/reporting PostgreSQL production-service proof", () => {
  it("uses committed package economics, recognizes verified payment exactly once, balances revenue evidence, and reports operator performance", async () => {
    const request = await approvedCampaign(`${marker}-CAMPAIGN`);
    const prepared = await service.preparePayment(storeActor(), request.publicReference, `${marker}-PAYMENT`);
    const payment = await prisma.payment.findUniqueOrThrow({ where: { publicReference: prepared.publicReference } });
    expect(payment.amount.toFixed(2)).toBe("115.00");
    expect((await service.preparePayment(storeActor(), request.publicReference, `${marker}-PAYMENT-RETRY`)).publicReference).toBe(prepared.publicReference);
    const platform = await ensureWalletForOwner({ ownerType: "PLATFORM", ownerId: "platform", currency: "ZAR" });
    const [cash, held] = await Promise.all([
      ensureLedgerAccount({ walletId: platform.id, code: "PLATFORM-CASH-CLEARING-ZAR", purpose: "CASH_CLEARING", category: "ASSET", currency: "ZAR" }),
      ensureLedgerAccount({ walletId: platform.id, code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY", currency: "ZAR" }),
    ]);
    const receipt = await postLedgerJournal({ idempotencyKey: `${marker}-RECEIPT`, sourceReference: `proof:${marker}-RECEIPT`, correlationId: payment.publicReference, type: "EXTERNAL_PAYMENT_RECEIPT", currency: "ZAR", actor: { kind: "SYSTEM" }, entries: [{ accountId: cash.id, direction: "DEBIT", amount: "115.00", lineCode: "MM_RECEIPT_CASH" }, { accountId: held.id, direction: "CREDIT", amount: "115.00", lineCode: "MM_RECEIPT_HELD" }] });
    const attempt = await prisma.paymentAttempt.create({ data: { paymentId: payment.id, publicReference: `pat_${marker}`.slice(0, 80), attemptNumber: 1, provider: "PAYSTACK", idempotencyKey: `${marker}-ATTEMPT`, requestHash: "a".repeat(64), merchantReference: `kt:payment:${payment.publicReference}:attempt:1`, status: "SUCCEEDED", amount: payment.amount, currency: "ZAR", providerEnvironment: "SANDBOX", providerCredentialVersion: "proof-v1", providerReference: `${marker}-PROVIDER`, completedAt: new Date(), providerConfirmedAt: new Date() } });
    const webhook = await prisma.paymentWebhookEvent.create({ data: { publicReference: `pwe_${marker}`.slice(0, 80), provider: "PAYSTACK", environment: "SANDBOX", eventFingerprint: "b".repeat(64), merchantReference: attempt.merchantReference, providerPaymentId: `${marker}-PROVIDER`, providerStatus: "COMPLETE", normalizedStatus: "COMPLETE", processingStatus: "APPLIED", paymentId: payment.id, attemptId: attempt.id, ledgerJournalId: receipt.id, sourceAddressVerified: true, signatureVerified: true, merchantVerified: true, amountVerified: true, providerDataVerified: true, verifiedAt: new Date(), appliedAt: new Date() } });
    await prisma.payment.update({ where: { id: payment.id }, data: { status: "SUCCEEDED", version: 1, successfulAttemptId: attempt.id, successWebhookEventId: webhook.id, successLedgerJournalId: receipt.id, providerConfirmedAt: new Date(), succeededAt: new Date(), reconciliationStatus: "RESOLVED" } });
    const results = await Promise.all([service.recognizeVerifiedPayment(payment.id), service.recognizeVerifiedPayment(payment.id)]);
    expect(results[0].id).toBe(results[1].id);
    const evidence = await prisma.managedMarketingBillingEvidence.findUniqueOrThrow({ where: { paymentId: payment.id }, include: { revenueLedgerJournal: { include: { entries: true } } } });
    expect(evidence.revenueAmount.toFixed(2)).toBe("100.00"); expect(evidence.taxAmount.toFixed(2)).toBe("15.00"); expect(evidence.revenueLedgerJournal.totalDebits.equals(evidence.revenueLedgerJournal.totalCredits)).toBe(true);
    expect(evidence.revenueLedgerJournal.sourceReference).toBe(`MM_REVENUE:${request.publicReference.toUpperCase()}`);
    expect(evidence.revenueLedgerJournal.entries.find(entry => entry.direction === "DEBIT")?.accountId).toBe(held.id);
    await service.scheduleRequest(admin(), request.publicReference, `${marker}-SCHEDULE`);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2032-02-11T00:00:00.000Z"));
    await service.runManually(admin(), request.publicReference, { operationId: `${marker}-RUN`, externalReference: "manual-revenue-proof", actualStartedAt: new Date("2032-02-02T00:00:00.000Z") });
    await service.recordPerformance(admin(), request.publicReference, { operationId: `${marker}-PERFORMANCE`, periodStartsAt: new Date("2032-02-02T00:00:00.000Z"), periodEndsAt: new Date("2032-02-03T00:00:00.000Z"), impressions: 1000, clicks: 50, conversions: 4, externalReference: "manual-revenue-proof" });
    const report = await service.getOwnReport(storeActor(), request.publicReference);
    expect(report.commercial.reconciliationStatus).toBe("RECONCILED"); expect(report.performance).toEqual({ impressions: 1000, clicks: 50, conversions: 4 });
    await prisma.payment.update({ where: { id: payment.id }, data: { reconciliationStatus: "REQUIRED" } });
    const heldReport = await service.getOwnReport(storeActor(), request.publicReference);
    expect(heldReport.commercial).toMatchObject({
      reconciliationStatus: "RECONCILIATION_REQUIRED", recognizedRevenueAmount: "0.00",
      recognizedTaxAmount: "0.00", committedGrossAmount: "115.00",
    });
    await prisma.payment.update({ where: { id: payment.id }, data: { reconciliationStatus: "RESOLVED" } });
    const restored = await service.getOwnReport(storeActor(), request.publicReference);
    expect(restored.commercial).toMatchObject({
      reconciliationStatus: "RECONCILED", recognizedRevenueAmount: "100.00", recognizedTaxAmount: "15.00",
    });
  });

  it("recognizes a canonical production Verify API recovery receipt without fabricating a signed webhook", async () => {
    const tag = `${marker}-VERIFY`;
    const request = await approvedCampaign(tag);
    const prepared = await service.preparePayment(storeActor(), request.publicReference, `${tag}-PAYMENT`);
    const payment = await prisma.payment.findUniqueOrThrow({ where: { publicReference: prepared.publicReference } });
    const platform = await ensureWalletForOwner({ ownerType: "PLATFORM", ownerId: "platform", currency: "ZAR" });
    const [cash, held] = await Promise.all([
      ensureLedgerAccount({ walletId: platform.id, code: "PLATFORM-CASH-CLEARING-ZAR", purpose: "CASH_CLEARING", category: "ASSET", currency: "ZAR" }),
      ensureLedgerAccount({ walletId: platform.id, code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY", currency: "ZAR" }),
    ]);
    // Synthetic evidence is confined to the existing disposable CI database;
    // no transaction is sent to Paystack.
    const providerId = String(BigInt("0x" + randomUUID().replaceAll("-", "").slice(0, 12)));
    const attempt = await prisma.paymentAttempt.create({ data: { paymentId: payment.id, publicReference: `pat_${tag}`.slice(0, 80), attemptNumber: 1, provider: "PAYSTACK", idempotencyKey: `${tag}-ATTEMPT`, requestHash: "a".repeat(64), merchantReference: `kt:payment:${payment.publicReference}:attempt:1`, status: "SUCCEEDED", amount: payment.amount, currency: "ZAR", providerEnvironment: "PRODUCTION", providerCredentialVersion: "proof-v1", providerReference: providerId, providerStatusCode: "success", completedAt: new Date(), providerConfirmedAt: new Date() } });
    const receipt = await postLedgerJournal(buildPaystackReceiptPosting({ paymentPublicReference: payment.publicReference, attemptPublicReference: attempt.publicReference ?? `attempt-${attempt.attemptNumber}`, eventPublicReference: `verify:${attempt.merchantReference}`, providerPaymentId: providerId, amount: payment.amount.toFixed(2), cashClearingAccountId: cash.id, customerFundsHeldAccountId: held.id }));
    await prisma.$transaction(async tx => {
      await tx.payment.update({ where: { id: payment.id }, data: { provider: "PAYSTACK", status: "SUCCEEDED", version: { increment: 1 }, successfulAttemptId: attempt.id, successLedgerJournalId: receipt.id, providerConfirmedAt: new Date(), succeededAt: new Date(), reconciliationStatus: "RESOLVED", metadata: { verifiedVia: "PAYSTACK_VERIFY_API" } } });
      await tx.paymentStatusHistory.create({ data: { paymentId: payment.id, attemptId: attempt.id, fromStatus: payment.status, toStatus: "SUCCEEDED", reasonCode: "PAYSTACK_VERIFY_API_CONFIRMED", actorType: "PROVIDER", metadata: { providerPaymentId: providerId, ledgerJournalReference: receipt.reference } } });
    });
    const recognized = await service.recognizeVerifiedPayment(payment.id);
    expect((await service.recognizeVerifiedPayment(payment.id)).id).toBe(recognized.id);
    expect(recognized.grossAmount.toFixed(2)).toBe("115.00");
    expect(recognized.revenueAmount.toFixed(2)).toBe("100.00");
    expect(recognized.taxAmount.toFixed(2)).toBe("15.00");
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } })).successWebhookEventId).toBeNull();
    expect(await prisma.paymentWebhookEvent.count({ where: { paymentId: payment.id } })).toBe(0);
    await expect(service.scheduleRequest(admin(), request.publicReference, `${tag}-SCHEDULE`))
      .resolves.toMatchObject({ status: "SCHEDULED" });
    expect((await service.getOwnReport(storeActor(), request.publicReference)).commercial.reconciliationStatus).toBe("RECONCILED");
  });

  it("orders performance records by recordedAt DESC in request queries", async () => {
    const request = await approvedCampaign(`${marker}-ORDERING`);
    await fundSyntheticManagedCampaign(service, storeActor(), request.publicReference, `${marker}-ORDERING-FUND`);
    await service.scheduleRequest(admin(), request.publicReference, `${marker}-ORDERING-SCHEDULE`);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2032-02-11T00:00:00.000Z"));
    await service.runManually(admin(), request.publicReference, { operationId: `${marker}-ORDERING-RUN`, externalReference: "manual-ordering-proof", actualStartedAt: new Date("2032-02-02T00:00:00.000Z") });
    await service.recordPerformance(admin(), request.publicReference, { operationId: `${marker}-PERF-A`, periodStartsAt: new Date("2032-02-02T00:00:00.000Z"), periodEndsAt: new Date("2032-02-05T00:00:00.000Z"), impressions: 400, clicks: 20, conversions: 2, externalReference: "perf-a" });
    await service.recordPerformance(admin(), request.publicReference, { operationId: `${marker}-PERF-B`, periodStartsAt: new Date("2032-02-06T00:00:00.000Z"), periodEndsAt: new Date("2032-02-10T00:00:00.000Z"), impressions: 900, clicks: 45, conversions: 5, externalReference: "perf-b" });
    const owned = await service.getOwnRequest(storeActor(), request.publicReference);
    expect(owned.performanceRecords).toBeDefined();
    expect(owned.performanceRecords.length).toBe(2);
    expect(owned.performanceRecords[0].impressions).toBe(900);
    expect(owned.performanceRecords[1].impressions).toBe(400);
  });
});
