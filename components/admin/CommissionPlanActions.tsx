"use client";

import { createContext, useContext, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";

// Reset dirty state only when the server renders a different saved revision.
const EditContext = createContext<{ dirty: boolean; markDirty: () => void }>({ dirty: false, markDirty: () => {} });
export function CommissionPlanRevision({ children }: { children?: ReactNode }) {
  const [dirty, setDirty] = useState(false);
  return <EditContext.Provider value={{ dirty, markDirty: () => setDirty(true) }}>{children}</EditContext.Provider>;
}
export const useCommissionEdit = () => useContext(EditContext);

type Action = "submit" | "approve" | "activate" | "reject" | "retire";
type Props = Readonly<{ id: string; status: string; canReview: boolean; canApprove: boolean; ownerVersion?: number; expired?: boolean }>;

export function CommissionPlanActions({ id, status, canReview, canApprove, ownerVersion, expired = false }: Props) {
  const { dirty } = useCommissionEdit();
  const router = useRouter();
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const action = async (name: Action, approveVersion?: number) => {
    if (dirty || pending.current) return;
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
    <h2 className="font-semibold">Plan actions</h2>
    {dirty && <p role="status">Save or discard your changes before submitting or activating this plan.</p>}
    <div className="mt-3 flex flex-wrap gap-2">
      {!expired && canReview && canApprove && ownerVersion !== undefined && ["DRAFT", "UNDER_REVIEW"].includes(status) &&
        <button type="button" disabled={busy || dirty} onClick={() => void action("activate", ownerVersion)}>Approve and activate</button>}
      {!expired && status === "DRAFT" && canReview && <button type="button" disabled={busy || dirty} onClick={() => void action("submit")}>Submit for review</button>}
      {!expired && status === "UNDER_REVIEW" && canApprove && <button type="button" disabled={busy || dirty} onClick={() => void action("approve")}>Approve</button>}
      {status === "UNDER_REVIEW" && canReview && <button type="button" disabled={busy || dirty} onClick={() => void action("reject")}>Reject</button>}
      {!expired && status === "APPROVED" && canApprove && <button type="button" disabled={busy || dirty} onClick={() => void action("activate")}>Activate</button>}
      {status === "ACTIVE" && canApprove && <button type="button" disabled={busy || dirty} onClick={() => void action("retire")}>Retire</button>}
    </div>
    {message && <p role="status">{message}</p>}
  </section>;
}
