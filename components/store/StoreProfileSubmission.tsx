"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { scopeStoreHref } from "@/lib/client-platform/store-context-links";
import type { readOwnerReviewRequest } from "@/lib/admin/store-application-follow-up";

const tasks = {
  CONTACT: "Check your contact person, business phone and email.",
  HOURS: "Confirm the days and hours your store is open for collections.",
  PICKUP: "Check your pickup street, suburb, city, province, postal code and map pin.",
};

const steps = [
  { code: "EMAIL", title: "Sign-in email", anchor: null },
  { code: "CONTACT", title: "Contact person, business email and phone", anchor: "business-profile" },
  { code: "HOURS", title: "Trading and collection hours", anchor: "trading-hours" },
  { code: "PICKUP", title: "Pickup address and map pin", anchor: "pickup-address" },
] as const;

export function StoreProfileSubmission({ storeId, state }: {
  storeId: string;
  state: NonNullable<Awaited<ReturnType<typeof readOwnerReviewRequest>>>;
}) {
  const router = useRouter();
  const pending = useRef(false);
  const [reload, setReload] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [submitted, setSubmitted] = useState(state.submittedAt);
  async function submit() {
    if (pending.current || submitted || state.missing.length || reload) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const response = await fetch(scopeStoreHref("/api/store/profile", storeId), {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ submitStoreProfile: { expectedEventId: state.expectedEventId } }),
      });
      const result = await response.json();
      if (!response.ok || !result.submittedAt) {
        setReload(response.status === 409 || response.status >= 500 || response.ok);
        setError(result.error ?? "The profile could not be submitted. Reload and try again.");
        return;
      }
      setSubmitted(result.submittedAt);
      router.refresh();
    } catch {
      setReload(true);
      setError("Could not confirm submission. Reload the page to check the latest status.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  const correcting = state.requestedItems.length > 0;
  return <section id="profile-review" className="scroll-mt-24 space-y-3 rounded-xl border p-4" aria-label="Business profile review">
    <h2 className="font-semibold">{submitted ? "Profile sent for review" : correcting ? "KT Couriers requested an update" : "Business profile draft"}</h2>
    {submitted ? <p role="status">Submitted on {new Date(submitted).toLocaleString("en-ZA", { timeZone: "Africa/Johannesburg" })} SAST. Your shop opens after separate seller, product and checkout approvals.</p> :
      <>
        {correcting && <p className="font-medium">Review each section marked “Update requested”. Save any changes, then return your profile for review.</p>}
        <p role="status">{steps.length - state.missing.length} of {steps.length} checks complete. Only saved details are reviewed.</p>
        <ul className="divide-y text-sm">
          {steps.map(step => {
            const missing = state.missing.includes(step.code);
            const requested = step.code !== "EMAIL" && state.requestedItems.includes(step.code);
            return <li key={step.code} className="flex flex-wrap items-center justify-between gap-2 py-3">
              {step.anchor ? <Link className="underline" href={scopeStoreHref("/store/profile#" + step.anchor, storeId)}>{step.title}</Link> : step.title}
              <strong>{requested ? "Update requested" : missing ? "Needed" : "Complete"}</strong>
              {(missing || requested) && <p className="w-full">{step.code === "EMAIL" ? "Open the verification link sent to your sign-in email, then refresh this page." : tasks[step.code]}</p>}
            </li>;
          })}
        </ul>
        <div className="flex flex-wrap items-center gap-4">
          <Button type="button" disabled={busy || !!state.missing.length || reload} onClick={() => void submit()}>{busy ? "Submitting…" : correcting ? "Return saved profile for review" : "Submit saved profile for review"}</Button>
        </div>
        {(reload || state.missing.length > 0) && <Button type="button" variant="secondary" onClick={() => window.location.reload()}>Reload saved details</Button>}
        {error && <p role="alert">{error}</p>}
      </>}
  </section>;
}
