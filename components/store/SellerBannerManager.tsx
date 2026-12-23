"use client";
import { scopeStoreHref } from "@/lib/client-platform/store-context-links";
import { useRef, useState } from "react";
import type { FormEvent } from "react";
import type { SellerBannerPlacement } from "@/lib/promotions/seller-storefront-banner.service";
type Banner = { reference: string; storeName: string; assetReference: string; artworkReady: boolean; altText: string; productReference: string|null; placement: SellerBannerPlacement; startsAt: string; endsAt: string; status: string; version: number; reviewReason: string|null };
const sast = (v: string) => new Date(v).toLocaleString("en-ZA", { timeZone: "Africa/Johannesburg", dateStyle: "medium", timeStyle: "short" });
const inputStyle = "block w-full rounded border px-3 py-2";
const buttonStyle = "rounded border px-3 py-2 font-medium";
export function SellerBannerManager({ initial, admin = false, canReview = false, products = [], storeId }: { storeId?: string; initial: Banner[]; admin?: boolean; canReview?: boolean; products?: { productPublicReference: string; title: string }[] }) {
  const [rows, setRows] = useState(initial), [asset, setAsset] = useState(""), [alt, setAlt] = useState(""), [product, setProduct] = useState(""), [placement, setPlacement] = useState<SellerBannerPlacement>("STOREFRONT_HEADER"), [start, setStart] = useState(""), [end, setEnd] = useState(""), [reason, setReason] = useState<Record<string,string>>({}), [busy, setBusy] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState("");
  const submitOperation = useRef<string|null>(null);
  const base = admin ? "/api/admin/store-banners" : scopeStoreHref("/api/store/banners", storeId);
  const preview = (ref: string) => base + (base.includes("?") ? "&" : "?") + "assetReference=" + encodeURIComponent(ref);
  function replace(row: Banner) { setRows(old => [row, ...old.filter(x => x.reference !== row.reference)]); }
  async function request(method: string, body: unknown) {
    const r = await fetch(base, { method, headers: {"Content-Type":"application/json"}, body: JSON.stringify(body) }); const json = await r.json();
    if (!r.ok) throw Error(json.error || "Request could not be completed.");
    return json as Banner;
  }
  async function upload(file?: File) {
    if (!file) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const form = new FormData(); form.append("file", file); form.append("purpose", "STORE_PROMOTIONAL_BANNER");
      const r = await fetch(base, { method: "POST", headers: {"x-catalog-operation-id": crypto.randomUUID()}, body: form }); const json = await r.json();
      if (!r.ok || !json.asset?.publicReference || json.asset.status !== "READY") throw Error(json.error || "Artwork could not be verified.");
      setAsset(json.asset.publicReference); submitOperation.current = null;
    } catch(e) { setError(e instanceof Error ? e.message : "Upload failed."); }
    finally { setBusy(false); }
  }
  async function submit(e: FormEvent) {
    e.preventDefault(); if (!asset || busy) return; setBusy(true); setError(""); setNotice("");
    try {
      submitOperation.current ??= crypto.randomUUID();
      const row = await request("POST", { operationId: submitOperation.current, assetReference: asset, altText: alt, productReference: product || null, placement, startsAt: new Date(start + "+02:00").toISOString(), endsAt: new Date(end + "+02:00").toISOString() });
      replace(row); setAsset(""); setAlt(""); setProduct(""); setPlacement("STOREFRONT_HEADER"); setStart(""); setEnd(""); submitOperation.current = null; setNotice("Artwork submitted for independent review.");
    } catch(e) { setError(e instanceof Error ? e.message : "Submission failed."); }
    finally {setBusy(false);}
  }
  async function action(row: Banner, action: string) {
    setBusy(true); setError(""); setNotice("");
    try { replace(await request(admin ? "POST" : "PATCH", {reference: row.reference, expectedVersion: row.version, action, ...(admin ? { reason: reason[row.reference] ?? "" } : {})})); setNotice("Banner status updated."); }
    catch(e) { setError(e instanceof Error ? e.message : "Status change failed."); } finally { setBusy(false); }
  }
  return <div className="space-y-5">
    {!admin && <form onSubmit={submit} className="space-y-4">
      <p>Upload artwork and choose where it appears on your own storefront. This is free storefront content, not a paid campaign. Approval is required before activation.</p>
      <label>Artwork (JPEG, PNG or WebP)<input className={inputStyle} type="file" accept="image/jpeg,image/png,image/webp" disabled={busy} onChange={e => upload(e.target.files?.[0])}/></label>
      {asset && <div className="space-y-2">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={preview(asset)} alt="Selected artwork preview" className="max-h-64 w-auto rounded border"/>
        <label>Accessible image description<input className={inputStyle} required minLength={5} maxLength={250} value={alt} onChange={e=>{setAlt(e.target.value);submitOperation.current=null;}}/></label>
        <label>Display placement<select className={inputStyle} value={placement} onChange={e=>{setPlacement(e.target.value as SellerBannerPlacement);submitOperation.current=null;}}><option value="STOREFRONT_HEADER">Before store catalogue</option><option value="AFTER_CATALOG">After store catalogue</option></select></label>
        <label>Destination<select className={inputStyle} value={product} onChange={e=>{setProduct(e.target.value);submitOperation.current=null;}}><option value="">Your storefront</option>{products.map(p=><option key={p.productPublicReference} value={p.productPublicReference}>{p.title}</option>)}</select></label>
        <div className="grid gap-3 sm:grid-cols-2">
          <label>Display starts (SAST)<input className={inputStyle} type="datetime-local" required value={start} onChange={e=>{setStart(e.target.value);submitOperation.current=null;}}/></label>
          <label>Display ends (SAST)<input className={inputStyle} type="datetime-local" required value={end} onChange={e=>{setEnd(e.target.value);submitOperation.current=null;}}/></label>
        </div>
        <button className={buttonStyle} disabled={busy}>Submit for review</button>
      </div>}
    </form>}
    {error && <p role="alert" className="text-red-700">{error}</p>}{notice && <p role="status">{notice}</p>}
    {rows.length === 0 ? <p>No banners have been submitted.</p> : rows.map(row => <article key={row.reference} className="space-y-2 rounded border p-4">
      <h3 className="font-semibold">{admin ? row.storeName + " — " : ""}{row.altText}</h3>
      {row.artworkReady && <>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={preview(row.assetReference)} alt={row.altText} className="max-h-48 w-auto rounded border" loading="lazy"/>
      </>}
      <p>{row.status} · {sast(row.startsAt)} – {sast(row.endsAt)} SAST</p>
      <p>Placement: {row.placement === "AFTER_CATALOG" ? "After store catalogue" : "Before store catalogue"}</p>
      <p>Destination: {row.productReference ? "Store product " + row.productReference : "Storefront"}</p>{row.reviewReason && <p>Review: {row.reviewReason}</p>}
      {admin && canReview && ["SUBMITTED","APPROVED","ACTIVE","PAUSED"].includes(row.status) && <div className="space-y-2">
        <label>Review reason<input className={inputStyle} value={reason[row.reference] ?? ""} onChange={e => setReason(prev=>({...prev,[row.reference]:e.target.value}))} maxLength={1000}/></label>
        {row.status === "SUBMITTED" && ["APPROVE","REJECT"].map(a=><button type="button" key={a} className={buttonStyle} disabled={busy || (reason[row.reference]?.trim().length ?? 0)<3} onClick={()=>action(row,a)}>{a === "APPROVE" ? "Approve" : "Reject"}</button>)}
        <button type="button" className={buttonStyle} disabled={busy || (reason[row.reference]?.trim().length ?? 0)<3} onClick={()=>action(row,"WITHDRAW")}>Withdraw</button>
      </div>}
      {!admin && <div className="flex flex-wrap gap-2">
        {["APPROVED","PAUSED"].includes(row.status) && <button type="button" className={buttonStyle} disabled={busy} onClick={()=>action(row,"ACTIVATE")}>Activate / schedule</button>}
        {row.status === "ACTIVE" && <button type="button" className={buttonStyle} disabled={busy} onClick={()=>action(row,"PAUSE")}>Pause</button>}
        {!["WITHDRAWN","EXPIRED"].includes(row.status) && <button type="button" className={buttonStyle} disabled={busy} onClick={()=>action(row,"WITHDRAW")}>Withdraw</button>}
      </div>}
    </article>)}
  </div>;
}
