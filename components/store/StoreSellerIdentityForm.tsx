"use client";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { FileInput } from "@/components/ui/FileInput";
import { Input } from "@/components/ui/Input";
import { utcDateInputToIso } from "@/lib/utils/utc-date-input";
import { suggestSellerIdentityVersion } from "@/lib/validation/store-seller-identity";

function utcMinute(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 16);
}

type PreviousSeller = Pick<import("@/lib/validation/store-seller-identity").SellerIdentityProposalInput,
  "legalName" | "tradingName" | "registrationReference" | "vatRegistrationStatus" | "vatNumber" | "invoiceClassification" | "termsReference">;

export function StoreSellerIdentityForm({ currentReference, approvedStart, existingEvidence = [], storeId, previous, storeName }: { approvedStart?: string; previous?: PreviousSeller; storeName?: string; storeId?: string; currentReference: string | null; existingEvidence?: readonly { publicReference: string; uploadedAt: string }[] }) {
  const router = useRouter(), pending = useRef(false), command = useRef<{ signature: string; body: Record<string, unknown> } | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [status, setStatus] = useState("");
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [identityVersion, setIdentityVersion] = useState("");
  const [legalNameDraft, setLegalNameDraft] = useState(previous?.legalName ?? "");
  const [tradingNameDraft, setTradingNameDraft] = useState(previous ? previous.tradingName ?? "" : storeName ?? "");
  const [vatStatus, setVatStatus] = useState<"NOT_REGISTERED" | "REGISTERED">(previous?.vatRegistrationStatus ?? "NOT_REGISTERED");
  const [invoiceClassification, setInvoiceClassification] = useState<"RECEIPT" | "TAX_INVOICE">(previous?.invoiceClassification ?? "RECEIPT");
  const earliestStart = approvedStart ? utcMinute(Date.parse(approvedStart) + 60_000) : undefined;
  const [effectiveFromDefault] = useState(() => {
    const today = utcMinute(Date.now());
    return earliestStart && earliestStart > today ? earliestStart : today;
  });
  const [evidenceReference, setEvidenceReference] = useState("");
  const [availableEvidence, setAvailableEvidence] = useState(() => [...existingEvidence]);
  const fileInput = useRef<HTMLInputElement>(null);
  const [documentFile, setDocumentFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  // A placeholder is an example, not a submitted version. The server
  // allocates the next unused version when the owner leaves this field empty.
  const suggestedVersion = suggestSellerIdentityVersion(tradingNameDraft || legalNameDraft) || "PAMMY_BAKES_V1";
  async function uploadEvidence(submitting = false) {
    if (!documentFile || uploading || (!submitting && pending.current)) return;
    setUploading(true); setError(""); setFieldErrors({}); setStatus("");
    try {
      const data = new FormData(); data.set("file", documentFile);
      const response = await fetch(storeId ? `/api/store/seller-identity/documents?storeId=${encodeURIComponent(storeId)}` : "/api/store/seller-identity/documents", { method: "POST", body: data, signal: AbortSignal.timeout(90_000) });
      const reply = await response.json();
      if (!response.ok || !/^PMO-[0-9a-f-]{36}$/i.test(reply.document?.publicReference ?? "")) { setError(reply.error ?? "Document upload could not be confirmed."); return; }
      const reference = String(reply.document.publicReference);
      setAvailableEvidence(current => [{ publicReference: reference, uploadedAt: new Date().toISOString() }, ...current.filter(doc => doc.publicReference !== reference)]);
      setEvidenceReference(reference);
      setDocumentFile(null);
      if (fileInput.current) fileInput.current.value = "";
      setStatus(submitting ? "Document linked. Sending seller details…" : "Private document uploaded and linked automatically. Submit the seller details below to send it for review.");
      return reference;
    } catch { setError("Document upload could not be confirmed. Please retry."); }
    finally { setUploading(false); }
  }
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (pending.current || uploading || (!evidenceReference && !documentFile)) return; pending.current = true; setBusy(true); setError(""); setFieldErrors({}); setStatus("");
    try {
      const data = new FormData(event.currentTarget), value = (key: string) => String(data.get(key) ?? "").trim(), optional = (key: string) => value(key) || null;
      const effectiveFrom = utcDateInputToIso(value("effectiveFrom"));
      const effectiveUntil = value("effectiveUntil") ? utcDateInputToIso(value("effectiveUntil")) : null;
      if (effectiveUntil && !command.current && (effectiveUntil <= effectiveFrom || Date.parse(effectiveUntil) <= Date.now())) {
        const message = "Choose an end date after both the start time and today’s current time, or leave it blank.";
        setFieldErrors({ effectiveUntil: message });
        setError(message);
        return;
      }
      const linked = evidenceReference || await uploadEvidence(true);
      if (!linked) return;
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
        effectiveFrom, effectiveUntil,
        sourceEvidenceReference: linked,
        confirmSuppliedDetails: data.get("confirmSuppliedDetails") === "on",
      };
      const signature = JSON.stringify(fields);
      if (command.current?.signature !== signature) command.current = { signature, body: { ...fields, operationId: crypto.randomUUID() } };
      const response = await fetch(storeId ? `/api/store/seller-identity?storeId=${encodeURIComponent(storeId)}` : "/api/store/seller-identity", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(command.current.body), signal: AbortSignal.timeout(25_000) });
      const reply = await response.json();
      if (!response.ok) {
        if (reply.fieldErrors && typeof reply.fieldErrors === "object") setFieldErrors(reply.fieldErrors as Record<string, string>);
        if (reply.code === "SELLER_WINDOW_EXPIRED") setFieldErrors({ effectiveUntil: reply.error });
        if (reply.code === "SELLER_START_TOO_EARLY") setFieldErrors({ effectiveFrom: reply.error });
        if (reply.code === "SELLER_VERSION_ALREADY_USED") setFieldErrors({ identityVersion: reply.error });
        setStatus("");
        setError(reply.error ?? "Seller details could not be submitted.");
        return;
      }
      // A retry can arrive after an administrator has already decided.
      // Only acknowledge the matching store, operation and uploaded document.
      const saved = reply.proposal;
      if (!saved?.reference || (storeId && saved.storeId !== storeId) ||
          saved.input?.operationId !== command.current.body.operationId ||
          saved.input?.sourceEvidenceReference !== linked) {
        throw new Error("Seller submission was not confirmed.");
      }
      if (saved.status === "PENDING_REVIEW") setStatus("Seller identity submitted for independent review.");
      else if (saved.status === "APPROVED") setStatus("Seller identity approved for its effective dates.");
      else if (saved.status === "REJECTED") setStatus("The administrator rejected this submission. Review the feedback below before submitting a correction.");
      else throw new Error("Unrecognised seller decision.");
      router.refresh();
    } catch { setStatus(""); setError("Submission could not be confirmed. Retry the same details to check this request."); }
    finally { pending.current = false; setBusy(false); }
  }
  return <form onSubmit={submit} aria-label="Seller legal identity submission" className="space-y-4">
    <p>{previous ? "Check the details copied from your last submission. Choose a current document and confirm again." : "Choose a supporting document and confirm the seller details."}</p>
    <details className="text-sm space-y-2"><summary className="cursor-pointer font-semibold">Selling as an individual or unregistered business?</summary>
      <p>An unregistered business or individual seller can submit details for review without a company registration number. Use the legal name of the owner when selling as an individual, and put the shop name (for example, Pammy Bakes) under Trading name. Registration and VAT references are optional when not registered. Required business permits or licences still apply where relevant.</p>
      <p>Acceptable supporting documents for unregistered sole proprietors include a South African ID / passport copy, proof of bank account or municipal utility bill, or a signed informal business confirmation.</p>
    </details>
    <fieldset className="space-y-3 rounded-lg border p-4" disabled={busy || uploading}>
      <legend className="font-bold">1. Supporting document</legend>
      {availableEvidence.length > 0 && <div className="space-y-1">
        <label htmlFor="seller-existing-evidence">Use a previously uploaded verification document</label>
        <select id="seller-existing-evidence" className="min-h-11 w-full rounded border p-2" value={evidenceReference} onChange={event => {
          if (fileInput.current) fileInput.current.value = "";
          setEvidenceReference(event.target.value); setDocumentFile(null); setError(""); setFieldErrors({}); setStatus(event.target.value ? "Existing private document selected for this submission." : "");
        }}>
          <option value="">Select a document or upload a new one</option>
          {availableEvidence.map(doc => <option key={doc.publicReference} value={doc.publicReference}>{doc.uploadedAt.slice(0, 10)} · Document {doc.publicReference.slice(-8)}</option>)}
        </select>
        <p className="text-xs">Only your store’s available verification documents are listed. Choose the correct current evidence; a new review is still required.</p>
      </div>}

      <label htmlFor="seller-evidence-file">Verification file</label>
      <FileInput ref={fileInput} id="seller-evidence-file" accept="application/pdf,image/jpeg,image/png,image/webp" onChange={event => { setDocumentFile(event.target.files?.[0] ?? null); setEvidenceReference(""); setError(""); setFieldErrors({}); setStatus(""); }} />
      <p className="text-sm">PDF, JPEG, PNG or WebP, up to 10 MB. Your document is linked automatically after upload.</p>
      <Button type="button" disabled={!documentFile || uploading} onClick={() => void uploadEvidence()}>{uploading ? "Uploading document…" : "Upload supporting document"}</Button>
      {/^PMO-[a-f0-9-]{36}$/.test(evidenceReference) ? (
        <div className="rounded-md border border-emerald-300 bg-emerald-50 p-2 text-xs text-emerald-900">
          Document linked.{" "}
          <a className="underline font-semibold" href={`/api/private-media/${encodeURIComponent(evidenceReference)}`}>Download uploaded document</a>
        </div>
      ) : null}
    </fieldset>
    <p className="text-sm">{earliestStart ? "The next version starts at " + effectiveFromDefault.replace("T", " ") + " UTC if approved. Adjust this under Optional dates, terms and references." : "The start date defaults to today."} Your document and version references are filled in automatically.</p>
    <fieldset disabled={busy} className="grid min-w-0 gap-4 sm:grid-cols-2">
      <legend className="font-bold">2. Seller details</legend>
      <div><label htmlFor="seller-legal-name">Legal seller name</label><Input id="seller-legal-name" name="legalName" minLength={2} value={legalNameDraft} onChange={event => setLegalNameDraft(event.target.value)} error={fieldErrors.legalName} required maxLength={240} helpText="For an individual seller, enter the legal name of the owner, not just the shop name." /></div>
      <label>Trading name (optional)<Input name="tradingName" value={tradingNameDraft} onChange={event => setTradingNameDraft(event.target.value)} error={fieldErrors.tradingName} maxLength={160} placeholder="Pammy Bakes" /></label>
      <div><label htmlFor="seller-registration-reference">Registration reference (optional)</label><Input id="seller-registration-reference" name="registrationReference" defaultValue={previous?.registrationReference ?? ""} error={fieldErrors.registrationReference} maxLength={160} helpText="Leave blank if not formally registered. Do not invent a registration number." /></div>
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
        <label>VAT reference (only if registered)<Input name="vatNumber" defaultValue={previous?.vatNumber ?? ""} error={fieldErrors.vatNumber} maxLength={160} required helpText="Enter your SARS VAT registration number." /></label>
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
      <details className="sm:col-span-2 space-y-3" open={Boolean(earliestStart || fieldErrors.termsReference || fieldErrors.effectiveFrom || fieldErrors.effectiveUntil || fieldErrors.identityVersion || fieldErrors.sourceEvidenceReference)}>
        <summary className="cursor-pointer font-semibold">Optional dates, terms and references</summary>
      <label>Terms reference (optional)<Input name="termsReference" defaultValue={previous?.termsReference ?? ""} error={fieldErrors.termsReference} maxLength={160} helpText="Leave blank if no terms reference applies." /></label>
      <p className="sm:col-span-2">Dates use UTC. Leave the end date blank for an ongoing business.</p>
      <label>Effective from (UTC)<Input name="effectiveFrom" type="datetime-local" min={earliestStart} defaultValue={effectiveFromDefault} error={fieldErrors.effectiveFrom} required /></label>
      <label>Effective until (UTC, optional)<Input name="effectiveUntil" type="datetime-local" error={fieldErrors.effectiveUntil} /></label>
      <div className="sm:col-span-2">
        <label htmlFor="seller-evidence-reference">Supplied evidence reference</label>
        <Input id="seller-evidence-reference" name="sourceEvidenceReference" value={evidenceReference} onChange={event => setEvidenceReference(event.target.value)} readOnly error={fieldErrors.sourceEvidenceReference} required minLength={8} maxLength={240} placeholder="Assigned automatically after document upload" helpText="Automatically populated after uploading or selecting your supporting verification document above. Do not type your shop name here." />
      </div>

        <div className="mt-2">
          <label>Identity version (optional reference, auto-generated if left blank)<Input name="identityVersion" value={identityVersion} onChange={event => setIdentityVersion(event.target.value)} error={fieldErrors.identityVersion} maxLength={80} pattern={String.raw`[A-Za-z0-9][A-Za-z0-9_.\-]*`} title="Use letters, numbers, underscores, periods or hyphens, without spaces. Example: PAMMY_BAKES_V1" placeholder={`Auto-generated (e.g. ${suggestedVersion})`} helpText="Leave blank to always get a new, unused version, including when correcting a previous submission. Enter a reference only if you need to specify one yourself." /></label>
        </div>
      </details>
    </fieldset>
    <label className="flex items-start gap-2"><input disabled={busy} name="confirmSuppliedDetails" type="checkbox" required />I confirm these are the supplied seller details and evidence for review.</label>
    {error ? <p role="alert">{error}</p> : null}<p role="status" aria-live="polite">{status}</p>
    {!evidenceReference && <p className="text-sm">{documentFile ? "The selected document will upload when you submit." : "Select an existing document or upload a verification file above to enable submission."}</p>}
    <Button type="submit" disabled={busy || uploading || (!evidenceReference && !documentFile)}>{busy ? (uploading ? "Uploading document…" : "Submitting seller details…") : documentFile ? "Upload and submit seller identity" : "Submit seller identity"}</Button>
  </form>;
}
