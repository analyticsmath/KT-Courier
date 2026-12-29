"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { CheckoutPanel } from "@/lib/production-readiness/checkout-control.server";

function checkoutHelp(panel: CheckoutPanel, owner: boolean) {
  if (panel.parcelOpen) return "Customers can pay online for eligible orders. Each store, delivery route and payment is checked when the customer orders.";
  if (panel.canEnableDigital) return owner
    ? "Open card and wallet checkout for eligible orders. Cash, EFT and payouts keep their separate settings."
    : "A Super Admin can open card and wallet checkout here.";
  switch (panel.reason) {
    case "CONTROL_UNAVAILABLE": return "The current setting could not be read. Refresh to check again.";
    case "COMMERCIAL_ACTIVATION_PAUSED": return "New orders are paused. Existing payments, deliveries and refunds continue.";
    case "NOT_PRODUCTION": return "Live payments are available on the production site.";
    case "SANDBOX": return "Test payments are active. Switch Paystack to live mode in the production deployment to take real payments.";
    case "PAYSTACK_CONFIGURATION": return "Check the live Paystack key, mode and payment return address under Provider diagnostics.";
    case "CHECKOUT_PUBLIC_DISABLED": return "The deployment has checkout switched off. Set KT_COMMERCE_ENABLED=true on the production web service.";
    case "RELEASE_AUTHORIZATION_SCOPE_APPROVAL_REQUIRED":
    case "RELEASE_AUTHORIZATION_SCOPE_MISMATCH":
    case "RELEASE_AUTHORIZATION_NOT_FOUND": return "Review the selected services under Service settings. The approved services must match the deployment.";
    case "RELEASE_AUTHORIZATION_REVOKED": return "Checkout authorisation was revoked. The release operator must resolve the revocation.";
    case "RELEASE_AUTHORITY_UNREACHABLE": return "The service that verifies checkout permissions did not respond. Refresh to retry.";
    default: return "The deployment could not authorise checkout. Review the technical details below.";
  }
}

export function CustomerCheckoutControls({ panel, canManage, owner }: {
  panel: CheckoutPanel; canManage: boolean; owner: boolean;
}) {
  const router = useRouter();
  const [refreshing, startTransition] = useTransition();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const busy = refreshing || saving;
  const action = panel.canEnableDigital ? "ENABLE_DIGITAL" : panel.paused ? "RESUME" : "PAUSE";
  const showAction = canManage && !panel.unavailable && (panel.canEnableDigital ? owner : panel.paused || panel.parcelOpen);
  const label = action === "ENABLE_DIGITAL" ? "Enable live checkout" : action === "RESUME" ? "Resume checkout" : "Pause new orders";
  function refresh() {
    startTransition(() => router.refresh());
  }

  const cash = panel.personalCod;
  async function update(cashAction?: "ENABLE_PARCEL_COD" | "DISABLE_PARCEL_COD") {
    if (!showAction || busy || (cashAction && (!cash || !owner))) return;
    setSaving(true);
    setError("");
    try {
      const response = await fetch("/api/admin/production-readiness/control", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: cashAction ?? action, expectedVersion: panel.version, scopeVersion: panel.scopeVersion,
          policies: cashAction === "ENABLE_PARCEL_COD" ? cash?.policies : undefined,
          reason: (cashAction ?? label) + " from the customer checkout dashboard",
        }),
        signal: AbortSignal.timeout(15_000),
      });
      const data = await response.json();
      if (!response.ok || data.control?.version !== panel.version + 1) {
        throw new Error(data.error || "Could not confirm the new checkout setting. Check the refreshed status.");
      }
    } catch (cause) {
      setError(cause instanceof Error && cause.name === "Error" ? cause.message : "Could not confirm the change. Check the refreshed status.");
    } finally {
      setSaving(false);
      refresh();
    }
  }

  return <section aria-labelledby="customer-checkout-title" className="space-y-4">
    <h2 id="customer-checkout-title" className="text-xl font-semibold text-[var(--kt-brand-navy)]">Customer checkout</h2>
    <dl className="grid gap-3 sm:grid-cols-2" aria-live="polite">
      {[
        ["Parcel payments", panel.parcelOpen],
        ["Marketplace payments", panel.shopOpen],
      ].map(([name, open]) => <div key={String(name)} className="rounded-xl border border-[var(--kt-border)] bg-white p-4">
        <dt className="text-sm text-[var(--kt-text-muted)]">{name}</dt>
        <dd className="mt-1 font-semibold">{open ? "Live checkout enabled" : name === "Marketplace payments" && !panel.shopIncluded ? "Outside selected services" : panel.unavailable ? "Status unavailable" : panel.paused ? "Paused" : "Closed"}</dd>
      </div>)}
    </dl>
    <p className="text-sm">{checkoutHelp(panel, owner)}</p>
    {panel.parcelContentsReady !== true && <p className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950">
      {panel.parcelContentsReady === null ? "Parcel contents settings could not be checked." : "Parcel quotes are available. Booking needs a current list of permitted contents."}
      {" "}<Link className="underline" href="/admin/shipping-package-policies">Review parcel contents</Link>
    </p>}
    <div className="flex flex-wrap items-center gap-4 text-sm">
      {showAction && <button type="button" onClick={() => update()} disabled={busy} className="min-h-11 rounded-lg bg-[var(--kt-brand-navy)] px-4 font-semibold text-white disabled:opacity-60">
        {saving ? "Saving…" : label}
      </button>}
      <button type="button" onClick={() => { setError(""); refresh(); }} disabled={busy} className="min-h-11 underline">{refreshing ? "Checking…" : "Refresh status"}</button>
      <Link className="underline" href="/admin/payment-providers">Provider diagnostics</Link>
      <Link className="underline" href="/admin/stores?status=CHECKOUT_BLOCKED">Store setup</Link>
    </div>
    {cash && <section id="personal-parcel-cod" className="space-y-2 rounded-xl border p-4 text-sm">
      <h3 className="font-semibold">Personal parcel cash on delivery</h3>
      <p role="status">{!cash.policies ? "Policy status unavailable. Refresh to check again." :
        cash.current ? "Enabled for " + cash.current + " approved policies." :
        cash.enabled ? "No selected policies are currently eligible." : "Off. Online payments remain available."}</p>
      <p>Customers pay 50% online before acceptance. Drivers collect the balance on delivery. Only approved routes and limits apply. High-risk locations, store orders and EFT are excluded.</p>
      <Link href="/admin/payment-policies" className="underline">Review policy limits and services</Link>
      {cash.policies?.length === 0 && <p>Approve a current 50/50 personal parcel policy with remittance instructions first.</p>}
      {canManage && owner ? <div className="flex flex-wrap gap-3">
        {cash.policies && cash.policies.length > cash.current && <button type="button" disabled={busy} className="min-h-11 rounded-lg bg-[var(--kt-brand-navy)] px-4 text-white" onClick={() => update("ENABLE_PARCEL_COD")}>
          Enable parcel COD for {cash.policies.length} approved policies
        </button>}
        {cash.enabled && <button type="button" disabled={busy} className="min-h-11 underline" onClick={() => update("DISABLE_PARCEL_COD")}>Turn off personal parcel COD</button>}
      </div> : <p>A Super Admin can change this setting.</p>}
    </section>}
    {error && <p role="alert" className="text-sm text-[var(--kt-red)]">{error}</p>}
    <p className="text-sm text-[var(--kt-text-soft)]">Drivers can share GPS on an assigned delivery after allowing location access. No test upload is required.</p>
  </section>;
}
