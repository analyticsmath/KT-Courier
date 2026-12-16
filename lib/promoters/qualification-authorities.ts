import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { PromoterError } from "./errors";

type QualificationDb = Pick<Prisma.TransactionClient, "order" | "marketplaceOrder" | "marketplaceSettlementSnapshot" | "storeEarning">;

// The canonical ledger link is required, not just a successful UI status.
// Conservatively exclude disputes and any refunds/reservations until reconciled.
const settledPayment = {
  status: "SUCCEEDED",
  currency: "ZAR",
  amount: { gt: 0 },
  successLedgerJournalId: { not: null },
  successLedgerJournal: { is: { reversalJournal: { is: null } } },
  reconciliationStatus: { in: ["CLEAR", "RESOLVED"] },
  totalRefundedAmount: 0,
  totalRefundReservedAmount: 0,
  disputes: { none: { status: { notIn: ["WON", "CANCELLED"] } } },
} satisfies Prisma.PaymentWhereInput;

export function createPromoterQualificationAuthorities(db: QualificationDb = prisma) {
  return Object.freeze({
    async courierOrder(orderId: string, customerUserId: string) {
      const order = await db.order.findFirst({
        where: {
          id: orderId, customerId: customerUserId, source: "CUSTOMER",
          status: { in: ["DELIVERED", "COMPLETED"] }, isQaAcceptance: false,
          payments: { some: { ...settledPayment, userId: customerUserId, subjectType: "COURIER_ORDER" } },
        },
        select: {
          id: true,
          payments: { where: { ...settledPayment, userId: customerUserId, subjectType: "COURIER_ORDER" }, select: { id: true, amount: true, successLedgerJournalId: true } },
          statusHistory: { where: { status: { in: ["DELIVERED", "COMPLETED"] } }, orderBy: { createdAt: "asc" }, take: 1, select: { createdAt: true } },
        },
      });
      if (!order || order.payments.length !== 1 || !order.statusHistory[0]) return null;
      const payment = order.payments[0]!;
      return { id: order.id, paymentId: payment.id, amount: payment.amount, ledgerJournalId: payment.successLedgerJournalId, completedAt: order.statusHistory[0].createdAt };
    },
    async marketplaceOrder(orderId: string, customerUserId: string) {
      // MarketplaceOrder has no COMPLETED state: each constituent store order
      // must be delivered and settled, including multi-store checkouts.
      const order = await db.marketplaceOrder.findFirst({
        where: {
          id: orderId, customerUserId, isQaAcceptance: false, status: "CONFIRMED",
          cashRequired: 0,
          payment: { is: { ...settledPayment, userId: customerUserId } },
          storeOrders: {
            some: {},
            every: { status: "SETTLED", derivedStatus: "DELIVERED", operationalScope: "LIVE" },
          },
        },
        select: { id: true, paymentId: true, payment: { select: { amount: true, successLedgerJournalId: true } }, storeOrders: { select: { id: true } } },
      });
      if (!order) return null;
      const settled = await db.marketplaceSettlementSnapshot.findMany({
        where: { marketplaceStoreOrderId: { in: order.storeOrders.map(row => row.id) }, sourcePaymentId: order.paymentId, status: "COMPLETED", settledAt: { not: null } },
        select: { marketplaceStoreOrderId: true, settledAt: true },
      });
      if (new Set(settled.map(row => row.marketplaceStoreOrderId)).size !== order.storeOrders.length) return null;
      const completedAt = new Date(Math.max(...settled.map(row => row.settledAt!.getTime())));
      return { id: order.id, paymentId: order.paymentId, amount: order.payment.amount, ledgerJournalId: order.payment.successLedgerJournalId, completedAt };
    },
    async businessOrder(orderId: string, businessAccountId: string): Promise<never> {
      void orderId;
      void businessAccountId;
      throw new PromoterError("PROMOTER_NOT_ELIGIBLE", "Business qualification requires a canonical business-account authority.");
    },
    async storeSettlement(storeOrderId: string, storeId: string) {
      const snapshot = await db.marketplaceSettlementSnapshot.findFirst({
        where: {
          marketplaceStoreOrderId: storeOrderId,
          status: "COMPLETED", settledAt: { not: null }, storeEarningReference: { not: null },
          marketplaceStoreOrder: { is: { storeId, status: "SETTLED", derivedStatus: "DELIVERED", operationalScope: "LIVE", marketplaceOrder: { isQaAcceptance: false, status: "CONFIRMED", cashRequired: 0 } } },
          sourcePayment: { is: settledPayment },
        },
        orderBy: { settledAt: "desc" },
        select: { id: true, marketplaceStoreOrderId: true, sourcePaymentId: true, storeEarningReference: true, settledAt: true },
      });
      if (!snapshot?.storeEarningReference) return null;
      const earning = await db.storeEarning.findFirst({
        where: { publicReference: snapshot.storeEarningReference, storeId, paymentId: snapshot.sourcePaymentId, isQaAcceptance: false, status: { in: ["ACCRUED", "RELEASED"] }, amount: { gt: 0 }, refundedAmount: 0, refundReservedAmount: 0, reversedAmount: 0 },
        select: { id: true, accrualLedgerJournalId: true, amount: true },
      });
      if (!earning) return null;
      return { id: snapshot.marketplaceStoreOrderId, settlementId: snapshot.id, paymentId: snapshot.sourcePaymentId, settledAt: snapshot.settledAt, earningId: earning.id, ledgerJournalId: earning.accrualLedgerJournalId, amount: earning.amount, completedAt: snapshot.settledAt };
    },
  });
}
