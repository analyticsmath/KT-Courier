"use client";

import Link from "next/link";
import { trackingLoginReturnUrl } from "@/lib/tracking/parcel-tracking-reference";
import type { CustomerPaymentStatusDto } from "@/lib/dto/payment.dto";
import { useCustomerPaymentPolling } from "@/components/payments/PaymentStatusPoller";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { resolvePaystackReturnPresentation } from "@/lib/payment-presentation/paystack-return-presentation";
import { getCustomerPaymentStatusPresentation } from "@/lib/payment-presentation/payment-status";

export function PaystackReturnContent({ initialPayment, cancelledInBrowser, storeContextId, canTrack }: {
  initialPayment: CustomerPaymentStatusDto;
  cancelledInBrowser: boolean;
  storeContextId?: string;
  canTrack: boolean;
}) {
  const payment = useCustomerPaymentPolling(initialPayment, storeContextId);
  const view = resolvePaystackReturnPresentation(payment.status, cancelledInBrowser);
  return <>
    <ProtectedPageHeader eyebrow="Secure confirmation" title={view.title} description={payment.orderReference} />
    <OperationalPanel className="space-y-4">
      <p className="text-[#202522]" role="status" aria-live="polite">{view.description}</p>
      <dl className="kt-receipt">
        <div><dt>Payment amount</dt><dd className="font-semibold">{payment.currency} {payment.amount}</dd></div>
        <div><dt>Status</dt><dd className="font-semibold" aria-live="polite">{getCustomerPaymentStatusPresentation(payment.status).label}</dd></div>
        <div className="min-w-0"><dt>Payment reference</dt><dd className="break-all font-mono text-sm">{payment.publicReference}</dd></div>
      </dl>
      <div className="flex flex-wrap gap-4 pt-2">
        {payment.subjectType === "MANAGED_MARKETING_REQUEST" ? <Link href="/store/advertising" className="eo-text-link text-sm font-semibold">Return to advertising campaigns</Link> : <>
        <Link href={`/orders/${encodeURIComponent(payment.orderReference)}/payment${storeContextId ? `?storeId=${encodeURIComponent(storeContextId)}` : ""}`} className="eo-text-link text-sm font-semibold">Payment details</Link>
        {canTrack && <Link href={trackingLoginReturnUrl({ kind: "PARCEL", reference: payment.orderReference }, Boolean(storeContextId), storeContextId)} className="eo-text-link text-sm font-semibold">
          {payment.status === "SUCCEEDED" ? "Track your delivery" : "View order status"}
        </Link>}</>}
      </div>
    </OperationalPanel>
  </>;
}
