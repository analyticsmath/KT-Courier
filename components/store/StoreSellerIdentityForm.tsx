"use client";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { FileInput } from "@/components/ui/FileInput";
import { Input } from "@/components/ui/Input";
import { utcDateInputToIso } from "@/lib/utils/utc-date-input";
import { suggestSellerIdentityVersion } from "@/lib/validation/store-seller-identity";

function defaultUtcDateTimeLocal(): string {
  const now = new Date();
  now.setSeconds(0, 0);
  return now.toISOString().slice(0, 16);
}

export function StoreSellerIdentityForm({ currentReference }: { currentReference: string | null }) {
  const router = useRouter(), pending = useRef(false), command = useRef<{ signature: string; body: Record<string, unknown> } | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [status, setStatus] = useState("");
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [identityVersion, setIdentityVersion] = useState("");
  const [identityVersionTouched, setIdentityVersionTouched] = useState(false);
  const [legalNameDraft, setLegalNameDraft] = useState("");
  const [tradingNameDraft, setTradingNameDraft] = useState("");
  const [vatStatus, setVatStatus] = useState<"NOT_REGISTERED" | "REGISTERED">("NOT_REGISTERED");
  const [invoiceClassification, setInvoiceClassification] = useState<"RECEIPT" | "TAX_INVOICE">("RECEIPT");
  const [effectiveFromDefault] = useState(() => defaultUtcDateTimeLocal());
  const [evidenceReference, setEvidenceReference] = useState("");
  const [documentFile, setDocumentFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  function syncSuggestedIdentityVersion(nextTrading: string, nextLegal: string) {
    if (identityVersionTouched) return;
    const candidate = suggestSellerIdentityVersion(nextTrading || nextLegal);
    setIdentityVersion(candidate);
  }
  async function uploadEvidence() {
    if (!documentFile || uploading) return;
    setUploading(true); setError(""); setFieldErrors({}); setStatus("");
    try {
      const data = new FormData(); data.set("file", documentFile);
      const response = await fetch("/api/store/seller-identity/documents", { method: "POST", body: data });
      const reply = await response.json();
      if (!response.ok || !reply.document?.publicReference) { setError(reply.error ?? "Document upload could not be confirmed."); return; }
      setEvidenceReference(reply.document.publicReference);
      setStatus("Private document uploaded and linked automatically. Submit the seller details below to send it for review.");
    } catch { setError("Document upload could not be confirmed. Please retry."); }
    finally { setUploading(false); }
  }
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (pending.current) return; pending.current = true; setBusy(true); setError(""); setFieldErrors({}); setStatus("");
    const data = new FormData(event.currentTarget), value = (key: string) => String(data.get(key) ?? "").trim(), optional = (key: string) => value(key) || null;
    try {
      const version = optional("identityVersion");
      const fields = {
        expectedIdentityReference: currentReference,
        ...(version ? { identityVersion: version } : {}),
        legalName: value("legalName"),
        tradingName: optional("tradingName"),
        registrationReference: optional("registrationReference"),
        vatRegistrationStatus: value("vatRegistrationStatus"),
        vatNumber: optional("vatNumber"),
        countryCode: "ZA",
        termsReference: optional("termsReference"),
        invoiceClassification: value("invoiceClassification"),
        effectiveFrom: utcDateInputToIso(value("effectiveFrom")),
        effectiveUntil: value("effectiveUntil") ? utcDateInputToIso(value("effectiveUntil")) : null,
        sourceEvidenceReference: value("sourceEvidenceReference"),
        confirmSuppliedDetails: data.get("confirmSuppliedDetails") === "on",
      };
      const signature = JSON.stringify(fields);
      if (command.current?.signature !== signature) command.current = { signature, body: { ...fields, operationId: crypto.randomUUID() } };
      const response = await fetch("/api/store/seller-identity", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(command.current.body) });
      const reply = await response.json();
      if (!response.ok) {
        if (reply.fieldErrors && typeof reply.fieldErrors === "object") setFieldErrors(reply.fieldErrors as Record<string, string>);
        setError(reply.error ?? "Seller details could not be submitted.");
        return;
      }
      setStatus("Seller identity submitted for independent review."); router.refresh();
    } catch { setError("Submission could not be confirmed. Retry the same details to check this request."); }
    finally { pending.current = false; setBusy(false); }
  }
  return <form onSubmit={submit} aria-label="Seller legal identity submission" className="space-y-4">
    <p>Supply the seller details and supporting evidence for a separate administrator to review. Checkout requires an effective reviewed identity and approved commercial policies.</p>
    <div className="rounded-lg border border-[var(--kt-border)] bg-[var(--kt-surface-muted)] p-3 text-sm space-y-1.5">
      <p>An unregistered business or individual seller can submit details for review without a company registration number. Use the legal name of the owner when selling as an individual, and put the shop name (for example, Pammy Bakes) under Trading name. Registration and VAT references are optional when not registered. Required business permits or licences still apply where relevant.</p>
      <p>Acceptable supporting documents for unregistered sole proprietors include a South African ID / passport copy, proof of bank account or municipal utility bill, or a signed informal business confirmation.</p>
    </div>
    <fieldset className="space-y-3 rounded-lg border p-4" disabled={busy || uploading}>
      <legend className="font-bold">Supporting document</legend>
      <label htmlFor="seller-evidence-file">Verification file</label>
      <FileInput id="seller-evidence-file" accept="application/pdf,image/jpeg,image/png,image/webp" onChange={event => { setDocumentFile(event.target.files?.[0] ?? null); setEvidenceReference(""); setStatus(""); }} />
      <p className="text-sm">PDF, JPEG, PNG or WebP, up to 10 MB. The system generates your internal document reference automatically upon upload.</p>
      <Button type="button" disabled={!documentFile || uploading} onClick={uploadEvidence}>{uploading ? "Uploading document…" : "Upload supporting document"}</Button>
      {/^PMO-[a-f0-9-]{36}$/.test(evidenceReference) ? (
        <div className="rounded-md border border-emerald-300 bg-emerald-50 p-2 text-xs text-emerald-900">
          Verification document uploaded and linked automatically (<span className="font-mono">{evidenceReference}</span>).{" "}
          <a className="underline font-semibold" href={`/api/private-media/${encodeURIComponent(evidenceReference)}`}>Download uploaded document</a>
        </div>
      ) : null}
    </fieldset>
    <div className="grid gap-4 sm:grid-cols-2">
      <div><label htmlFor="seller-legal-name">Legal seller name</label><Input id="seller-legal-name" name="legalName" value={legalNameDraft} onChange={event => { const next = event.target.value; setLegalNameDraft(next); syncSuggestedIdentityVersion(tradingNameDraft, next); }} error={fieldErrors.legalName} required maxLength={240} helpText="For an individual seller, enter the legal name of the owner, not just the shop name." /></div>
      <label>Trading name (optional)<Input name="tradingName" value={tradingNameDraft} onChange={event => { const next = event.target.value; setTradingNameDraft(next); syncSuggestedIdentityVersion(next, legalNameDraft); }} error={fieldErrors.tradingName} maxLength={160} placeholder="Pammy Bakes" /></label>
      <div><label htmlFor="seller-registration-reference">Registration reference (optional)</label><Input id="seller-registration-reference" name="registrationReference" error={fieldErrors.registrationReference} maxLength={160} helpText="Leave blank if not formally registered. Do not invent a registration number." /></div>
      <div>
        <label htmlFor="seller-vat-status">VAT registration status</label>
        <select
          id="seller-vat-status"
          name="vatRegistrationStatus"
          required
          value={vatStatus}
          onChange={event => {
            const next = event.target.value as "NOT_REGISTERED" | "REGISTERED";
            setVatStatus(next);
            if (next === "NOT_REGISTERED") setInvoiceClassification("RECEIPT");
          }}
          className="min-h-11 w-full rounded border p-2"
        >
          <option value="NOT_REGISTERED">Not registered</option>
          <option value="REGISTERED">Registered</option>
        </select>
      </div>
      {vatStatus === "REGISTERED" ? (
        <label>VAT reference (only if registered)<Input name="vatNumber" error={fieldErrors.vatNumber} maxLength={160} required helpText="Enter your SARS VAT registration number." /></label>
      ) : (
        <input type="hidden" name="vatNumber" value="" />
      )}
      <div>
        <label htmlFor="seller-receipt-classification">Receipt classification</label>
        <select
          id="seller-receipt-classification"
          name="invoiceClassification"
          required
          value={invoiceClassification}
          onChange={event => setInvoiceClassification(event.target.value as "RECEIPT" | "TAX_INVOICE")}
          className="min-h-11 w-full rounded border p-2"
        >
          <option value="RECEIPT">Receipt</option>
          {vatStatus === "REGISTERED" ? <option value="TAX_INVOICE">Tax invoice</option> : null}
        </select>
      </div>
      <label>Terms reference (optional)<Input name="termsReference" error={fieldErrors.termsReference} maxLength={160} helpText="Leave blank if no terms reference applies." /></label>
      <p className="sm:col-span-2">Enter effective times in UTC (defaults to now). The review window uses these exact UTC times regardless of your device time zone.</p>
      <label>Effective from (UTC)<Input name="effectiveFrom" type="datetime-local" defaultValue={effectiveFromDefault} error={fieldErrors.effectiveFrom} required /></label>
      <label>Effective until (UTC, optional)<Input name="effectiveUntil" type="datetime-local" error={fieldErrors.effectiveUntil} /></label>
      <div className="sm:col-span-2">
        <label htmlFor="seller-evidence-reference">Supplied evidence reference</label>
        <Input id="seller-evidence-reference" name="sourceEvidenceReference" value={evidenceReference} onChange={event => setEvidenceReference(event.target.value)} readOnly error={fieldErrors.sourceEvidenceReference} required minLength={8} maxLength={240} placeholder="Assigned automatically after document upload" helpText="Automatically populated after uploading your supporting verification document above. Do not type your shop name here." />
      </div>
      <details open className="sm:col-span-2 rounded-lg border border-[var(--kt-border)] p-3 text-sm">
        <summary className="cursor-pointer font-semibold">Submission version reference (auto-generated unless specified)</summary>
        <div className="mt-2">
          <label>Identity version (optional reference, auto-generated if left blank)<Input name="identityVersion" value={identityVersion} onChange={event => { setIdentityVersionTouched(true); setIdentityVersion(event.target.value); }} error={fieldErrors.identityVersion} maxLength={80} pattern={String.raw`[A-Za-z0-9][A-Za-z0-9_.\-]*`} title="Use letters, numbers, underscores, periods or hyphens, without spaces. Example: PAMMY_BAKES_V1" placeholder="Auto-generated (e.g. PAMMY_BAKES_V1)" helpText="Example: PAMMY_BAKES_V1 — no spaces. Auto-suggested from your trading or legal name, or assigned automatically on the server." /></label>
        </div>
      </details>
    </div>
    <label className="flex items-start gap-2"><input name="confirmSuppliedDetails" type="checkbox" required />I confirm these are the supplied seller details and evidence for review.</label>
    {error ? <p role="alert">{error}</p> : null}<p role="status" aria-live="polite">{status}</p>
    <Button type="submit" disabled={busy || uploading}>{busy ? "Submitting seller details…" : "Submit seller identity"}</Button>
  </form>;
}
