import { requireDisposableAuditDatabase } from "@/scripts/disposable-audit-database-guard";
import { createHash } from "node:crypto";
import { prisma } from "@/lib/db/prisma";
import { postLedgerJournal } from "@/lib/services/ledger-posting.service";
import { ensureLedgerAccount, ensureWalletForOwner } from "@/lib/services/wallet-account.service";
import type { ManagedMarketingService, ManagedMarketingRequestActor } from "@/lib/advertising/managed-marketing.service";

export async function requireSyntheticMarketingDatabase() {
  if (process.env.KT_AUDIT_REGRESSION_SUITE === "marketing_revenue") {
    await requireDisposableAuditDatabase(prisma, "marketing_revenue");
    return;
  }
  const url = new URL(process.env.DATABASE_URL ?? "postgres://invalid/invalid");
  if (process.env.NODE_ENV !== "test" || process.env.KT_PHASEB_RUNTIME_APPROVED !== "1" ||
      url.pathname !== "/kt_courier_phase_b_runtime_disposable" || url.username !== "kt_courier_phase_b_runtime" ||
      !["localhost", "127.0.0.1"].includes(url.hostname)) throw new Error("Named disposable Phase B database required for synthetic campaign fixture.");
  const [connection] = await prisma.$queryRaw<Array<{ database: string; role: string }>>`SELECT current_database() AS database, current_user AS role`;
  if (connection?.database !== url.pathname.slice(1) || connection.role !== url.username) {
    throw new Error("Phase B database identity did not match the disposable configuration.");
  }
}

export async function fundSyntheticManagedCampaign(service: ManagedMarketingService, actor: ManagedMarketingRequestActor, reference: string, marker: string) {
  await requireSyntheticMarketingDatabase();
  const prepared = await service.preparePayment(actor, reference, `${marker}-PAYMENT`);
  const payment = await prisma.payment.findUniqueOrThrow({ where: { publicReference: prepared.publicReference } });
  const platform = await ensureWalletForOwner({ ownerType: "PLATFORM", ownerId: "platform", currency: "ZAR" });
  const [cash, held] = await Promise.all([
    ensureLedgerAccount({ walletId: platform.id, code: "PLATFORM-CASH-CLEARING-ZAR", purpose: "CASH_CLEARING", category: "ASSET", currency: "ZAR" }),
    ensureLedgerAccount({ walletId: platform.id, code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY", currency: "ZAR" }),
  ]);
  const receipt = await postLedgerJournal({ idempotencyKey: `${marker}-RECEIPT`, sourceReference: `proof:${marker}-RECEIPT`, correlationId: payment.publicReference, type: "EXTERNAL_PAYMENT_RECEIPT", currency: "ZAR", actor: { kind: "SYSTEM" }, entries: [{ accountId: cash.id, direction: "DEBIT", amount: payment.amount.toFixed(2), lineCode: "MM_RECEIPT_CASH" }, { accountId: held.id, direction: "CREDIT", amount: payment.amount.toFixed(2), lineCode: "MM_RECEIPT_HELD" }] });
  const attempt = await prisma.paymentAttempt.create({ data: { paymentId: payment.id, publicReference: `pat_${marker}`.slice(0, 80), attemptNumber: 1, provider: "PAYSTACK", idempotencyKey: `${marker}-ATTEMPT`, requestHash: createHash("sha256").update(marker).digest("hex"), merchantReference: `kt:payment:${payment.publicReference}:attempt:1`, status: "SUCCEEDED", amount: payment.amount, currency: "ZAR", providerEnvironment: "SANDBOX", providerCredentialVersion: "proof-v1", providerReference: `${marker}-PROVIDER`, completedAt: new Date(), providerConfirmedAt: new Date() } });
  const webhook = await prisma.paymentWebhookEvent.create({ data: { publicReference: `pwe_${marker}`.slice(0, 80), provider: "PAYSTACK", environment: "SANDBOX", eventFingerprint: createHash("sha256").update(`webhook:${marker}`).digest("hex"), merchantReference: attempt.merchantReference, providerPaymentId: `${marker}-PROVIDER`, providerStatus: "COMPLETE", normalizedStatus: "COMPLETE", processingStatus: "APPLIED", paymentId: payment.id, attemptId: attempt.id, ledgerJournalId: receipt.id, sourceAddressVerified: true, signatureVerified: true, merchantVerified: true, amountVerified: true, providerDataVerified: true, verifiedAt: new Date(), appliedAt: new Date() } });
  await prisma.payment.update({ where: { id: payment.id }, data: { status: "SUCCEEDED", version: 1, successfulAttemptId: attempt.id, successWebhookEventId: webhook.id, successLedgerJournalId: receipt.id, providerConfirmedAt: new Date(), succeededAt: new Date(), reconciliationStatus: "RESOLVED" } });
  await service.recognizeVerifiedPayment(payment.id);
  return payment;
}
