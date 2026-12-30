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
      <dl className="grid gap-4 rounded-xl bg-kt-surface-muted p-4 sm:grid-cols-2">
        <div><dt>Payment amount</dt><dd className="text-lg font-semibold">{payment.currency} {payment.amount}</dd></div>
        <div><dt>Status</dt><dd className="font-semibold" aria-live="polite">{getCustomerPaymentStatusPresentation(payment.status).label}</dd></div>
        <div className="sm:col-span-2"><dt>Payment reference</dt><dd className="break-all font-mono text-sm">{payment.publicReference}</dd></div>
      </dl>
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
