"use client";
import Link from "next/link";
import { useState } from "react";
import { useRouter } from "next/navigation";
import type { ModuleCommercialPolicy } from "@/lib/commercial/module-price-policy";
import { Button } from "@/components/ui/Button";
type Module = { id:string; code:string; displayName:string; kind:string; enabled:boolean; publicEnabled:boolean; storeOnboardingEnabled:boolean; updatedAt:string; commercialPolicy:ModuleCommercialPolicy|null; hasInvalidPricing?:boolean };
type Category = { id:string; path:string; businessModuleId:string|null; version:number };
type Surcharge = { stableKey:string;versionNumber:number;enabled:boolean;calculationType:string;value:string;moduleId:string;serviceKey:string|null;regionId:string|null;customerMessage:string };
export function BusinessModuleManager({modules,categories,surcharges,services,regions}:{modules:Module[];categories:Category[];surcharges:Surcharge[];services:{stableKey:string;displayName:string}[];regions:{id:string;name:string}[]}){
  const router=useRouter();
  const [message,setMessage]=useState("");
  const [busy,setBusy]=useState(false);
  async function save(payload:object){
    setBusy(true);setMessage("");
    try{const res=await fetch("/api/admin/business-modules",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});const json=await res.json();if(!res.ok)throw new Error(json.error);setMessage("Configuration saved. Existing committed orders retain their original terms.");router.refresh();}catch(e){setMessage(e instanceof Error?e.message:"Unable to save.");}finally{setBusy(false);}
  }
  return <div className="space-y-5"><p>Define modules and explicitly map marketplace categories or courier services. No category is inferred from names. Changes affect future quotes and checkout readiness; disabling a module does not cancel existing orders.</p>
    {message&&<p role="status">{message}</p>}
    {[null,...modules].map(module=><form key={module ? module.id + ":" + module.updatedAt : "new"} className="space-y-2 rounded border p-4" onSubmit={e=>{
      e.preventDefault();
      const f=new FormData(e.currentTarget);
      const pricing = f.has("pricing");
      const rate = f.get("commission");
      const orderLimit = f.get("maximumCodOrder");
      const commercialPolicy = pricing || rate || orderLimit ? {
        ...(orderLimit ? { maximumCodOrderZar: orderLimit } : {}),
        additionalPerKmZar: pricing && f.get("perKm") || null,
        minimumDeliveryFeeZar: pricing && f.get("minimum") || null,
        maximumDeliveryFeeZar: pricing && f.get("maximum") || null,
        message: pricing ? f.get("feeMessage") : "Module distance fee",
        ...(rate ? { sellerCommissionBps: Math.round(Number(rate) * 100) } : {}),
      } : null;
      void save({action:"SAVE",...(module?{id:module.id,expectedUpdatedAt:module.updatedAt}:{}),code:String(f.get("code")).toUpperCase(),displayName:f.get("name"),kind:module?.kind??f.get("kind"),enabled:f.has("enabled"),publicEnabled:f.has("publicEnabled"),storeOnboardingEnabled:f.has("onboarding"),commercialPolicy,reason:f.get("reason")});
    }}>
      <h3 className="font-semibold">{module?.displayName??"Create module (disabled until configured)"}</h3>
      <label className="block">Stable code<input name="code" className="block w-full rounded border p-2" required readOnly={!!module} defaultValue={module?.code} pattern="[A-Z][A-Z0-9_]{2,40}"/></label>
      <label className="block">Display name<input name="name" className="block w-full rounded border p-2" required defaultValue={module?.displayName} maxLength={100}/></label>
      <label className="block">Kind<select name="kind" disabled={!!module} defaultValue={module?.kind??"MARKETPLACE"} className="block w-full rounded border p-2"><option>MARKETPLACE</option><option>COURIER</option><option>HYBRID</option></select></label>
      <label className="block"><input type="checkbox" name="enabled" defaultChecked={module?.enabled}/> Enable new commercial activity</label>
      <label className="block"><input type="checkbox" name="publicEnabled" defaultChecked={module?.publicEnabled}/> Public availability</label>
      <label className="block"><input type="checkbox" name="onboarding" defaultChecked={module?.storeOnboardingEnabled}/> Permit seller onboarding</label>
      {module?.hasInvalidPricing&&<p role="alert">Existing pricing requires review. Correct the values before saving.</p>}
      <div>
        <label className="block">Maximum order total for cash on delivery (R)
          <input name="maximumCodOrder" type="number" min="0" max="99999999.99" step="0.01"
            defaultValue={module?.commercialPolicy?.maximumCodOrderZar ?? ""} className="block w-full rounded border p-2"/>
        </label>
        <p className="text-sm">This limit applies to the full order before the deposit. Enter zero to turn off cash for this module. Leave blank to use the approved payment policy alone. The cash portion and driver limits still apply.</p>
      </div>
      {module?.kind !== "COURIER" && <div>
        <label className="block">Seller commission for new agreements (%)
          <input name="commission" type="number" min="8" max="10" step="0.01"
            defaultValue={module?.commercialPolicy?.sellerCommissionBps ? module.commercialPolicy.sellerCommissionBps / 100 : ""}
            className="block w-full rounded border p-2"/>
        </label>
        <p className="text-sm">Optional for marketplace and hybrid modules. Use this rate in <Link className="underline" href="/admin/commission-plans">Commission plans</Link> to draft a store agreement. Changing this value leaves active agreements unchanged.</p>
      </div>}
      <fieldset className="space-y-2 rounded border p-3"><legend>Module delivery pricing</legend>
        <p className="text-sm">Optional approved amount in addition to the service or matrix tariff; the floor and maximum apply before VAT. Above the maximum, customers must request a reviewed quote, not receive an undisclosed discount.</p>
        <label className="block"><input type="checkbox" name="pricing" defaultChecked={!!(module?.commercialPolicy?.additionalPerKmZar || module?.commercialPolicy?.minimumDeliveryFeeZar || module?.commercialPolicy?.maximumDeliveryFeeZar)}/> Apply module pricing</label>
        <label className="block">Additional rand per kilometre<input name="perKm" type="number" min="0" step="0.01" defaultValue={module?.commercialPolicy?.additionalPerKmZar??""} className="block w-full rounded border p-2"/></label>
        <label className="block">Minimum delivery fee (R)<input name="minimum" type="number" min="0" step="0.01" defaultValue={module?.commercialPolicy?.minimumDeliveryFeeZar??""} className="block w-full rounded border p-2"/></label>
        <label className="block">Maximum permitted delivery quote (R)<input name="maximum" type="number" min="0" step="0.01" defaultValue={module?.commercialPolicy?.maximumDeliveryFeeZar??""} className="block w-full rounded border p-2"/></label>
        <label className="block">Customer-visible distance fee description<input name="feeMessage" minLength={3} maxLength={160} defaultValue={module?.commercialPolicy?.message??"Module distance fee"} className="block w-full rounded border p-2"/></label>
      </fieldset>
      <label className="block">Change reason<input name="reason" className="block w-full rounded border p-2" required minLength={10} maxLength={300}/></label>
      <Button type="submit" disabled={busy}>{module?"Save changes":"Create module"}</Button>
    </form>)}
    <h3 className="font-semibold">Marketplace category assignments</h3>
    {categories.map(c=><form key={c.id+":"+c.version} className="space-y-2 rounded border p-3" onSubmit={e=>{e.preventDefault();const f=new FormData(e.currentTarget);void save({action:"MAP_CATEGORY",categoryId:c.id,expectedVersion:c.version,moduleId:f.get("module")||null,reason:f.get("reason")});}}><label className="block">{c.path}<select name="module" defaultValue={c.businessModuleId??""} className="block w-full rounded border p-2"><option value="">General / unmapped</option>{modules.filter(m=>m.kind!=="COURIER").map(m=><option key={m.id} value={m.id}>{m.displayName}</option>)}</select></label><label>Change reason<input name="reason" className="block w-full rounded border p-2" required minLength={10} maxLength={300}/></label><Button disabled={busy} type="submit">Save mapping</Button></form>)}
    <h3 className="font-semibold">Versioned module surcharges</h3><p className="text-sm">Only configure approved amounts. A percent is a fraction (0.10 = 10%). Fixed charges are in rand. Changes affect new quotes; an explicit disabled version retires that fee. Charges apply in addition to the approved base tariff.</p>
    {[null,...surcharges].map(s=><form key={s?s.stableKey+":"+s.versionNumber:"new-surcharge"} className="space-y-2 rounded border p-3" onSubmit={e=>{e.preventDefault();const f=new FormData(e.currentTarget);void save({action:"SAVE_SURCHARGE",stableKey:String(f.get("stableKey")).toUpperCase(),expectedVersion:s?.versionNumber??0,moduleId:s?.moduleId??f.get("moduleId"),serviceKey:f.get("serviceKey")||null,regionId:f.get("regionId")||null,calculationType:f.get("calculationType"),value:f.get("value"),enabled:f.has("enabled"),customerMessage:f.get("customerMessage"),reason:f.get("reason")});}}>
      <label className="block">Fee code<input name="stableKey" defaultValue={s?.stableKey} readOnly={!!s} required pattern="[A-Z][A-Z0-9_]{2,60}" className="block w-full rounded border p-2"/></label>
      <label className="block">Module<select name="moduleId" disabled={!!s} required defaultValue={s?.moduleId??""} className="block w-full rounded border p-2"><option value="">Choose module</option>{modules.map(m=><option key={m.id} value={m.id}>{m.displayName}</option>)}</select></label>
      <label className="block">Service<select name="serviceKey" defaultValue={s?.serviceKey??""} className="block w-full rounded border p-2"><option value="">Every service in this module</option><option value="MARKETPLACE_MATRIX">Marketplace fee matrix</option>{services.map(service=><option key={service.stableKey} value={service.stableKey}>{service.displayName}</option>)}</select></label>
      <label className="block">Region<select name="regionId" defaultValue={s?.regionId??""} className="block w-full rounded border p-2"><option value="">All eligible regions</option>{regions.map(region=><option key={region.id} value={region.id}>{region.name}</option>)}</select></label>
      <label className="block">Calculation<select name="calculationType" defaultValue={s?.calculationType??"FIXED"} className="block w-full rounded border p-2"><option>FIXED</option><option>PERCENTAGE</option></select></label>
      <label className="block">Amount or fraction<input name="value" type="number" min="0" step="0.0001" required defaultValue={s?.value} className="block w-full rounded border p-2"/></label>
      <label className="block">Customer-visible explanation<input name="customerMessage" required minLength={3} maxLength={160} defaultValue={s?.customerMessage} className="block w-full rounded border p-2"/></label>
      <label className="block"><input type="checkbox" name="enabled" defaultChecked={s?.enabled}/> Enable approved fee</label>
      <label className="block">Change reason<input name="reason" required minLength={10} maxLength={300} className="block w-full rounded border p-2"/></label>
      <Button type="submit" disabled={busy}>Save fee version</Button>
    </form>)}
    <p><a href="/admin/delivery-configuration" className="underline">Courier service tariffs</a> · <a href="/admin/payment-policies" className="underline">Payment policies</a></p>
  </div>;
}
