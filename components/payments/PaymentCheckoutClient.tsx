"use client";

import { parcelWalletPreview } from "@/lib/payments/parcel-wallet-preview";
import { useEffect, useRef, useState } from "react";
import type { CustomerPaymentStatusDto } from "@/lib/dto/payment.dto";
import { createPaymentOperationIdStore } from "@/lib/payments/client-operation";
import { getCustomerPaymentStatusPresentation } from "@/lib/payment-presentation/payment-status";

type ProviderState = Readonly<{
  active: boolean;
  eftActive?: boolean;
  walletActive?: boolean;
  environment: string;
  blockReason: string | null;
}>;

export function PaymentCheckoutClient({
  orderId,
  orderReference,
  initialPayment,
  paymentDueAtIso,
  payableAmount,
  walletAvailable,
  storeContextId,
  provider,
}: {
  orderId: string;
  orderReference: string;
  initialPayment: CustomerPaymentStatusDto | null;
  paymentDueAtIso?: string | null;
  payableAmount?: string;
  walletAvailable?: string;
  storeContextId?: string;
  provider: ProviderState;
}) {
  const operations = useRef(createPaymentOperationIdStore());
  const [payment, setPayment] = useState(initialPayment);
  const [channel, setChannel] = useState<"CARD" | "EFT">(provider.active ? "CARD" : provider.eftActive ? "EFT" : "CARD");
  const [busy, setBusy] = useState(false);
  const [checkingStatus, setCheckingStatus] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [requested, setRequested] = useState("");
  const [preparationPending, setPreparationPending] = useState(false);
  const limits = !payment && payableAmount && walletAvailable
    ? parcelWalletPreview(payableAmount, walletAvailable, "") : null;
  const canUseWallet = Boolean((provider.walletActive ?? provider.active) && limits && limits.maximum !== "0.00");
  const preview = canUseWallet ? parcelWalletPreview(payableAmount!, walletAvailable!, requested) : null;
  const invalid = canUseWallet && !preview;
  const walletOnly = preview?.external === "0.00";
  const externalActive = channel === "CARD" ? provider.active : provider.eftActive === true;
  const [elapsedDeadline, setElapsedDeadline] = useState<string | null>(null);
  useEffect(() => {
    if (!paymentDueAtIso) return;
    const timer = window.setTimeout(() => setElapsedDeadline(paymentDueAtIso), Math.max(0, Date.parse(paymentDueAtIso) - Date.now()));
    return () => window.clearTimeout(timer);
  }, [paymentDueAtIso]);
  const deadlinePassed = Boolean(paymentDueAtIso && elapsedDeadline === paymentDueAtIso);
  const fundingAvailable = !deadlinePassed && (walletOnly || externalActive);
  // Match the server: only uncharged or conclusively failed/expired payments
  // may reserve a new provider attempt. A pending customer action is unresolved.
  const terminal = payment && !["CREATED", "FAILED", "EXPIRED"].includes(payment.status);

  async function readJson(response: Response): Promise<Record<string, unknown>> {
    return await response.json() as Record<string, unknown>;
  }

  function safeCheckoutError(status: number, fallback: string) {
    if (status === 409 || status === 412) return "The payment record changed before checkout could continue. Refresh and review its canonical status.";
    if (status === 429) return "Payment checkout is temporarily rate limited. Wait before trying again.";
    if (status >= 500) return "Payment checkout is temporarily unavailable. Try again later.";
    return fallback;
  }

  /** A Paystack redirect or webhook may be delayed. Poll only on explicit
   * customer action, from the same authenticated owner-scoped API. The browser
   * never decides success from the return URL or prepares another attempt.
   */
  async function refreshPaymentStatus() {
    if (!payment || checkingStatus || busy) return;
    setCheckingStatus(true);
    setError(null);
    setStatusNotice(null);
    try {
      const response = await fetch(`/api/payments/${encodeURIComponent(payment.publicReference)}${storeContextId ? `?storeId=${encodeURIComponent(storeContextId)}` : ""}`, {
        method: "GET",
        cache: "no-store",
      });
      const payload = await readJson(response);
      if (!response.ok) throw new Error(safeCheckoutError(response.status, "Payment status could not be checked."));
      const latest = payload.payment as CustomerPaymentStatusDto | undefined;
      if (!latest || latest.publicReference !== payment.publicReference
        || latest.orderReference !== orderReference || latest.currency !== "ZAR") {
        throw new Error("The payment status response could not be verified for this delivery.");
      }
      setPayment(latest);
      setStatusNotice(latest.status === "SUCCEEDED"
        ? "Your payment was verified. You can view your delivery in your account."
        : latest.status === "PROCESSING" || latest.status === "PROVIDER_PENDING" || latest.status === "REQUIRES_ACTION"
          ? "Payment is still awaiting confirmed provider processing. No further charge was started."
          : latest.status === "CANCELLED"
            ? "This payment was cancelled. Review the delivery in your account."
            : "Your payment record has been refreshed. Continue only if checkout is available.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Payment status is temporarily unavailable.");
    } finally {
      setCheckingStatus(false);
    }
  }

  async function startCheckout() {
    if (busy || checkingStatus || !fundingAvailable || terminal || invalid) return;
    if (paymentDueAtIso && Date.now() >= Date.parse(paymentDueAtIso)) {
      setElapsedDeadline(paymentDueAtIso);
      return;
    }
    setBusy(true);
    setError(null);
    setStatusNotice(null);
    try {
      let current = payment;
      if (!current) {
        const walletAmount = preview && preview.wallet !== "0.00" ? preview.wallet : undefined;
        const operationId = operations.current.get("prepare", `${orderId}:${orderReference}:${walletAmount ?? "0.00"}`);
        setPreparationPending(true);
        const response = await fetch(`/api/orders/${encodeURIComponent(orderId)}/payment`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ operationId, walletAmount, ...(storeContextId ? { storeContextId } : {}) }),
        });
        const payload = await readJson(response);
        if (!response.ok) {
          if (response.status === 400 || response.status === 422) setPreparationPending(false);
          throw new Error(safeCheckoutError(response.status, "Payment could not be prepared. Review your balance and payment status."));
        }
        const prepared = payload.payment as CustomerPaymentStatusDto;
        if (!prepared?.publicReference || prepared.orderReference !== orderReference || prepared.currency !== "ZAR") {
          throw new Error("Refresh this delivery to verify the payment before continuing.");
        }
        current = prepared;
        setPayment(prepared);
        setPreparationPending(false);
        operations.current.clear("prepare");
        if (prepared.status === "SUCCEEDED") {
          setStatusNotice("Your payment was confirmed. You can view this delivery in your account.");
          setBusy(false);
          return;
        }
        if (walletOnly || (preview && prepared.amount !== preview.external) || prepared.status !== "CREATED") {
          throw new Error("The prepared payment changed. Check its status and amount before continuing.");
        }
      }
      const operationId = operations.current.get("checkout", `${current.publicReference}:${channel}`);
      const response = await fetch(`/api/payments/${encodeURIComponent(current.publicReference)}/checkout-session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ operationId, channel, ...(storeContextId ? { storeContextId } : {}) }),
      });
      const payload = await readJson(response);
      if (!response.ok) throw new Error(safeCheckoutError(response.status, "Payment checkout is unavailable."));
      if (typeof payload.checkoutUrl !== "string" || !payload.checkoutUrl.trim()) {
        throw new Error("Payment checkout returned an invalid handoff.");
      }
      // Defense in depth: never follow a stored/replayed URL pointing at a
      // different host, an insecure protocol or a URL containing credentials.
      let checkoutUrl: URL;
      try {
        checkoutUrl = new URL(payload.checkoutUrl);
        if (checkoutUrl.protocol !== "https:"
          || !["checkout.paystack.com", "standard.paystack.co"].includes(checkoutUrl.hostname.toLowerCase())
          || checkoutUrl.username || checkoutUrl.password
          || (checkoutUrl.port && checkoutUrl.port !== "443")) {
          throw new Error("Checkout destination is not Paystack HTTPS.");
        }
      } catch {
        throw new Error("We couldn’t open Paystack securely. Check your payment status before trying again.");
      }
      operations.current.clear("checkout");
      window.location.assign(checkoutUrl.toString());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Payment checkout is unavailable.");
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      {provider.environment === "sandbox" && (
        <p className="rounded-xl bg-amber-50 px-4 py-3 text-sm font-bold text-amber-900">
          Paystack Sandbox — no real money will be transferred
        </p>
      )}
      {provider.environment === "production" && !provider.active && !provider.eftActive && !canUseWallet && (
        <p className="rounded-xl bg-slate-100 px-4 py-3 text-sm text-slate-700">
          Online payment is temporarily unavailable. Please try again later or contact support with your booking number.
        </p>
      )}
      {error && <p role="alert" className="text-sm font-semibold text-[var(--kt-red)]">{error}</p>}
      {statusNotice && <p role="status" className="rounded-xl bg-[var(--kt-surface-muted)] px-4 py-3 text-sm font-medium text-[var(--kt-brand-navy)]">{statusNotice}</p>}
      {payment && ["REQUIRES_ACTION", "PROCESSING", "PROVIDER_PENDING"].includes(payment.status) && (
        <p role="status" className="rounded-xl border border-[var(--kt-border-strong)] bg-white px-4 py-3 text-sm">
          We’re waiting for Paystack to confirm your payment. Do not submit another charge.
          Check the latest status below.
        </p>
      )}
      {deadlinePassed && payment?.status !== "SUCCEEDED" && (
        <p role="status">The payment deadline has passed. If you already paid, check the payment status before making a new booking.</p>
      )}
      {!deadlinePassed && canUseWallet && limits && (
        <div className="space-y-2 rounded-xl border border-[var(--kt-border-strong)] p-4 text-sm">
          <label htmlFor="parcel-wallet" className="block font-semibold">Use wallet balance (optional)</label>
          <p id="wallet-limit">Available R {walletAvailable}. Use up to R {limits.maximum} toward the amount due online.</p>
          <div className="flex flex-wrap items-center gap-3">
            <input id="parcel-wallet" type="text" inputMode="decimal" placeholder="0.00" maxLength={22}
              value={requested} onChange={(event) => setRequested(event.target.value)}
              aria-invalid={invalid} aria-describedby="wallet-limit wallet-result"
              disabled={busy || preparationPending} className="min-h-11 w-36 rounded-lg border px-3" />
            <button type="button" disabled={busy || preparationPending} onClick={() => setRequested(limits.maximum)}
              className="min-h-11 font-semibold underline">Use maximum</button>
          </div>
          <p id="wallet-result" role="status">{preview
            ? `Wallet R ${preview.wallet} · Paystack R ${preview.external}`
            : `Enter up to R ${limits.maximum} with no more than two decimal places. Paystack requires at least R1.00 unless the full amount is paid by wallet.`}</p>
          {preparationPending && !busy && <p>Payment could not be confirmed. Retry the same amount or refresh this order to check its status.</p>}
        </div>
      )}
      {(provider.active || provider.eftActive) && !terminal && !walletOnly && (
        <fieldset className="space-y-2 rounded-xl border border-[var(--kt-border-strong)] bg-white p-4">
          <legend className="px-1 text-xs font-bold uppercase tracking-wide text-[var(--kt-text-muted)]">
            How would you like to pay?
          </legend>
          <label className="flex cursor-pointer items-center gap-3 text-sm font-medium text-[var(--kt-brand-navy)]">
            <input
              type="radio"
              name="paystack-channel"
              value="CARD"
              checked={channel === "CARD"}
              onChange={() => provider.active && setChannel("CARD")}
              disabled={busy || !provider.active}
            />
            <span>Card (Visa / Mastercard via Paystack)</span>
          </label>
          <label
            className={`flex items-center gap-3 text-sm ${
              provider.eftActive
                ? "cursor-pointer font-medium text-[var(--kt-brand-navy)]"
                : "cursor-not-allowed text-[var(--kt-text-muted)]"
            }`}
          >
            <input
              type="radio"
              name="paystack-channel"
              value="EFT"
              checked={channel === "EFT"}
              onChange={() => provider.eftActive && setChannel("EFT")}
              disabled={busy || !provider.eftActive}
            />
            <span>
              Instant EFT via Paystack
              {!provider.eftActive ? " (currently unavailable)" : ""}
            </span>
          </label>
        </fieldset>
      )}
      <button
        type="button"
        onClick={startCheckout}
        disabled={busy || checkingStatus || !fundingAvailable || Boolean(terminal) || invalid}
        aria-busy={busy}
        className="inline-flex h-11 items-center justify-center rounded-xl bg-[var(--kt-brand-blue)] px-5 text-sm font-extrabold text-white disabled:cursor-not-allowed disabled:opacity-50"
      >
        {busy ? "Preparing payment…" : terminal ? `Payment ${getCustomerPaymentStatusPresentation(payment!.status).label.toLowerCase()}` : walletOnly ? "Pay with wallet" : "Pay with Paystack"}
      </button>
      {payment && (
        <div className="flex flex-wrap items-center gap-4">
          <p className="text-sm text-[var(--kt-text-muted)]" role="status">
            Payment status: {getCustomerPaymentStatusPresentation(payment.status).label}.
          </p>
          <button type="button" onClick={refreshPaymentStatus}
            disabled={checkingStatus || busy}
            aria-busy={checkingStatus}
            className="inline-flex min-h-11 items-center rounded-xl border border-[var(--kt-border-strong)] bg-white px-4 text-sm font-semibold text-[var(--kt-brand-navy)] disabled:opacity-50">
            {checkingStatus ? "Checking payment…" : "Check payment status"}
          </button>
        </div>
      )}
    </div>
  );
}
