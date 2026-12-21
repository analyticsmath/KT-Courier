import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { ORDINARY_REFERRAL_PROGRAM, ORDINARY_REFERRAL_SOURCE } from "./ordinary-referral.service";
import { readCustomerRewardEvidenceInTx } from "./customer-reward-evidence.service";
import { sameReferralPhone } from "./ordinary-referral-phone";
import {
  verifyOrdinaryReferralPaymentEvidence, type OrdinaryReferralFinancialStatus,
} from "./ordinary-referral-financial-evidence";

export const ORDINARY_REFERRAL_PAYMENT_INCLUDE = {
      successfulAttempt: true, successWebhookEvent: true,
      successLedgerJournal: { include: {
        entries: { include: { account: { select: { code: true, purpose: true, category: true } } } },
      } },
      disputes: { select: { id: true } },
      order: { select: { id: true, customerId: true, status: true, cashOnDelivery: {
        select: { cashObligation: true, status: true },
      } } },
      marketplaceOrder: { select: {
        id: true, customerUserId: true, status: true, cashRequired: true,
        storeOrders: { select: { status: true, derivedStatus: true, financialResolutionStatus: true } },
      } },
    } satisfies Prisma.PaymentInclude;

type Eligibility = Readonly<{
  eligible: boolean;
  reason: string;
  referralEventId: string;
  qualifyingPaymentId: string | null;
  evidenceStatus: OrdinaryReferralFinancialStatus | null;
}>;

/** Read-only operator preflight, never a payout command. This observes the
 * first paid order across both commerce channels; it cannot create money,
 * guarantee a future entitlement or bypass an independent finance signoff.
 */
export async function inspectOrdinaryReferralEligibility(
  referralEventId: string, db: Prisma.TransactionClient = prisma,
): Promise<Eligibility> {
  const respond = (reason: string, paymentId: string | null = null, evidenceStatus: OrdinaryReferralFinancialStatus | null = null): Eligibility =>
    Object.freeze({
      eligible: reason === "VERIFIED_FIRST_PAID_ORDER",
      reason, referralEventId, qualifyingPaymentId: paymentId, evidenceStatus,
    });
  if (!referralEventId.trim() || referralEventId.length > 200) return respond("INVALID_REFERRAL");

  const event = await db.referralEvent.findUnique({
    where: { id: referralEventId },
    include: { referralCode: true, targetUser: {
      select: { id: true, role: true, status: true, email: true, phone: true, createdAt: true, isQaAcceptance: true },
    } },
  });
  if (!event || event.source !== ORDINARY_REFERRAL_SOURCE || event.status !== "PENDING" ||
      !event.targetUserId || !event.targetUser || event.targetUser.isQaAcceptance || event.targetUser.status !== "ACTIVE" ||
      event.targetUser.role !== event.targetType ||
      !event.referralCode.isActive ||
      !["CUSTOMER", "STORE"].includes(event.referralCode.ownerType) ||
      !event.referralCode.metadata || typeof event.referralCode.metadata !== "object" ||
      Array.isArray(event.referralCode.metadata) ||
      (event.referralCode.metadata as Record<string, unknown>).program !== ORDINARY_REFERRAL_PROGRAM) {
    return respond("INELIGIBLE_REFERRAL");
  }
  const referrer = event.referralCode.ownerType === "CUSTOMER"
    ? await db.user.findFirst({ where: {
        id: event.referralCode.ownerId, status: "ACTIVE", role: "CUSTOMER", isQaAcceptance: false,
      }, select: { id: true, email: true, phone: true } })
    : await db.store.findFirst({ where: {
        id: event.referralCode.ownerId, status: "ACTIVE", isQaAcceptance: false,
        ownerUser: { status: "ACTIVE", role: { in: ["CUSTOMER", "STORE"] }, isQaAcceptance: false },
      }, select: { ownerUser: { select: { id: true, email: true, phone: true } } } })
      .then(row => row?.ownerUser ?? null);
  if (!referrer || referrer.id === event.targetUserId ||
      referrer.email.toLowerCase() === event.targetUser.email.toLowerCase() ||
      sameReferralPhone(referrer.phone, event.targetUser.phone)) {
    return respond("INELIGIBLE_REFERRER");
  }

  // Exclude isolated test payments and definitively cancelled orders, which
  // cannot be a completed purchase. An unresolved real payment continues to
  // require investigation rather than allowing a payout against a later one.
  const payment = await db.payment.findFirst({
    where: {
      userId: event.targetUserId, status: "SUCCEEDED",
      isQaAcceptance: false, qaAcceptanceRunId: null,
      subjectType: { in: ["COURIER_ORDER", "MARKETPLACE_CHECKOUT"] },
      NOT: [
        { order: { is: { OR: [{ status: "CANCELLED" }, { isQaAcceptance: true }] } } },
        { marketplaceOrder: { is: { OR: [{ status: "CANCELLED" }, { isQaAcceptance: true }] } } },
      ],
    },
    // Null-success timestamps fail closed as the first candidate rather
    // than allowing a later successful payment to mask historical drift.
    orderBy: [{ succeededAt: { sort: "asc", nulls: "first" } }, { id: "asc" }],
    include: ORDINARY_REFERRAL_PAYMENT_INCLUDE,
  });
  if (!payment) return respond("NO_SUCCESSFUL_PAYMENT");
  if (payment.succeededAt && payment.succeededAt < event.createdAt) {
    return respond("PAYMENT_PREDATES_ATTRIBUTION", payment.id);
  }
  const requiresCash = Boolean(payment.order?.cashOnDelivery?.cashObligation.gt(0) || payment.marketplaceOrder?.cashRequired.gt(0));
  const requiresRecoveredReceipt = payment.provider === "PAYSTACK" && !payment.successWebhookEvent;
  let verified: { cashFunding: boolean; recoveredProvider: boolean } | undefined;
  if (requiresCash || requiresRecoveredReceipt) {
    try {
      const evidence = await readCustomerRewardEvidenceInTx(db, event.targetUserId, payment.id);
      // The canonical source checks the same receipt and its immutable cash
      // custody evidence. Payment verification alone never confirms delivery.
      if (!evidence.completed) return respond("INCOMPLETE_FULFILMENT", payment.id, "INCOMPLETE_FULFILMENT");
      verified = { cashFunding: evidence.verifiedCashAmount.gt(0), recoveredProvider: requiresRecoveredReceipt };
    } catch {
      return respond("UNVERIFIED_PROVIDER_FUNDING", payment.id, "UNVERIFIED_PROVIDER_FUNDING");
    }
  }
  const status = verified ? verifyOrdinaryReferralPaymentEvidence(payment, event.targetUserId, verified) : verifyOrdinaryReferralPaymentEvidence(payment, event.targetUserId);
  if (status !== "VERIFIED_FIRST_PAID_ORDER") return respond(status, payment.id, status);
  return respond("VERIFIED_FIRST_PAID_ORDER", payment.id, status);
}
