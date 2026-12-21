import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { verifiedCustomerCashInTx, verifiedMarketplaceCustomerCashInTx } from "@/lib/rewards/customer-cash-evidence";
import { MarketplaceCheckoutError } from "@/lib/marketplace-checkout/errors";

// An unavailable database must not look like a definitively ineligible
// earlier sale: the worker has to retry instead of selecting a later event.
function cashEvidenceUnavailable(error: unknown): boolean {
  return error instanceof MarketplaceCheckoutError ||
    (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") ||
    (error instanceof Error && [
      "Cash reward funding does not match the original order and payment.",
      "Marketplace cash reward payment plan is inconsistent.",
      "Split payment has no matching verified wallet consumption receipt.",
    ].includes(error.message));
}

const paymentBinding = { id: true, amount: true, successLedgerJournalId: true, publicReference: true,
  subjectType: true, orderId: true, marketplaceCheckoutId: true, provider: true, metadata: true, isQaAcceptance: true } as const;

// The canonical ledger link is required, not just a successful UI status.
// Conservatively exclude disputes and any refunds/reservations until reconciled.
const settledPayment = {
  status: "SUCCEEDED",
  isQaAcceptance: false,
  qaAcceptanceRunId: null,
  currency: "ZAR",
  amount: { gt: 0 },
  successLedgerJournalId: { not: null },
  successLedgerJournal: { is: { reversalJournal: { is: null } } },
  reconciliationStatus: { in: ["CLEAR", "RESOLVED"] },
  totalRefundedAmount: 0,
  totalRefundReservedAmount: 0,
  disputes: { none: { status: { notIn: ["WON", "CANCELLED"] } } },
} satisfies Prisma.PaymentWhereInput;

export function createPromoterQualificationAuthorities(db: Prisma.TransactionClient = prisma) {
  const businessProfile = (id: string) => db.customerProfile.findFirst({
    where: { id, businessName: { not: null }, user: { role: "CUSTOMER", status: "ACTIVE", emailVerifiedAt: { not: null } } },
    select: { id: true, userId: true, createdAt: true },
  });
  const authorities = {
    async courierOrder(orderId: string, customerUserId: string) {
      const order = await db.order.findFirst({
        where: {
          id: orderId, customerId: customerUserId, source: "CUSTOMER",
          status: { in: ["DELIVERED", "COMPLETED"] }, isQaAcceptance: false,
          payments: { some: { ...settledPayment, userId: customerUserId, subjectType: "COURIER_ORDER" } },
        },
        select: {
          id: true, priceEstimate: true, cashOnDelivery: true,
          payments: { where: { ...settledPayment, userId: customerUserId, subjectType: "COURIER_ORDER" }, select: paymentBinding },
          statusHistory: { where: { status: { in: ["DELIVERED", "COMPLETED"] } }, orderBy: { createdAt: "asc" }, take: 1, select: { createdAt: true } },
        },
      });
      if (!order || order.payments.length !== 1 || !order.statusHistory[0]) return null;
      const payment = order.payments[0]!;
      let completedAt = order.statusHistory[0].createdAt;
      // Delivery completion alone does not settle an outstanding cash balance.
      // Confirm the original custody and bank receipts before observing the
      // financial event, including when a COD shortage was recovered later.
      if (order.cashOnDelivery) {
        const cash = order.cashOnDelivery;
        if (!order.priceEstimate || cash.status !== "RECONCILED" || !cash.reconciledAt) return null;
        try {
          const funding = await verifiedCustomerCashInTx(db, { cash, payment, orderId: order.id,
            authoritativeTotal: order.priceEstimate, digitalRequired: cash.digitalRequired, cashRequired: cash.cashObligation });
          if (!funding.complete) return null;
        } catch (error) { if (cashEvidenceUnavailable(error)) return null; throw error; }
        if (cash.reconciledAt > completedAt) completedAt = cash.reconciledAt;
      }
      return { id: order.id, paymentId: payment.id, amount: payment.amount, ledgerJournalId: payment.successLedgerJournalId, completedAt };
    },
    async marketplaceOrder(orderId: string, customerUserId: string) {
      // MarketplaceOrder has no COMPLETED state: each constituent store order
      // must be delivered and settled, including multi-store checkouts.
      const order = await db.marketplaceOrder.findFirst({
        where: {
          id: orderId, customerUserId, isQaAcceptance: false, status: "CONFIRMED",
          payment: { is: { ...settledPayment, userId: customerUserId, subjectType: "MARKETPLACE_CHECKOUT" } },
          storeOrders: {
            some: {},
            every: { status: "SETTLED", derivedStatus: "DELIVERED", operationalScope: "LIVE" },
          },
        },
        select: { id: true, paymentId: true, grandTotal: true, digitalRequired: true, cashRequired: true, payment: { select: paymentBinding }, storeOrders: { select: { id: true } } },
      });
      if (!order) return null;
      if (order.cashRequired.gt(0)) {
        // COD marketplace checkout is restricted to one frozen store group.
        if (order.storeOrders.length !== 1) return null;
        try {
          const funding = await verifiedMarketplaceCustomerCashInTx(db, { payment: order.payment,
            groupId: order.storeOrders[0]!.id, grandTotal: order.grandTotal,
            digitalRequired: order.digitalRequired, cashRequired: order.cashRequired });
          if (!funding?.complete) return null;
        } catch (error) { if (cashEvidenceUnavailable(error)) return null; throw error; }
      }
      const settled = await db.marketplaceSettlementSnapshot.findMany({
        where: { marketplaceStoreOrderId: { in: order.storeOrders.map(row => row.id) }, sourcePaymentId: order.paymentId, status: "COMPLETED", settledAt: { not: null } },
        select: { marketplaceStoreOrderId: true, settledAt: true },
      });
      if (new Set(settled.map(row => row.marketplaceStoreOrderId)).size !== order.storeOrders.length) return null;
      const completedAt = new Date(Math.max(...settled.map(row => row.settledAt!.getTime())));
      return { id: order.id, paymentId: order.paymentId, amount: order.payment.amount, ledgerJournalId: order.payment.successLedgerJournalId, completedAt };
    },
    async driverDelivery(orderId: string, driverId: string) {
      const earning = await db.driverEarning.findFirst({
        where: { orderId, driverId, isQaAcceptance: false, status: { in: ["ACCRUED", "RELEASED"] }, amount: { gt: 0 },
          refundedAmount: 0, refundReservedAmount: 0, reversedAmount: 0, reversalLedgerJournalId: null,
          order: { isQaAcceptance: false, status: { in: ["DELIVERED", "COMPLETED"] } },
          payment: { is: settledPayment },
        },
        orderBy: [{ serviceCompletedAt: "asc" }, { id: "asc" }],
        select: { orderId: true, paymentId: true, amount: true, accrualLedgerJournalId: true, serviceCompletedAt: true },
      });
      return earning ? { id: earning.orderId, paymentId: earning.paymentId, amount: earning.amount, ledgerJournalId: earning.accrualLedgerJournalId, completedAt: earning.serviceCompletedAt } : null;
    },
    async businessOrder(orderId: string, businessAccountId: string, kind: "COURIER" | "MARKETPLACE") {
      const profile = await businessProfile(businessAccountId);
      if (!profile) return null;
      const source = kind === "COURIER" ? await authorities.courierOrder(orderId, profile.userId) : await authorities.marketplaceOrder(orderId, profile.userId);
      return source?.completedAt && source.completedAt >= profile.createdAt ? source : null;
    },
    async storeSettlement(storeOrderId: string, storeId: string) {
      const snapshot = await db.marketplaceSettlementSnapshot.findFirst({
        where: {
          marketplaceStoreOrderId: storeOrderId,
          status: "COMPLETED", settledAt: { not: null }, storeEarningReference: { not: null },
          marketplaceStoreOrder: { is: { storeId, status: "SETTLED", derivedStatus: "DELIVERED", operationalScope: "LIVE", marketplaceOrder: { isQaAcceptance: false, status: "CONFIRMED" } } },
          sourcePayment: { is: { ...settledPayment, subjectType: "MARKETPLACE_CHECKOUT" } },
        },
        orderBy: { settledAt: "desc" },
        select: { id: true, marketplaceStoreOrderId: true, sourcePaymentId: true, storeEarningReference: true, settledAt: true,
          marketplaceStoreOrder: { select: { marketplaceOrder: { select: { paymentId: true, payment: { select: paymentBinding }, grandTotal: true, digitalRequired: true, cashRequired: true, storeOrders: { select: { id: true } } } } } } },
      });
      if (!snapshot?.storeEarningReference) return null;
      const parent = snapshot.marketplaceStoreOrder?.marketplaceOrder;
      if (parent && parent.paymentId !== snapshot.sourcePaymentId) return null;
      if (parent?.cashRequired.gt(0)) {
        // Vendor qualification may arise from a guest checkout, but must
        // still bind its exact frozen single group and verified cash receipts.
        if (parent.storeOrders.length !== 1 || parent.storeOrders[0]!.id !== storeOrderId) return null;
        try {
          const funding = await verifiedMarketplaceCustomerCashInTx(db, { payment: parent.payment,
            groupId: storeOrderId, grandTotal: parent.grandTotal,
            digitalRequired: parent.digitalRequired, cashRequired: parent.cashRequired });
          if (!funding?.complete) return null;
        } catch (error) { if (cashEvidenceUnavailable(error)) return null; throw error; }
      }
      const earning = await db.storeEarning.findFirst({
        where: { publicReference: snapshot.storeEarningReference, storeId, paymentId: snapshot.sourcePaymentId, isQaAcceptance: false, status: { in: ["ACCRUED", "RELEASED"] }, amount: { gt: 0 }, refundedAmount: 0, refundReservedAmount: 0, reversedAmount: 0 },
        select: { id: true, accrualLedgerJournalId: true, amount: true },
      });
      if (!earning) return null;
      return { id: snapshot.marketplaceStoreOrderId, settlementId: snapshot.id, paymentId: snapshot.sourcePaymentId, settledAt: snapshot.settledAt, earningId: earning.id, ledgerJournalId: earning.accrualLedgerJournalId, amount: earning.amount, completedAt: snapshot.settledAt };
    },
  };
  const api = {
    ...authorities,
    // Independently establish "first" from canonical completed activity, not
    // whichever order ID arrived at the qualification handler first. A tie
    // has one stable winner, even if multiple events arrive concurrently.
    async isFirstQualifiedEvent(input: {
      eventType: string; subjectId: string; id: string; completedAt: Date;
    }): Promise<boolean> {
      const earlier = (other: { id: string; completedAt: Date | null } | null) =>
        other?.completedAt != null && (
          other.completedAt < input.completedAt ||
          (other.completedAt.getTime() === input.completedAt.getTime() && other.id < input.id)
        );
      if (input.eventType === "BUSINESS_FIRST_COMPLETED_SETTLED_ORDER") {
        const profile = await businessProfile(input.subjectId);
        if (!profile || input.completedAt < profile.createdAt) return false;
        // The first eligible completion is shared across parcel and marketplace operations.
        const customer = { ...input, subjectId: profile.userId };
        return await api.isFirstQualifiedEvent({ ...customer, eventType: "CUSTOMER_FIRST_COMPLETED_SETTLED_COURIER_ORDER" }) &&
          await api.isFirstQualifiedEvent({ ...customer, eventType: "CUSTOMER_FIRST_COMPLETED_SETTLED_MARKETPLACE_ORDER" });
      }
      if (input.eventType === "CUSTOMER_FIRST_COMPLETED_SETTLED_COURIER_ORDER") {
        const candidates = await db.order.findMany({
          where: {
            id: { not: input.id }, customerId: input.subjectId, source: "CUSTOMER",
            isQaAcceptance: false, status: { in: ["DELIVERED", "COMPLETED"] },
            payments: { some: { ...settledPayment, userId: input.subjectId, subjectType: "COURIER_ORDER" } },
            statusHistory: { some: { status: { in: ["DELIVERED", "COMPLETED"] }, createdAt: { lte: input.completedAt } } },
          }, select: { id: true },
        });
        for (const row of candidates) if (earlier(await authorities.courierOrder(row.id, input.subjectId))) return false;
        return true;
      }
      if (input.eventType === "CUSTOMER_FIRST_COMPLETED_SETTLED_MARKETPLACE_ORDER") {
        const candidates = await db.marketplaceOrder.findMany({
          where: {
            id: { not: input.id }, customerUserId: input.subjectId, isQaAcceptance: false, status: "CONFIRMED",
            payment: { is: { ...settledPayment, userId: input.subjectId, subjectType: "MARKETPLACE_CHECKOUT" } },
            storeOrders: { some: {}, every: { status: "SETTLED", derivedStatus: "DELIVERED", operationalScope: "LIVE",
              settlementSnapshots: { some: { status: "COMPLETED", settledAt: { lte: input.completedAt } } },
            } },
          }, select: { id: true },
        });
        for (const row of candidates) if (earlier(await authorities.marketplaceOrder(row.id, input.subjectId))) return false;
        return true;
      }
      if (input.eventType === "STORE_FIRST_SETTLED_MARKETPLACE_ORDER") {
        const candidates = await db.marketplaceSettlementSnapshot.findMany({
          where: {
            marketplaceStoreOrderId: { not: input.id }, status: "COMPLETED", settledAt: { lte: input.completedAt },
            marketplaceStoreOrder: { is: { storeId: input.subjectId, status: "SETTLED", derivedStatus: "DELIVERED", operationalScope: "LIVE", marketplaceOrder: { isQaAcceptance: false, status: "CONFIRMED" } } },
            sourcePayment: { is: { ...settledPayment, subjectType: "MARKETPLACE_CHECKOUT" } },
          }, distinct: ["marketplaceStoreOrderId"], select: { marketplaceStoreOrderId: true },
        });
        for (const row of candidates) if (earlier(await authorities.storeSettlement(row.marketplaceStoreOrderId, input.subjectId))) return false;
        return true;
      }
      if (input.eventType === "DRIVER_FIRST_COMPLETED_SETTLED_DELIVERY") {
        const candidates = await db.driverEarning.findMany({
          where: { orderId: { not: input.id }, driverId: input.subjectId, isQaAcceptance: false, serviceCompletedAt: { lte: input.completedAt }, status: { in: ["ACCRUED", "RELEASED"] }, refundedAmount: 0, refundReservedAmount: 0, reversedAmount: 0, payment: { is: settledPayment } },
          distinct: ["orderId"], select: { orderId: true },
        });
        for (const row of candidates) if (earlier(await authorities.driverDelivery(row.orderId, input.subjectId))) return false;
        return true;
      }
      return false;
    },
  };
  return Object.freeze(api);
}
