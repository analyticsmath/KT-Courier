import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { verifiedCodCollectionReceipt } from "@/lib/payments/verified-cod-collection-receipt";
import { courierExternalReceiptSelect, isBoundCourierExternalReceipt } from "@/lib/payments/canonical-external-receipt";
import { verifiedFullWalletReceipt } from "@/lib/payments/verified-full-wallet-receipt";
import { verifiedSplitWalletReceipt } from "@/lib/payments/verified-split-wallet-receipt";

const zero = () => new Prisma.Decimal(0);
type Kind = "COURIER_ORDER" | "MARKETPLACE_CHECKOUT";
export type CustomerTender = { provider: Prisma.Decimal; wallet: Prisma.Decimal; cash: Prisma.Decimal; refunded: Prisma.Decimal; evidenceIssues: number };
export function emptyCustomerTender(): CustomerTender {
  return { provider: zero(), wallet: zero(), cash: zero(), refunded: zero(), evidenceIssues: 0 };
}
export function tenderPaid(tender: CustomerTender) {
  return tender.provider.add(tender.wallet).add(tender.cash);
}
export function tenderNet(tender: CustomerTender) {
  return tenderPaid(tender).sub(tender.refunded);
}
type FundingClient = Pick<Prisma.TransactionClient, "payment" | "paymentRefund" | "cashOnDelivery" | "ledgerJournal">;

/** The directory counts commercial purchases, never delivery legs. The
 * original customer liability and actual non-reversed funding are different
 * from the quoted value. Driver custody is not bank settlement. */
export async function readCustomerTender(userIds: string[], db: FundingClient = prisma) {
  const results = new Map<string, Record<Kind, CustomerTender>>();
  const forUser = (id: string, kind: Kind) => {
    let row = results.get(id);
    if (!row) { row = { COURIER_ORDER: emptyCustomerTender(), MARKETPLACE_CHECKOUT: emptyCustomerTender() }; results.set(id, row); }
    return row[kind];
  };
  const direct: Prisma.PaymentWhereInput = { subjectType: "COURIER_ORDER", order: { marketplaceStoreOrderBridge: { is: null }, customerId: { in: userIds }, storeId: null, isQaAcceptance: false } };
  const market: Prisma.PaymentWhereInput = { subjectType: "MARKETPLACE_CHECKOUT", marketplaceCheckout: { customerUserId: { in: userIds }, isQaAcceptance: false } };
  const base: Prisma.PaymentWhereInput = { userId: { in: userIds }, currency: "ZAR", isQaAcceptance: false, OR: [direct, market] };
  const refundFor = (scope: Prisma.PaymentWhereInput) => db.paymentRefund.groupBy({ by: ["customerUserId"], where: {
    customerUserId: { in: userIds }, beneficiaryStoreId: null, currency: "ZAR", status: "SUCCEEDED",
    completionLedgerJournalId: { not: null }, completionLedgerJournal: { reversalOfJournalId: null, reversalJournal: null },
    payment: { isQaAcceptance: false, ...scope },
  }, _sum: { amount: true } });
  const [refundsParcel, refundsMarket] = await Promise.all([refundFor(direct), refundFor(market)]);
  for (const [kind, refunds] of [["COURIER_ORDER", refundsParcel], ["MARKETPLACE_CHECKOUT", refundsMarket]] as const) {
    for (const refund of refunds ?? []) if (refund.customerUserId && refund._sum.amount) forUser(refund.customerUserId, kind).refunded = refund._sum.amount;
  }
  // Walk every verified split and cash receipt using stable keyset pagination.
  // No arbitrary history cut-off or unbounded query/concurrency.
  let after: string | undefined;
  while (true) {
    const payments = await db.payment.findMany({ where: { ...base, status: "SUCCEEDED", ...(after ? { id: { gt: after } } : {}) },
      orderBy: { id: "asc" }, take: 100,
      select: { id: true, userId: true, publicReference: true, subjectType: true, orderId: true, marketplaceCheckoutId: true,
        provider: true, metadata: true, isQaAcceptance: true, amount: true, status: true, currency: true, creationIdempotencyKey: true,
        successLedgerJournalId: true, successLedgerJournal: { select: courierExternalReceiptSelect },
        order: { select: { id: true, orderNumber: true, customerId: true } },
        marketplaceCheckout: { select: { id: true, publicReference: true, customerUserId: true } },
      },
    });
    for (let i = 0; i < payments.length; i += 8) await Promise.all(payments.slice(i, i + 8).map(async p => {
      if (!p.userId || (p.subjectType !== "COURIER_ORDER" && p.subjectType !== "MARKETPLACE_CHECKOUT")) return;
      const t = forUser(p.userId, p.subjectType);
      const subject = p.subjectType === "COURIER_ORDER"
        ? { id: p.order?.id, reference: p.order?.orderNumber, ownerId: p.order?.customerId }
        : { id: p.marketplaceCheckout?.id, reference: p.marketplaceCheckout?.publicReference, ownerId: p.marketplaceCheckout?.customerUserId };
      if (!subject.id || !subject.reference || subject.ownerId !== p.userId) { t.evidenceIssues++; return; }
      if (p.provider === "MANUAL") {
        if (await verifiedFullWalletReceipt(db, p, { id: subject.id, reference: subject.reference, ownerId: p.userId, ownerType: "CUSTOMER" })) t.wallet = t.wallet.add(p.amount);
        else t.evidenceIssues++;
        return;
      }
      if (!isBoundCourierExternalReceipt(p)) { t.evidenceIssues++; return; }
      t.provider = t.provider.add(p.amount);
      const meta = p.metadata as Record<string, unknown> | null;
      if (meta?.walletSplit !== true) return;
      try {
        if (meta.walletOwnerType !== "CUSTOMER" || meta.walletOwnerId !== p.userId) throw new Error("Split owner mismatch");
        const receipt = await verifiedSplitWalletReceipt(db, p);
        if (!receipt) throw new Error("Missing split receipt");
        t.wallet = t.wallet.add(receipt.amount);
      } catch { t.evidenceIssues++; }
    }));
    if (payments.length < 100) break;
    after = payments[payments.length - 1].id;
  }
  const cashSelect = { id: true, publicReference: true, status: true, cashObligation: true, cashCollected: true, collectorDriverId: true, collectionOperationId: true, collectionJournalId: true, collectedAt: true,
        order: { select: { customerId: true, marketplaceStoreOrderBridge: { select: { storeOrder: { select: { marketplaceOrder: { select: { customerUserId: true } } } } } } } },
      } as const satisfies Prisma.CashOnDeliverySelect;
  after = undefined;
  while (true) {
    const cash: Prisma.CashOnDeliveryGetPayload<{ select: typeof cashSelect }>[] = await db.cashOnDelivery.findMany({
      where: { isQaAcceptance: false, cashCollected: { gt: 0 }, currency: "ZAR", ...(after ? { id: { gt: after } } : {}),
        order: { isQaAcceptance: false, OR: [
          { customerId: { in: userIds }, storeId: null, marketplaceStoreOrderBridge: { is: null } },
          { marketplaceStoreOrderBridge: { storeOrder: { marketplaceOrder: { customerUserId: { in: userIds }, isQaAcceptance: false } } } },
        ] },
      }, orderBy: { id: "asc" }, take: 100,
      select: cashSelect,
    });
    for (let i = 0; i < cash.length; i += 8) await Promise.all(cash.slice(i, i + 8).map(async c => {
      const bridge = c.order.marketplaceStoreOrderBridge;
      const id = bridge ? bridge.storeOrder.marketplaceOrder.customerUserId : c.order.customerId;
      if (!id || !userIds.includes(id)) return;
      const t = forUser(id, bridge ? "MARKETPLACE_CHECKOUT" : "COURIER_ORDER");
      const receipt = await verifiedCodCollectionReceipt(db, c, false);
      if (receipt) t.cash = t.cash.add(receipt.amount);
      else t.evidenceIssues++;
    }));
    if (cash.length < 100) break;
    after = cash[cash.length - 1].id;
  }
  return results;
}
