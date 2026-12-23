"use client";

import { useId } from "react";
import { parcelWalletPreview } from "@/lib/payments/parcel-wallet-preview";

export type ParcelCodAvailability = {
  eligible: boolean;
  amountDueAtDelivery: string;
  reasonCode?: string;
  message?: string;
};
export type ParcelPaymentMethod = "DIGITAL_ONLY" | "DEPOSIT_PLUS_COD";
export type ParcelCardAvailability = { eligible: boolean; message?: string };
export type ParcelWalletAvailability = { eligible: boolean; available: string };
export function parcelOnlineFundingAvailable(
  due: string, card?: ParcelCardAvailability | null, eft?: ParcelCardAvailability | null, wallet?: ParcelWalletAvailability | null,
): boolean {
  return card?.eligible === true || eft?.eligible === true ||
    (wallet?.eligible === true && parcelWalletPreview(due, wallet.available, due)?.external === "0.00");
}

/** Explicitly show approved payment choices under the full online or approved deposit+cash policy. */
export function ParcelPaymentChoice({ total, value, onChange, cod, card, eft, wallet, authorizedMethods = [], loading = false, error }: {
  total: string;
  value: ParcelPaymentMethod;
  onChange: (method: ParcelPaymentMethod) => void;
  cod?: ParcelCodAvailability | null;
  card?: ParcelCardAvailability | null;
  eft?: ParcelCardAvailability | null;
  wallet?: ParcelWalletAvailability | null;
  authorizedMethods?: readonly { mode: string; digitalRequired: string; cashRequired: string; depositPercent?: string | null }[];
  loading?: boolean;
  error?: string;
}) {
  const legendId = useId();
  const fullAllowed = !authorizedMethods.length || authorizedMethods.some(method => method.mode === "DIGITAL_ONLY");
  const cardReady = fullAllowed && parcelOnlineFundingAvailable(total, card, eft, wallet) && !loading && !error;
  const codEnabled = cod?.eligible === true && !loading && !error;
  const depositMethod = authorizedMethods.find(method => method.mode === "DEPOSIT_PLUS_COD");
  // Legacy method responses and unapproved previews used the initial 50/50 proposal.
  const share = depositMethod?.depositPercent != null ? Number(depositMethod.depositPercent) : 0.5;
  const onlinePercent = Number((share * 100).toFixed(2));
  const cashPercent = Number(((1 - share) * 100).toFixed(2));
  const depositEligible = codEnabled && !!depositMethod && parcelOnlineFundingAvailable(depositMethod.digitalRequired, card, eft, wallet);
  const channels = [card?.eligible ? "card" : null, eft?.eligible ? "Instant EFT" : null, wallet?.eligible && wallet.available !== "0.00" ? "wallet" : null].filter(Boolean).join(", ");
  const methods = [
    {
      id: "DIGITAL_ONLY" as const,
      label: "Pay in full online",
      summary: cardReady ? "Available at payment: " + channels + ". Choose how to fund the booking on the next screen." : "No eligible payment method is currently available.",
      amount: `R ${total}`,
      badge: cardReady ? "Pay now" : "Not available yet",
      disabled: !cardReady,
    },
    {
      id: "DEPOSIT_PLUS_COD" as const,
      label: `${onlinePercent}% online deposit + ${cashPercent}% cash on delivery`,
      summary: `Pay ${onlinePercent}% securely online now, then settle the remaining ${cashPercent}% in cash with your assigned driver on delivery`,
      amount: depositEligible ? "R " + depositMethod!.digitalRequired + " now + R " + depositMethod!.cashRequired + " cash" : "Requires route & service eligibility",
      badge: depositEligible ? `Approved ${onlinePercent}/${cashPercent} split` : "Not available yet",
      disabled: !depositEligible,
    },
  ];

  return (
    <fieldset className="sm:col-span-2" aria-labelledby={legendId}>
      <legend id={legendId} className="mb-3 text-base font-semibold text-[var(--kt-brand-navy)]">How would you like to pay?</legend>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {methods.filter((method) => method.id === "DIGITAL_ONLY" ? fullAllowed : !["HIGH_RISK_AREA", "HIGH_RISK_POLICY_UNAVAILABLE"].includes(cod?.reasonCode ?? "")).map((method) => {
          const selected = value === method.id && !method.disabled;
          return (
            <label
              key={method.id}
              className={`relative flex min-h-44 flex-col justify-between gap-4 rounded-xl border p-5 transition-colors duration-150 focus-within:outline focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-[var(--kt-brand-blue)] ${
                method.disabled
                  ? "cursor-not-allowed border-[var(--kt-border-strong)] bg-white/55 text-[var(--kt-text-muted)]"
                  : selected
                    ? "cursor-pointer border-[var(--kt-brand-blue)] bg-white shadow-[0_0_0_1px_var(--kt-brand-blue)]"
                    : "cursor-pointer border-[var(--kt-border-strong)] bg-white hover:border-[var(--kt-brand-blue)]"
              }`}
            >
              <input
                className="sr-only"
                type="radio"
                name="paymentMethod"
                value={method.id}
                checked={selected}
                disabled={method.disabled}
                onChange={() => onChange(method.id)}
              />
              <span className="flex items-start justify-between gap-3">
                <span className="flex items-start gap-3">
                  <span aria-hidden="true" className={`inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg ${selected ? "bg-[var(--kt-brand-blue)] text-white" : method.disabled ? "bg-[var(--kt-surface-muted)] text-[var(--kt-public-text-muted-on-surface)]" : "bg-[var(--kt-surface-muted)] text-[var(--kt-brand-navy)]"}`}>
                    {method.id !== "DIGITAL_ONLY" ? <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="12" cy="12" r="3"/><path d="M6 9h.01M18 15h.01"/></svg> : <svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><rect x="2" y="5" width="20" height="14" rx="3"/><path d="M2 10h20M6 15h3"/></svg>}
                  </span>
                  <span className="min-w-0">
                    <span className={`block text-base font-semibold ${method.disabled ? "text-[var(--kt-public-text-muted-on-surface)]" : "text-[var(--kt-brand-navy)]"}`}>{method.label}</span>
                    <span className="mt-1 block text-sm leading-5 text-[var(--kt-text-soft)]">{method.summary}</span>
                  </span>
                </span>
                <span aria-hidden="true" className={`mt-1 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 ${selected ? "border-[var(--kt-brand-blue)]" : "border-[var(--kt-border-strong)]"}`}>
                  {selected && <span className="h-2 w-2 rounded-full bg-[var(--kt-brand-blue)]" />}
                </span>
              </span>
              <span className="flex flex-wrap items-end justify-between gap-2">
                <span className={`text-xl font-semibold tracking-tight ${method.disabled ? "text-[var(--kt-public-text-muted-on-surface)]" : "text-[var(--kt-brand-navy)]"}`}>{method.amount}</span>
                <span className={`rounded-full px-3 py-1 text-xs font-semibold ${!method.disabled && method.id !== "DIGITAL_ONLY" ? "bg-[#E8F4ED] text-[#21643F]" : "bg-[var(--kt-surface-muted)] text-[var(--kt-text-soft)]"}`}>{method.badge}</span>
              </span>
            </label>
          );
        })}
      </div>
      <p className="mt-3 text-sm leading-6 text-[var(--kt-text-soft)]" role="status" aria-live="polite">
        {loading ? "Checking cash availability for this address and service…"
          : error ? "Payment availability could not be checked. " + error
          : depositEligible && value === "DEPOSIT_PLUS_COD" ? "Pay R " + depositMethod!.digitalRequired + " securely before dispatch, then R " + depositMethod!.cashRequired + " to your assigned driver on delivery."
          : !fullAllowed && depositEligible ? "Choose the approved deposit and cash split to continue. Full online payment is disabled for this eligible route."
          : !cardReady ? "No eligible full-payment method is available. A cash split requires an eligible deposit method."
          : depositEligible ? "Choose the approved deposit + cash option or pay fully online."
          : cod?.message ?? "Cash on delivery is unavailable for this booking. Online payment remains available."}
      </p>
    </fieldset>
  );
}
