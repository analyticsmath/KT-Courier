import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";

export const CUSTOMER_HISTORY_PAGE_SIZE = 25;
export const CUSTOMER_HISTORY_MAX_PAGE = 10000;
export type CustomerHistoryKind = "parcel" | "marketplace";
export interface AdminCustomerHistory {
  total: number;
  paymentCount: number;
  rows: {
    id: string;
    reference: string;
    status: string;
    createdAt: Date;
    amount: string | null;
    currency: string;
  }[];
}

export function parseCustomerHistoryPage(raw: unknown, max = CUSTOMER_HISTORY_MAX_PAGE): number {
  if (typeof raw !== "string" || !/^[1-9]\d*$/.test(raw)) return 1;
  const page = Number(raw);
  return Number.isSafeInteger(page) && page <= max ? page : 1;
}

/** One customer's order history only; never return addresses, payment credentials,
 * proof, or private shipment data in a directory listing. */
export async function listAdminCustomerHistory(input: {
  customerUserId: string;
  kind: CustomerHistoryKind;
  page: number;
}): Promise<AdminCustomerHistory | null> {
  if (!input.customerUserId || !Number.isSafeInteger(input.page) || input.page < 1 || input.page > CUSTOMER_HISTORY_MAX_PAGE) {
    throw new Error("Invalid customer history request.");
  }
  const skip = (input.page - 1) * CUSTOMER_HISTORY_PAGE_SIZE;
  const take = CUSTOMER_HISTORY_PAGE_SIZE;
  return prisma.$transaction(async (tx) => {
    const customer = await tx.user.findFirst({
      where: { id: input.customerUserId, role: "CUSTOMER" },
      select: { id: true },
    });
    if (!customer) return null;
    const paymentCount = await tx.payment.count({
      where: { userId: customer.id, status: "SUCCEEDED", currency: "ZAR",
        OR: [{ subjectType: "COURIER_ORDER", order: { marketplaceStoreOrderBridge: { is: null } } }, { subjectType: "MARKETPLACE_CHECKOUT" }] },
    });
    if (input.kind === "parcel") {
      const where = { customerId: customer.id, marketplaceStoreOrderBridge: { is: null } };
      const [total, rows] = await Promise.all([
        tx.order.count({ where }),
        tx.order.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip, take,
          select: { id: true, orderNumber: true, status: true, createdAt: true, priceEstimate: true, currency: true } }),
      ]);
      return { total, paymentCount, rows: rows.map(row => ({
        id: row.id, reference: row.orderNumber, status: row.status, createdAt: row.createdAt,
        amount: row.priceEstimate?.toFixed(2) ?? null, currency: row.currency,
      })) };
    }
    const where = { customerUserId: customer.id };
    const [total, rows] = await Promise.all([
      tx.marketplaceOrder.count({ where }),
      tx.marketplaceOrder.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip, take,
        select: { id: true, publicReference: true, status: true, createdAt: true, grandTotal: true, currency: true } }),
    ]);
    return { total, paymentCount, rows: rows.map(row => ({
      id: row.id, reference: row.publicReference, status: row.status, createdAt: row.createdAt,
      amount: row.grandTotal.toFixed(2), currency: row.currency,
    })) };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}
