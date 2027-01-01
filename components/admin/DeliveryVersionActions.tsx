"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Label } from "@/components/ui/Label";
import { packagingPeriodEnded } from "@/lib/marketplace-checkout/effective-packaging";

export function useReviewTime(versions?: readonly unknown[]) {
  const [viewedAt, setViewedAt] = useState<number | null>(null);
  useEffect(() => {
    const updateTime = () => setViewedAt(Date.now());
    updateTime();
    const timer = window.setInterval(updateTime, 60_000);
    return () => window.clearInterval(timer);
  }, [versions]);
  return viewedAt;
}

type Decision = "APPROVE" | "APPROVE_AND_ACTIVATE" | "ACTIVATE" | "RETIRE";

export function DeliveryVersionActions({ version, packaging, isSuperAdmin, actorId, busy, viewedAt, onDecision }: {
  version: { version: number; createdByUserId: string; status: string; effectiveTo: string | null };
  packaging: boolean;
  isSuperAdmin: boolean;
  actorId: string;
  busy: boolean;
  viewedAt: number | null;
  onDecision: (action: Decision, reason: string) => void;
}) {
  const ended = viewedAt !== null && packagingPeriodEnded(version.effectiveTo, viewedAt);
  const current = !ended && (viewedAt !== null || version.effectiveTo === null);
  const draft = current && version.status === "DRAFT";
  const activate = current && version.status === "APPROVED";
  const id = (packaging ? "package-review-" : "review-") + version.version;
  const direct = isSuperAdmin && (draft || activate);
  return <>
    {!packaging && ended && <p>This tariff has expired. Save a new version with current dates.</p>}
    {draft && !isSuperAdmin && version.createdByUserId === actorId && (
      <p className="text-sm font-medium">You created this draft. A different administrator with Manage commercial configuration permission must review it.</p>
    )}
    <form key={String(ended)} className="flex flex-wrap items-end gap-3" onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const action = data.get("action");
      if (!direct && (action === "APPROVE" || action === "ACTIVATE" || action === "RETIRE")) {
        onDecision(action, String(data.get("reason")).trim());
      }
    }}>
      <div className="min-w-0 flex-auto">
        <Label htmlFor={id}>{packaging ? "Packaging review reason" : "Review / activation reason"}</Label>
        <Input id={id} name="reason" minLength={10} maxLength={500} required
          onInput={event => {
            const field = event.currentTarget;
            field.setCustomValidity(field.value.trim().length < 10 ? "Please enter at least 10 characters." : "");
          }}
          placeholder="What did you check?" aria-describedby={id + "-hint"} />
        <p className="text-xs" id={id + "-hint"}>At least 10 characters. Saved in the review history.</p>
      </div>
      {direct ? <div className="flex flex-wrap items-center gap-2">
        {([...(draft ? ["APPROVE_AND_ACTIVATE", "APPROVE"] : ["ACTIVATE"]), "RETIRE"] as Decision[]).map(action =>
          <Button type="button" key={action} disabled={busy} value={action}
            variant={action === "RETIRE" ? "ghost" : action === "APPROVE" ? "secondary" : "primary"}
            onClick={event => {
              const form = event.currentTarget.form;
              if (!form?.reportValidity()) return;
              const reason = String(new FormData(form).get("reason")).trim();
              if (action === "RETIRE" && !window.confirm("Retire version " + version.version + "? It will no longer be available for activation.")) return;
              onDecision(action, reason);
            }}>
            {action === "APPROVE_AND_ACTIVATE" ? "Approve and activate" : action === "APPROVE" ? "Approve only" : action === "ACTIVATE" ? "Activate" : "Retire version"}
          </Button>)}
      </div> : <>
        <select name="action" aria-label={`${packaging ? "Packaging action" : "Action"} for version ${version.version}`} className="border p-3" defaultValue="" required>
          <option value="" disabled>Choose an action</option>
          {draft && version.createdByUserId !== actorId && <option value="APPROVE">Approve independently</option>}
          {activate && <option value="ACTIVATE">{packaging ? "Activate reviewed packaging" : "Activate approved version"}</option>}
          <option value="RETIRE">{packaging ? "Retire packaging version" : "Retire version"}</option>
        </select>
        <Button type="submit" disabled={busy}>{packaging ? "Apply packaging action" : "Apply action"}</Button>
      </>}
    </form>
  </>;
}
