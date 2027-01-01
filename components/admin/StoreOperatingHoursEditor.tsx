"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { StoreOperatingHoursFields } from "@/components/forms/StoreOperatingHoursFields";
import { DEFAULT_STORE_OPERATING_HOURS, type StoreOperatingHours } from "@/lib/qa-acceptance/operating-hours";

export function StoreOperatingHoursEditor({ storeId, initialHours, version }: {
  version?: string;
  storeId: string;
  initialHours: StoreOperatingHours | null;
}) {
  const router = useRouter();
  const baseline = useRef(version);
  const pending = useRef(false);
  const [hours, setHours] = useState(initialHours ?? DEFAULT_STORE_OPERATING_HOURS);
  const [configured, setConfigured] = useState(Boolean(initialHours));
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [errors, setErrors] = useState<[string, string][]>([]);
  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current || !confirmed) return;
    pending.current = true;
    setBusy(true); setMessage(""); setError(""); setErrors([]);
    try {
      const response = await fetch(`/api/admin/stores/${encodeURIComponent(storeId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ operatingHours: hours, expectedHoursVersion: baseline.current }),
      });
      const body = await response.json() as { hoursVersion?: string; error?: string; fields?: Record<string, string>; pickupPreflight?: { message: string; checkedAt: string | null } };
      if (!response.ok) {
        setErrors(Object.entries(body.fields ?? {}));
        setError(body.error ?? "Could not save trading hours.");
        return;
      }
      if (body.hoursVersion) baseline.current = body.hoursVersion;
      setConfigured(true);
      setConfirmed(false);
      setMessage(["Trading hours saved.", body.pickupPreflight?.message, body.pickupPreflight?.checkedAt ? `Checked ${new Date(body.pickupPreflight.checkedAt).toLocaleString("en-ZA", { timeZone: "Africa/Johannesburg" })} SAST.` : null].filter(Boolean).join(" "));
      router.refresh();
    } catch {
      setError("Could not save trading hours. Check your connection and try again.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <form onSubmit={save} className="space-y-4">
      {!configured && <p className="text-sm">No trading hours recorded. The schedule below is only a suggestion.</p>}
      <fieldset disabled={busy} className="space-y-4">
        <StoreOperatingHoursFields value={hours} idPrefix="admin_store" errors={errors}
          onChange={value => { setHours(value); setConfirmed(false); setMessage(""); }} />
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
          I confirmed these hours with the store owner.
        </label>
        <Button type="submit" disabled={!confirmed || busy}>Save trading hours</Button>
      </fieldset>
      {message && <p role="status" className="text-sm">{message}</p>}
      {error && <p role="alert" className="text-sm text-[--kt-red]">{error}</p>}
    </form>
  );
}
