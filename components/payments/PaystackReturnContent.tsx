"use client";

import Link from "next/link";
import type { CustomerPaymentStatusDto } from "@/lib/dto/payment.dto";
import { useCustomerPaymentPolling } from "@/components/payments/PaymentStatusPoller";
import { OperationalPanel, ProtectedPageHeader } from "@/components/protected-v2";
import { resolvePaystackReturnPresentation } from "@/lib/payment-presentation/paystack-return-presentation";
import { getCustomerPaymentStatusPresentation } from "@/lib/payment-presentation/payment-status";

export function PaystackReturnContent({ initialPayment, cancelledInBrowser, storeContextId }: {
  initialPayment: CustomerPaymentStatusDto;
  cancelledInBrowser: boolean;
  storeContextId?: string;
}) {
  const payment = useCustomerPaymentPolling(initialPayment, storeContextId);
  const view = resolvePaystackReturnPresentation(payment.status, cancelledInBrowser);
  return <>
    <ProtectedPageHeader eyebrow="Secure confirmation" title={view.title} description={payment.orderReference} />
    <OperationalPanel className="space-y-4">
      <p className="font-semibold text-[var(--kt-ink-navy)]" role="status" aria-live="polite">{view.description}</p>
      <p className="text-sm text-[var(--kt-text-muted)]">
        A browser return is not proof of payment. {payment.subjectType === "MANAGED_MARKETING_REQUEST" ? "Campaign billing" : "Order fulfilment"} and accounting records are updated only after verified provider confirmation.
      </p>
      <p className="text-sm text-[var(--kt-text-muted)]" aria-live="polite">Current payment state: <strong>{getCustomerPaymentStatusPresentation(payment.status).label}</strong></p>
      <div className="flex flex-wrap gap-4 pt-2">
        {payment.subjectType === "MANAGED_MARKETING_REQUEST" ? <Link href="/store/advertising" className="eo-text-link text-sm font-semibold">Return to advertising campaigns</Link> : <>
        <Link href={`/orders/${encodeURIComponent(payment.orderReference)}/payment${storeContextId ? `?storeId=${encodeURIComponent(storeContextId)}` : ""}`} className="eo-text-link text-sm font-semibold">Payment details</Link>
        <Link href={`/track?reference=${encodeURIComponent(payment.orderReference)}`} className="eo-text-link text-sm font-semibold">
          {payment.status === "SUCCEEDED" ? "Track your delivery" : "View order status"}
        </Link></>}
      </div>
    </OperationalPanel>
  </>;
}
