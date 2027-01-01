"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";

type Action = "submit" | "approve" | "activate" | "reject" | "retire";
type Props = Readonly<{ id: string; status: string; canReview: boolean; canApprove: boolean; ownerVersion?: number; expired?: boolean }>;

export function CommissionPlanActions({ id, status, canReview, canApprove, ownerVersion, expired = false }: Props) {
  const router = useRouter();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const action = async (name: Action, approveVersion?: number) => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setMessage(null);
    try {
      const response = await fetch(`/api/admin/commission-plans/${id}/${name}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ operationId: crypto.randomUUID(), approveVersion }),
      });
      const data = await response.json() as { error?: string; plan?: { id: string; status: string } };
      if (!response.ok) {
        setMessage(data.error ?? "Commission plan action failed.");
        if (response.status === 409) router.refresh();
        return;
      }
      if (data.plan?.id !== id || !data.plan.status) throw new Error("Unconfirmed response");
      setMessage(`Plan status: ${data.plan.status.replaceAll("_", " ")}. Refreshing history…`);
      router.refresh();
    } catch {
      setMessage("The decision could not be confirmed. Refresh the plan and check its history before retrying.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  return <section aria-label="commission-plan-actions">
    <h2 className="font-semibold">Lifecycle actions</h2>
    <div className="mt-3 flex flex-wrap gap-2">
      {!expired && canReview && canApprove && ownerVersion !== undefined && ["DRAFT", "UNDER_REVIEW"].includes(status) &&
        <button type="button" disabled={busy} onClick={() => void action("activate", ownerVersion)}>Approve and activate</button>}
      {!expired && status === "DRAFT" && canReview && <button type="button" disabled={busy} onClick={() => void action("submit")}>Submit for review</button>}
      {!expired && status === "UNDER_REVIEW" && canApprove && <button type="button" disabled={busy} onClick={() => void action("approve")}>Approve</button>}
      {status === "UNDER_REVIEW" && canReview && <button type="button" disabled={busy} onClick={() => void action("reject")}>Reject</button>}
      {!expired && status === "APPROVED" && canApprove && <button type="button" disabled={busy} onClick={() => void action("activate")}>Activate</button>}
      {status === "ACTIVE" && canApprove && <button type="button" disabled={busy} onClick={() => void action("retire")}>Retire</button>}
    </div>
    {message && <p role="status">{message}</p>}
  </section>;
}
