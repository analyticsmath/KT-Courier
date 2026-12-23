"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { scopeStoreHref } from "@/lib/client-platform/store-context-links";
import type { readOwnerReviewRequest } from "@/lib/admin/store-application-follow-up";

const tasks = {
  CONTACT: "Check your contact person, business phone and email.",
  HOURS: "Confirm the days and hours your store is open for collections.",
  PICKUP: "Check your pickup street, suburb, city, province, postal code and map pin.",
};

export function StoreProfileSubmission({ storeId, state }: {
  storeId: string;
  state: NonNullable<Awaited<ReturnType<typeof readOwnerReviewRequest>>>;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [submitted, setSubmitted] = useState(state.requestedItem ? null : state.submittedAt);
  async function submit() {
    if (busy || submitted) return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch(scopeStoreHref("/api/store/profile", storeId), {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ submitStoreProfile: { expectedEventId: state.expectedEventId } }),
      });
      const result = await response.json();
      if (!response.ok || !result.submittedAt) {
        setError(result.error ?? "The profile could not be submitted. Reload and try again.");
        return;
      }
      setSubmitted(result.submittedAt);
      router.refresh();
    } catch {
      setError("Could not confirm submission. Reload the page to check the latest status.");
    } finally {
      setBusy(false);
    }
  }
  const item = state.requestedItem;
  return <section className="space-y-3 rounded-xl border p-4" aria-label="Business profile review">
    <h2 className="font-semibold">{submitted ? "Profile sent for review" : item ? "KT Couriers requested an update" : "Business profile draft"}</h2>
    {submitted ? <p role="status">Submitted on {new Date(submitted).toLocaleString("en-ZA", { timeZone: "Africa/Johannesburg" })} SAST. Your shop opens after separate seller, product and checkout approvals.</p> :
      <>
        <p>{item ? tasks[item] : "Verify your email. Save your business contacts, trading hours and pickup address before requesting review."}</p>
        <div className="flex flex-wrap items-center gap-4">
          {(item !== "PICKUP") && <Link className="underline" href={scopeStoreHref("/store/profile#business-profile", storeId)}>Edit contacts and hours</Link>}
          {(!item || item === "PICKUP") && <Link className="underline" href={scopeStoreHref("/store/profile#pickup-address", storeId)}>Edit pickup address</Link>}
          <Button type="button" disabled={busy} onClick={() => void submit()}>{busy ? "Submitting…" : item ? "Return saved profile for review" : "Submit saved profile for review"}</Button>
        </div>
        {error && <p role="alert">{error}</p>}
      </>}
  </section>;
}
