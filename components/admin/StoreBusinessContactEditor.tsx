"use client";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Label } from "@/components/ui/Label";

export function StoreBusinessContactEditor({ storeId, initial, version }: { version?: string; storeId: string; initial: { contactName: string | null; contactEmail: string | null; contactPhone: string | null } }) {
  const router = useRouter();
  const baseline = useRef(version);
  const pending = useRef(false);
  const [contact, setContact] = useState({ contactName: initial.contactName ?? "", contactEmail: initial.contactEmail ?? "", contactPhone: initial.contactPhone ?? "" });
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    pending.current = true; setBusy(true); setMessage(""); setError(""); setErrors({});
    try {
      const result = await fetch(`/api/admin/stores/${encodeURIComponent(storeId)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...contact, expectedContactVersion: baseline.current }) });
      const response = await result.json() as { contactVersion?: string; error?: string; fields?: Record<string, string>; pickupPreflight?: { message: string } };
      if (!result.ok) { setErrors(response.fields ?? {}); setError(response.error ?? "Cannot save business contacts."); return; }
      if (response.contactVersion) baseline.current = response.contactVersion;
      setMessage(["Business contacts saved.", response.pickupPreflight?.message].filter(Boolean).join(" ")); router.refresh();
    } catch { setError("The request could not be confirmed. Check your connection and retry."); }
    finally { pending.current = false; setBusy(false); }
  }
  const fields = [{ key: "contactName", label: "Business contact person", type: "text" }, { key: "contactEmail", label: "Business email", type: "email" }, { key: "contactPhone", label: "Business phone", type: "tel" }] as const;
  return <form onSubmit={save} className="space-y-4">
    <fieldset disabled={busy} className="space-y-4">
      {fields.map(field => <div key={field.key}><Label htmlFor={`admin_${field.key}`}>{field.label}</Label><Input id={`admin_${field.key}`} type={field.type} value={contact[field.key]} onChange={event => { setMessage(""); setContact(previous => ({ ...previous, [field.key]: event.target.value })); }} error={errors[field.key]} /></div>)}
      <p className="text-sm">Use details confirmed by this business. Leaving any contact field incomplete keeps marketplace readiness incomplete.</p>
      <Button type="submit" loading={busy}>Save business contacts</Button>
    </fieldset>
    {message && <p role="status" className="text-sm">{message}</p>}{error && <p role="alert" className="text-sm text-[--kt-red]">{error}</p>}
  </form>;
}
