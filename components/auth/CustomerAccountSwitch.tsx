"use client";

import { useState } from "react";
import { parcelBookingStepHref } from "@/lib/client-platform/parcel-booking-navigation";

type Props = { quoteId: string; business?: boolean; storeId?: string } | { quoteId?: never };

/** Only a deliberate switch ends the current session. The original quote
 * remains subject to its guest cookie, expiry and server ownership checks. */
export function CustomerAccountSwitch(props: Props) {
  const [state, setState] = useState<"idle" | "working" | "error">("idle");
  const destination = props.quoteId
    ? parcelBookingStepHref(props.quoteId, props.business, props.storeId)
    : "/cart";

  async function switchAccount() {
    if (state === "working") return;
    setState("working");
    try {
      const response = await fetch("/api/auth/logout", { method: "POST", redirect: "error" });
      if (!response.ok) throw new Error("Sign out failed");
      // Leave the current workspace and discard its in-memory route cache.
      window.location.replace(`/login?returnUrl=${encodeURIComponent(destination)}`);
    } catch {
      setState("error");
    }
  }

  return (
    <section className="mx-auto max-w-3xl space-y-3 rounded-xl border border-slate-300 bg-white p-5 text-sm text-slate-900">
      <h2 className="text-lg font-bold">{props.quoteId ? "Use a customer account to book" : "Shopping as a guest"}</h2>
      <p>{props.quoteId
        ? "This account can get a price but cannot book a personal delivery. Sign in as a customer in this browser to continue with your quote before it expires."
        : "Your current account is separate from customer purchases. To use your saved addresses and customer order history, switch to your customer account before checkout."}</p>
      <p>Switching signs you out of this account across tabs in this browser. To keep it open, start a separate purchase in a private window instead.</p>
      <button type="button" onClick={switchAccount} disabled={state === "working"}
        className="rounded-xl bg-[var(--kt-brand-blue)] px-5 py-3 font-semibold text-white disabled:opacity-60">
        {state === "working" ? "Signing out…" : "Sign out and switch to a customer account"}
      </button>
      {state === "error" && <p role="alert">We could not confirm sign-out. Refresh and check the current account before trying again.</p>}
    </section>
  );
}
