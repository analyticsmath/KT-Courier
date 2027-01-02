import { prisma } from "@/lib/db/prisma";
import { getCourierPaymentReadiness } from "./courier-payment-readiness.service";

export type ParcelCashHandover =
  | { state: "DUE"; amount: string; depositPaid: string | null }
  | { state: "COLLECTED"; amount: string }
  | { state: "REVIEW" | "DEPOSIT_PENDING" };

// Called after the order or assignment ownership check. Do not expose
// payment references, receipt details, or the driver's custody balance.
export async function readParcelCashHandover(
  orderId: string,
  orderStatus: string,
  driverProfileId?: string,
): Promise<ParcelCashHandover | null> {
  if (orderStatus === "CANCELLED" || orderStatus === "FAILED") return null;
  const cod = await prisma.cashOnDelivery.findUnique({
    where: { orderId, ...(driverProfileId && { order: { currentDriverProfileId: driverProfileId } }) },
    select: { policyMode: true, cashCollected: true, status: true },
  });
  if (!cod || cod.status === "CANCELLED") return null;
  const funding = await getCourierPaymentReadiness(orderId);
  if (funding.dispatchEligible && ["CASH_COLLECTED", "CASH_RECONCILED"].includes(funding.status) && cod.cashCollected.gt(0)) {
    return { state: "COLLECTED", amount: cod.cashCollected.toFixed(2) };
  }
  if (cod.policyMode === "DEPOSIT_PLUS_COD" && cod.status === "PENDING" &&
      funding.status === "PAYMENT_REQUIRED" && funding.reasonCode === "COD_DEPOSIT_PENDING") {
    return { state: "DEPOSIT_PENDING" };
  }
  if (cod.status === "READY_FOR_COLLECTION" && funding.dispatchEligible &&
      (funding.status === "CASH_DUE_ON_DELIVERY" || funding.status === "DEPOSIT_PAID_CASH_DUE") &&
      funding.cashDue && !["DELIVERED", "COMPLETED"].includes(orderStatus)) {
    return { state: "DUE", amount: funding.cashDue,
      depositPaid: funding.status === "DEPOSIT_PAID_CASH_DUE" ? funding.amount : null };
  }
  return { state: "REVIEW" };
}
