"use client";

import { currentStoreScopedHref } from "@/lib/client-platform/store-context-links";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Label } from "@/components/ui/Label";
import { Textarea } from "@/components/ui/Textarea";

type Product = { publicReference: string; version: number; title: string; description: string | null };
type DraftOffer = { publicReference: string; version: number; priceReference: string; sku: string; price: string };
export function StoreCatalogProductActions({ product, canManage, canSubmit, managedStoreId, offers = [] }: { offers?: DraftOffer[]; product: Product; canManage: boolean; canSubmit: boolean; managedStoreId?: string }) {
  const router = useRouter();
  const [title, setTitle] = useState(product.title);
  const [description, setDescription] = useState(product.description ?? "");
  const [busy, setBusy] = useState<"save" | "submit" | "listing" | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const inFlight = useRef(false);
  const operation = useRef<{ facts: string; id: string } | null>(null);
  const errorSummary = useRef<HTMLDivElement>(null);
  const changed = title.trim() !== product.title || (description.trim() || null) !== product.description;

  function reportError(text: string) { setError(text); errorSummary.current?.focus(); }
  async function command(action: "save" | "submit" | "listing") {
    if (inFlight.current || (action === "save" && !canManage) || (action !== "save" && (managedStoreId || !canSubmit || changed)) || (action === "listing" && !offers.length)) return;
    const data = action === "save" ? { version: product.version, title: title.trim(), description: description.trim() || null } : {
      version: product.version,
      ...(action === "listing" ? { offers: offers.map(({ publicReference, version, priceReference }) => ({ publicReference, version, priceReference })) } : {}),
    };
    if (action === "save" && (title.trim().length < 3 || title.trim().length > 180 || /<\/?[a-z][^>]*>/i.test(title + description))) { reportError("Use a product title of 3–180 characters and plain text without HTML."); return; }
    const facts = JSON.stringify([managedStoreId, product.publicReference, action, data]);
    if (operation.current?.facts !== facts) operation.current = { facts, id: crypto.randomUUID() };
    inFlight.current = true; setBusy(action); setError(""); setMessage(action === "save" ? "Saving product changes…" : action === "listing" ? "Submitting product and offers together…" : "Submitting the product for review…");
    try {
      const payload = { ...data, operationId: operation.current.id };
      const endpoint = managedStoreId ? "/api/admin/super-admin/commerce"
        : currentStoreScopedHref(`/api/store/catalog/products/${product.publicReference}${action !== "save" ? "/submit" : ""}`);
      const response = await fetch(endpoint, {
        method: action === "save" && !managedStoreId ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(managedStoreId ? {
          action: "UPDATE_PRODUCT_TEXT",
          data: { ...payload, storeId: managedStoreId, publicReference: product.publicReference },
        } : payload),
      });
      const body = await response.json().catch(() => null) as { error?: string; product?: { publicReference?: string; version?: number; status?: string } } | null;
      if (!response.ok) { reportError(body?.error ?? (response.status === 403 ? "Your product access is unavailable. Contact the business owner." : "The product could not be updated. Refresh the record and review it before retrying.")); setMessage(""); return; }
      if (!body?.product || body.product.publicReference !== product.publicReference || !Number.isSafeInteger(body.product.version) || typeof body.product.status !== "string") throw new Error("Unconfirmed product response");
      if (action === "listing" && body.product.status === "SUBMITTED") setMessage("Product and offers submitted for review.");
      else setMessage(`Product confirmed as ${body.product.status.toLowerCase().replaceAll("_", " ")}.`);
      router.refresh();
    } catch {
      reportError("The product result could not be confirmed. Keep the same values and retry to recover the original operation."); setMessage("");
    } finally { inFlight.current = false; setBusy(null); }
  }

  return <div className="space-y-5" aria-busy={busy !== null}>
    <div ref={errorSummary} id="catalog-product-action-errors" tabIndex={-1} className="scroll-mt-24">
      {error ? <p role="alert" className="rounded-lg border border-red-300 bg-red-50 p-4 text-red-900">{error}</p> : null}
    </div>
    {canManage ? <form className="space-y-4" onSubmit={event => { event.preventDefault(); void command("save"); }}>
      <div><Label htmlFor="product-edit-title">Product title</Label><Input id="product-edit-title" required minLength={3} maxLength={180} disabled={busy !== null} value={title} onChange={event => { setTitle(event.target.value); setError(""); setMessage(""); }} /></div>
      <div><Label htmlFor="product-edit-description">Description</Label><Textarea id="product-edit-description" maxLength={10_000} disabled={busy !== null} value={description} onChange={event => { setDescription(event.target.value); setError(""); setMessage(""); }} /></div>
      <Button type="submit" loading={busy === "save"} disabled={busy !== null}>Save product changes</Button>
    </form> : null}
    {canSubmit && !managedStoreId ? <div className="space-y-3">
      <p id="product-submit-help" className="text-sm text-[var(--eo-text-secondary)]">{changed ? "Save your product changes before submitting for review." : "Submit this saved product and its attached images for catalog review."}</p>
      {offers.length > 0 && <div className="space-y-3">
        <ul className="divide-y divide-[var(--eo-border)]">
          {offers.map(offer => <li key={offer.publicReference} className="flex justify-between gap-4 py-2">
            <span className="break-all">{offer.sku}</span>
            <span className="whitespace-nowrap tabular-nums">{offer.price}</span>
          </li>)}
        </ul>
        <p id="listing-submit-help" className="text-sm">Send the saved product, photos and listed offer{offers.length === 1 ? "" : "s"} together. KT Couriers reviews them before publication.</p>
        <Button type="button" loading={busy === "listing"} disabled={busy !== null || changed} aria-describedby="product-submit-help listing-submit-help" onClick={() => void command("listing")}>
          Submit product and {offers.length === 1 ? "offer" : `${offers.length} offers`} for review
        </Button>
      </div>}
      {offers.length > 0 && <p className="text-sm">To leave the offers in draft, send just the product below.</p>}
      <Button type="button" variant="secondary" loading={busy === "submit"} disabled={busy !== null || changed} aria-describedby="product-submit-help" onClick={() => void command("submit")}>Submit product for review</Button>
    </div> : null}
    <p role="status">{message}</p>
  </div>;
}
