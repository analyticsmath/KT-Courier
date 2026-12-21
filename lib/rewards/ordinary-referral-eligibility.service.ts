import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { ORDINARY_REFERRAL_PROGRAM, ORDINARY_REFERRAL_SOURCE } from "./ordinary-referral.service";
import { verifiedCustomerCashInTx, verifiedMarketplaceCustomerCashInTx } from "./customer-cash-evidence";
import { hasRecoveredMarketplaceReceipt, hasRecoveredParcelReceipt } from "@/lib/payments/verified-parcel-receipt";
import { verifiedFullWalletReceipt } from "@/lib/payments/verified-full-wallet-receipt";
import { verifiedSplitWalletReceipt } from "@/lib/payments/verified-split-wallet-receipt";
import { sameReferralPhone } from "./ordinary-referral-phone";
import {
  verifyOrdinaryReferralPaymentEvidence, type OrdinaryReferralFinancialStatus,
} from "./ordinary-referral-financial-evidence";

export const ORDINARY_REFERRAL_PAYMENT_INCLUDE = {
      successfulAttempt: true, successWebhookEvent: true,
      successLedgerJournal: { include: {
        entries: { include: { account: { select: { code: true, purpose: true, category: true } } } },
        reversalJournal: { select: { id: true } },
      } },
      disputes: { select: { id: true } },
      order: { select: { id: true, orderNumber: true, customerId: true, storeId: true, status: true,
        priceEstimate: true, qaAcceptanceRunId: true, store: { select: { ownerUserId: true, isQaAcceptance: true } },
        cashOnDelivery: true,
      } },
      marketplaceOrder: { select: {
        id: true, customerUserId: true, status: true, cashRequired: true,
        qaAcceptanceRunId: true, grandTotal: true, digitalRequired: true,
        storeOrders: { select: { id: true, status: true, derivedStatus: true, financialResolutionStatus: true, operationalScope: true, isQaAcceptance: true } },
      } },
      marketplaceCheckout: { select: { id: true, publicReference: true, isQaAcceptance: true, qaAcceptanceRunId: true } },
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
  const requiresWalletReceipt = payment.provider === "MANUAL";
  let verified: { cashFunding: boolean; recoveredProvider: boolean; walletFunding?: boolean } | undefined;
  if (payment.order?.qaAcceptanceRunId || payment.marketplaceOrder?.qaAcceptanceRunId ||
      payment.marketplaceCheckout?.isQaAcceptance || payment.marketplaceCheckout?.qaAcceptanceRunId ||
      payment.order?.store?.isQaAcceptance ||
      payment.marketplaceOrder?.storeOrders.some(group => group.isQaAcceptance || group.operationalScope !== "LIVE")) {
    return respond("INELIGIBLE_PAYMENT_OWNER", payment.id, "INELIGIBLE_PAYMENT_OWNER");
  }
  const metadata = payment.metadata && typeof payment.metadata === "object" && !Array.isArray(payment.metadata) ? payment.metadata : {};
  const requiresSplitReceipt = metadata.walletSplit === true;
  const order = payment.order;
  const marketplace = payment.marketplaceOrder;
  const subject = order
    ? { id: order.id, reference: order.orderNumber, ownerType: order.storeId ? "STORE" as const : "CUSTOMER" as const,
        ownerId: order.storeId ?? event.targetUserId }
    : marketplace && payment.marketplaceCheckout
      ? { id: payment.marketplaceCheckout.id, reference: payment.marketplaceCheckout.publicReference,
          ownerType: "CUSTOMER" as const, ownerId: event.targetUserId } : null;
  const expected = order ? order.cashOnDelivery?.digitalRequired ?? order.priceEstimate : marketplace?.digitalRequired;
  try {
    let walletAmount = new Prisma.Decimal(0);
    if (requiresSplitReceipt) {
      if (!subject || metadata.walletOwnerType !== subject.ownerType || metadata.walletOwnerId !== subject.ownerId) {
        return respond("UNVERIFIED_PROVIDER_FUNDING", payment.id, "UNVERIFIED_PROVIDER_FUNDING");
      }
      const receipt = await verifiedSplitWalletReceipt(db, payment);
      if (!receipt) return respond("UNVERIFIED_PROVIDER_FUNDING", payment.id, "UNVERIFIED_PROVIDER_FUNDING");
      walletAmount = receipt.amount;
    }
    if ((order || marketplace) && !expected?.eq(payment.amount.add(walletAmount))) {
      return respond("UNVERIFIED_PROVIDER_FUNDING", payment.id, "UNVERIFIED_PROVIDER_FUNDING");
    }
    if (requiresCash || requiresRecoveredReceipt || requiresWalletReceipt) {
      verified = { cashFunding: false, recoveredProvider: false };
      if (requiresWalletReceipt) {
        if (!subject || !await verifiedFullWalletReceipt(db, payment, subject)) {
          return respond("UNVERIFIED_PROVIDER_FUNDING", payment.id, "UNVERIFIED_PROVIDER_FUNDING");
        }
        verified.walletFunding = true;
      }
      if (requiresRecoveredReceipt) {
        verified.recoveredProvider = payment.subjectType === "COURIER_ORDER"
          ? await hasRecoveredParcelReceipt(db, payment.id) : await hasRecoveredMarketplaceReceipt(db, payment.id);
        if (!verified.recoveredProvider) return respond("UNVERIFIED_PROVIDER_FUNDING", payment.id, "UNVERIFIED_PROVIDER_FUNDING");
      }
      if (requiresCash) {
        let evidence = null;
        if (order?.cashOnDelivery && order.priceEstimate) {
          evidence = await verifiedCustomerCashInTx(db, { cash: order.cashOnDelivery, payment, orderId: order.id,
            authoritativeTotal: order.priceEstimate, digitalRequired: order.priceEstimate.minus(order.cashOnDelivery.cashObligation),
            cashRequired: order.cashOnDelivery.cashObligation });
        } else if (marketplace && marketplace.storeOrders.length === 1) {
          evidence = await verifiedMarketplaceCustomerCashInTx(db, { payment, groupId: marketplace.storeOrders[0].id,
            grandTotal: marketplace.grandTotal, digitalRequired: marketplace.digitalRequired, cashRequired: marketplace.cashRequired });
        }
        if (!evidence?.complete) return respond("INCOMPLETE_FULFILMENT", payment.id, "INCOMPLETE_FULFILMENT");
        verified.cashFunding = evidence.amount.gt(0);
      }
    }
  } catch {
    return respond("UNVERIFIED_PROVIDER_FUNDING", payment.id, "UNVERIFIED_PROVIDER_FUNDING");
  }
  const status = verified ? verifyOrdinaryReferralPaymentEvidence(payment, event.targetUserId, verified) : verifyOrdinaryReferralPaymentEvidence(payment, event.targetUserId);
  if (status !== "VERIFIED_FIRST_PAID_ORDER") return respond(status, payment.id, status);
  return respond("VERIFIED_FIRST_PAID_ORDER", payment.id, status);
}
