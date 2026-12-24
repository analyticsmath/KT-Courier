"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { Button } from "@/components/ui/Button";

const roles = {
  notifications: {
    id: "notification-reviewer",
    label: "notification reviewer",
    keys: [PERMISSIONS.NOTIFICATION_TEMPLATE_PUBLISH, PERMISSIONS.NOTIFICATION_ROUTE_APPROVE],
    description: "Publish approved notification templates and approve notification delivery routes.",
    submit: "Grant notification review permissions",
  },
  cash: {
    id: "cash-operator",
    label: "cash operations",
    keys: [PERMISSIONS.COD_OPERATIONS_MANAGE],
    description: "Manage COD policies, bank instructions, cash limits and deposit reviews. Independent approvals still apply.",
    submit: "Grant cash operations access",
  },
  retention: {
    id: "retention-reviewer",
    label: "retention reviewer",
    keys: [PERMISSIONS.RETENTION_POLICIES_REVIEW],
    description: "Review retention policy drafts against an approved source. The reviewer must be separate from the author and activator. This grant excludes policy creation, activation and data deletion.",
    submit: "Grant retention review access",
  },
} as const;

export function ReviewerAccessForm({ employees, kind }: { kind: keyof typeof roles; employees: { id: string; label: string }[] }) {
  const { id: fieldId, label, keys, description, submit } = roles[kind];
  const router = useRouter();
  const inFlight = useRef(false);
  const [employeeId, setEmployeeId] = useState("");
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  async function grant(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current || !employeeId || !reason.trim() || !confirmed) return;
    inFlight.current = true; setBusy(true); setError(""); setMessage("");
    try {
      const response = await fetch(`/api/admin/employees/${encodeURIComponent(employeeId)}/permissions`, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "MERGE", overrides: keys.map(permissionKey => ({ permissionKey, effect: "ALLOW", reason: reason.trim() })) }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Permission update failed.");
      if (!Array.isArray(result.effectivePermissionKeys) || !keys.every(key => result.effectivePermissionKeys.includes(key))) throw new Error("The server did not confirm the requested permissions. Review the employee record before retrying.");
      setMessage(`Granted ${label} access. Other permission overrides were preserved.`);
      setConfirmed(false); router.refresh();
    } catch (failure) {
      setError(failure instanceof TypeError ? "The update could not be confirmed. Retry the same selection to check its effective permissions." : failure instanceof Error ? failure.message : "Permission update failed.");
    } finally { inFlight.current = false; setBusy(false); }
  }

  return <form aria-label={`Grant ${label} access`} onSubmit={grant} className="space-y-4">
    <label className="block" htmlFor={fieldId}>Administrator
      <select id={fieldId} required disabled={busy} value={employeeId} onChange={event => { setEmployeeId(event.target.value); setReason(""); setConfirmed(false); setMessage(""); setError(""); }} className="block w-full rounded border p-2">
        <option value="">Select an active administrator</option>
        {employees.map(employee => <option key={employee.id} value={employee.id}>{employee.label}</option>)}
      </select>
    </label>
    <p>{description}</p>
    <label className="block" htmlFor={fieldId + "-reason"}>Permission change reason
      <textarea id={fieldId + "-reason"} required maxLength={500} disabled={busy} value={reason} onChange={event => setReason(event.target.value)} className="block w-full rounded border p-2" />
    </label>
    <label className="flex items-start gap-2"><input type="checkbox" checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)} />I confirm granting {label} access to the selected administrator.</label>
    <Button type="submit" disabled={busy || !employeeId || !reason.trim() || !confirmed}>{busy ? "Saving permissions…" : submit}</Button>
    <p role="status">{message}</p><p role="alert">{error}</p>
  </form>;
}
