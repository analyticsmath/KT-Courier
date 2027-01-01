"use client";

import { useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";

type Props = Readonly<{
  storeId: string;
  proposalReference: string;
  updatedAt: string;
  approvalIssue?: string | null;
}>;

export function StoreSellerIdentityReview({ storeId, proposalReference, updatedAt, approvalIssue }: Props) {
  const router = useRouter();
  const pending = useRef(false);
  const command = useRef<{ signature: string; body: Record<string, unknown> } | null>(null);
  const reasonId = useId();
  const helpId = useId();
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const reasonIssue = reason.trim().length < 8
    ? "Enter a review reason of at least 8 characters."
    : /[<>]/.test(reason.trim()) || Array.from(reason.trim()).some(c => c.charCodeAt(0) < 32) ? "Use plain text without angle brackets or control characters." : "";
  const disabled = busy || !!status || !confirmed;
  const approvalBlocked = !!approvalIssue || (!!reason.trim() && !!reasonIssue);

  async function act(action: "APPROVE" | "REJECT") {
    if (disabled || pending.current || (action === "APPROVE" ? approvalBlocked : !!reasonIssue)) return;
    pending.current = true;
    setBusy(true);
    setError("");
    const fields = { proposalReference, expectedUpdatedAt: updatedAt, action, reason: reason.trim() || "Reviewer confirmed the submitted seller details and supporting evidence.", confirmIndependentReview: confirmed };
    try {
      const signature = JSON.stringify(fields);
      if (command.current?.signature !== signature) command.current = { signature, body: { ...fields, operationId: crypto.randomUUID() } };
      const response = await fetch(`/api/admin/stores/${storeId}/seller-identity`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(command.current.body), signal: AbortSignal.timeout(25_000),
      });
      const reply = await response.json();
      if (!response.ok) {
        setError(reply.error ?? "Seller review could not be recorded.");
        if (response.status === 409) router.refresh();
        return;
      }
      const expected = action === "APPROVE" ? "APPROVED" : "REJECTED";
      if (reply.proposal?.reference !== proposalReference || reply.proposal.status !== expected) throw new Error("Decision was not confirmed.");
      setStatus(action === "APPROVE" ? "Seller identity approved for its effective dates." : "Seller identity rejected.");
      router.refresh();
    } catch {
      setError("Review could not be confirmed. Retry the same decision to check this request.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return <section aria-label="Independent seller identity review" className="mt-4 space-y-3 border-t pt-4">
    <p className="text-sm">Check the details and document above. Approval records your confirmation automatically. For rejection, explain what the seller needs to correct.</p>
    {approvalIssue && <p className="text-sm text-amber-900" role="status">{approvalIssue}</p>}
    <div className="space-y-1">
      <label htmlFor={reasonId}>Seller review reason</label>
      <Input id={reasonId} value={reason} placeholder="Optional for approval. Required for rejection." minLength={8} maxLength={240} disabled={busy || !!status}
        aria-describedby={helpId} onChange={event => { setReason(event.target.value); setError(""); }} />
    </div>
    <label className="flex items-start gap-2">
      <input type="checkbox" checked={confirmed} disabled={busy || !!status}
        onChange={event => setConfirmed(event.target.checked)} />
      I have independently reviewed the supplied seller details and evidence.
    </label>
    <p id={helpId} className="text-sm" role="status">
      {status || (busy ? "Saving your decision…" : (reason.trim() && reasonIssue) || (!confirmed ? "Tick the box once you have checked the evidence." : ""))}
    </p>
    {!status && !reason.trim() && <p className="text-sm">For rejection, enter at least 8 characters of feedback for the seller.</p>}
    {error && <p role="alert">{error}</p>}
    <div className="flex flex-wrap gap-3">
      <Button type="button" disabled={disabled || approvalBlocked} onClick={() => void act("APPROVE")}>Approve seller identity</Button>
      <Button type="button" variant="secondary" disabled={disabled || !!reasonIssue} onClick={() => void act("REJECT")}>Reject seller identity</Button>
    </div>
  </section>;
}
