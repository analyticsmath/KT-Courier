"use client";
import { DRIVER_CASH_SETTLEMENT_TIMING } from "@/lib/services/driver-cash-overdue-policy";
import Link from "next/link";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { PROVINCES } from "@/lib/client-platform/contracts";
import type { listPaymentConfigurations } from "@/lib/client-platform/payment-configuration.service";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Label } from "@/components/ui/Label";
type Data = Awaited<ReturnType<typeof listPaymentConfigurations>>;
type Policy = Data["policies"][number];
export function PaymentPolicyConfiguration({ data }: { data: Data }) {
  const router = useRouter();
  const [editing, setEditing] = useState<Policy | null>(null),
    [mode, setMode] = useState("DEPOSIT_PLUS_COD"),
    [selectedStoreId, setSelectedStoreId] = useState(""),
    [selectedOrderType, setSelectedOrderType] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const personalCash = !editing && mode === "DEPOSIT_PLUS_COD" && !selectedStoreId;
  const orderType = editing ? (editing.orderType ?? "") : personalCash ? "PARCEL_DOCUMENT" : selectedOrderType;
  async function save(form: HTMLFormElement) {
    const f = new FormData(form);
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const r = await fetch("/api/admin/payment-policies", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          storeId: f.get("storeId") || null,
          businessModuleId: f.get("businessModuleId") || null,
          deliveryServiceId: f.get("service") || null,
          provinces: f.getAll("province").length ? f.getAll("province") : null,
          regionId: f.get("region") || null,
          orderId: f.get("orderId") || null,
          orderType: f.get("orderType") || null,
          mode,
          payInFullWhenCashEligible: mode !== "DEPOSIT_PLUS_COD" || f.get("restrictFull") !== "on",
          depositPercent:
            mode === "DEPOSIT_PLUS_COD"
              ? (Number(f.get("percent")) / 100).toFixed(4)
              : null,
          maximumCodAmount: mode !== "DIGITAL" ? f.get("maximum") : null,
          active: f.get("active") === "on",
          effectiveFrom: new Date(String(f.get("effectiveFrom"))).toISOString(),
          effectiveTo: f.get("effectiveTo") ? new Date(String(f.get("effectiveTo"))).toISOString() : null,
          expectedVersion: editing?.expectedVersion ?? 0,
          reason: f.get("reason"),
        }),
      });
      const b = await r.json();
      if (!r.ok) throw Error(b.error ?? "Policy could not be saved.");
      setNotice(`Policy version ${b.version} saved.`);
      setEditing(null);
      router.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Policy could not be saved.");
    } finally {
      setBusy(false);
    }
  }
  async function approve(p: Policy, form: HTMLFormElement) {
    const f = new FormData(form); setBusy(true); setError(""); setNotice("");
    try {
      const response = await fetch("/api/admin/payment-policies", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ policyId: p.id, expectedVersion: p.expectedVersion, approvedPayInFull: p.payInFullWhenCashEligible, remittanceVerified: f.get("remittanceVerified") === "on", settlementTiming: f.get("settlementTiming"), approvedDepositPercent: (Number(f.get("approvedDepositPercent")) / 100).toFixed(4), reason: f.get("reason") }) });
      const body = await response.json(); if (!response.ok) throw new Error(body.error ?? "Approval failed.");
      setNotice(`Approved policy version ${body.version}.`); router.refresh();
    } catch (e) { setError(e instanceof Error ? e.message : "Approval failed."); } finally { setBusy(false); }
  }
  return (
    <div className="space-y-8">
      <p className="text-sm">
        The initial split is 50% online and 50% driver cash. Future versions may change the percentage only after independent approval. An independent administrator must approve the service, area, cash limit and remittance instructions. Choose a marketplace or parcel scope, or leave the business field empty for personal parcel cash. Existing paid bookings and marketplace orders retain their committed terms.
      </p>
      <form
        key={editing?.id ?? "new"}
        onSubmit={(e) => {
          e.preventDefault();
          void save(e.currentTarget);
        }}
        className="grid gap-4 sm:grid-cols-2"
      >
        <div>
          <Label htmlFor="policy-store">Who can pay cash?</Label>
          <select
            id="policy-store"
            name="storeId"
            value={editing ? (editing.storeId ?? "") : selectedStoreId}
            onChange={(e) => setSelectedStoreId(e.target.value)}
            disabled={busy || !!editing}
            className="w-full min-h-12 border-b"
          >
            <option value="">Individual parcel customers (deposit COD) / online-only policy</option>
            {data.stores.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          {editing && (
            <input type="hidden" name="storeId" value={editing.storeId ?? ""} />
          )}
        </div>
        <div><Label htmlFor="policy-module">Business module scope</Label><select id="policy-module" name="businessModuleId" defaultValue={editing?.businessModuleId ?? ""} disabled={busy || !!editing} className="w-full min-h-12 border-b"><option value="">All modules (general policy)</option>{data.modules.map(module => <option key={module.id} value={module.id}>{module.displayName}</option>)}</select>{editing && <input type="hidden" name="businessModuleId" value={editing.businessModuleId ?? ""} />}<Link href="/admin/business-modules" className="underline text-xs">Manage business modules</Link></div>
        <div>
          <Label htmlFor="policy-mode">Payment method</Label>
          <select
            id="policy-mode"
            value={mode}
            onChange={(e) => setMode(e.target.value)}
            className="w-full min-h-12 border-b"
          >
            <option value="DIGITAL">Full online payment</option>
            <option value="DEPOSIT_PLUS_COD">
              Online deposit + cash on delivery
            </option>
          </select>
        </div>
        <div>
          <Label htmlFor="policy-order-type">Order scope</Label>
          <select id="policy-order-type" name="orderType" value={orderType}
            onChange={(e) => setSelectedOrderType(e.target.value)} disabled={!!editing || personalCash}
            className="w-full min-h-12 border-b">
            <option value="">All eligible order types</option>
            <option value="PARCEL_DOCUMENT">Parcel bookings</option>
            <option value="STORE_MARKETPLACE">Marketplace purchases</option>
            {editing?.orderType && !["PARCEL_DOCUMENT", "STORE_MARKETPLACE"].includes(editing.orderType) &&
              <option value={editing.orderType}>{editing.orderType} (historical)</option>}
          </select>
          {(editing || personalCash) && <input type="hidden" name="orderType" value={orderType} />}
        </div>
        <div>
          <Label htmlFor="policy-service">Service</Label>
          <select
            key={orderType}
            id="policy-service"
            name="service"
            defaultValue={editing?.deliveryServiceId ?? ""}
            disabled={!!editing}
            className="w-full min-h-12 border-b"
          >
            <option value="">All services</option>
            {orderType === "STORE_MARKETPLACE" && <option value="MARKETPLACE_MATRIX">Marketplace fee matrix</option>}
            {data.services.map((s) => (
              <option key={s.stableKey} value={s.stableKey}>
                {s.displayName}
              </option>
            ))}
          </select>
          {editing && (
            <input
              type="hidden"
              name="service"
              value={editing.deliveryServiceId ?? ""}
            />
          )}
        </div>
        <div>
          <Label htmlFor="policy-region">Destination region</Label>
          <select
            id="policy-region"
            name="region"
            defaultValue={editing?.regionId ?? ""}
            disabled={!!editing}
            className="w-full min-h-12 border-b"
          >
            <option value="">All regions</option>
            {data.regions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          {editing && (
            <input type="hidden" name="region" value={editing.regionId ?? ""} />
          )}
        </div>
        <fieldset className="sm:col-span-2">
          <legend className="font-medium mb-3">
            Provinces (leave empty for all)
          </legend>
          <div className="grid gap-3 sm:grid-cols-3">
            {PROVINCES.map((p) => (
              <label key={p} className="flex gap-2 text-sm">
                <input
                  name="province"
                  type="checkbox"
                  value={p}
                  defaultChecked={editing?.provinces?.includes(p)}
                  disabled={!!editing}
                />
                {p}
              </label>
            ))}
          </div>
          {editing?.provinces?.map((p) => (
            <input key={p} type="hidden" name="province" value={p} />
          ))}
        </fieldset>
        {mode === "DEPOSIT_PLUS_COD" && (
          <div>
            <label className="mb-3 flex items-start gap-2">
              <input type="checkbox" name="restrictFull" defaultChecked={editing?.payInFullWhenCashEligible === false} />
              <span>Hide full online payment when the approved split is available
                <small className="block">New orders for this store or module only. Customers must choose the deposit and cash split themselves. Full online payment stays available wherever cash is excluded, including high-risk areas.</small>
              </span>
            </label>
            <Label htmlFor="policy-percent">Online deposit (%)</Label>
            <Input
              id="policy-percent"
              name="percent"
              type="number"
              min={0.01}
              max={99.99}
              step={0.01}
              defaultValue={editing?.depositPercent == null ? 50 : Number(editing.depositPercent) * 100}
              required
            />
          </div>
        )}
        {mode !== "DIGITAL" && (
          <div>
            <Label htmlFor="policy-maximum">
              Maximum cash per delivery (ZAR)
            </Label>
            <Input
              id="policy-maximum"
              name="maximum"
              inputMode="decimal"
              required
              pattern="[0-9]+([.][0-9]{1,2})?"
              defaultValue={editing?.maximumCodAmount ?? ""}
            />
          </div>
        )}
        <div>
          <Label htmlFor="policy-order">Specific delivery ID (optional)</Label>
          <Input
            id="policy-order"
            name="orderId"
            defaultValue={editing?.orderId ?? ""}
            readOnly={!!editing}
            disabled={orderType === "STORE_MARKETPLACE"}
            maxLength={40}
          />
        </div>
        <label className="flex items-center gap-3">
          <input
            name="active"
            type="checkbox"
            defaultChecked={editing?.active || editing?.scheduled || false}
          />
          Request activation (cash requires independent review)
        </label>
        <div>
          <Label htmlFor="policy-effective-from">Effective from (your local time)</Label>
          <Input id="policy-effective-from" name="effectiveFrom" type="datetime-local" required defaultValue={localDateTime(editing?.effectiveFrom ?? new Date().toISOString())} />
        </div>
        <div>
          <Label htmlFor="policy-effective-to">Effective until (optional, your local time)</Label>
          <Input id="policy-effective-to" name="effectiveTo" type="datetime-local" defaultValue={editing?.effectiveTo ? localDateTime(editing.effectiveTo) : ""} />
        </div>
        <div className="sm:col-span-2">
          <Label htmlFor="policy-reason">Reason for change</Label>
          <Input
            id="policy-reason"
            name="reason"
            required
            minLength={10}
            maxLength={500}
          />
        </div>
        <div className="flex gap-3 sm:col-span-2">
          <Button type="submit" loading={busy}>
            Save policy version
          </Button>
          {editing && (
            <Button
              variant="secondary"
              onClick={() => {
                setEditing(null);
                setSelectedStoreId("");
                setSelectedOrderType("");
                setMode("DEPOSIT_PLUS_COD");
              }}
            >
              New policy
            </Button>
          )}
        </div>
      </form>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <section className="space-y-4">
        <h2 className="font-semibold">Policy history</h2>
        {data.policies.length ? (
          data.policies.map((p) => (
            <article
              key={p.id}
              className="flex flex-wrap justify-between gap-4 border-b pb-4"
            >
              <div>
                <p className="font-medium">
                  {data.stores.find((s) => s.id === p.storeId)?.name ??
                    p.storeId ??
                    (p.orderType === "PARCEL_DOCUMENT" ? "Individual parcel customers" : "All businesses")}{" "}
                  · v{p.expectedVersion}
                </p>
                <p className="text-sm">
                  {p.mode.replaceAll("_", " ")} {p.depositPercent ? `· ${Number(p.depositPercent) * 100}% online` : ""} ·{" "}
                  {p.active ? "Active" : p.scheduled ? "Scheduled" : "Inactive"} ·{" "}
                  {p.provinces?.join(", ") ?? "All provinces"} · {p.orderType === "STORE_MARKETPLACE" ? "Marketplace purchases" : p.orderType === "PARCEL_DOCUMENT" ? "Parcel bookings" : p.orderType ?? "All eligible order types"}
                </p>
                {p.mode === "DEPOSIT_PLUS_COD" && <p className="text-sm">
                  Service {p.deliveryServiceId === "MARKETPLACE_MATRIX" ? "Marketplace fee matrix" : data.services.find(service => service.stableKey === p.deliveryServiceId)?.displayName ?? p.deliveryServiceId ?? "unspecified"}
                  {" · "}Cash limit {p.maximumCodAmount ? "R" + p.maximumCodAmount : "unspecified"}
                  {p.regionId && <> · Region {data.regions.find(region => region.id === p.regionId)?.name ?? p.regionId}</>}
                </p>}
                {p.orderId && <p className="text-sm">Delivery: {p.orderId}</p>}
                {p.mode === "DEPOSIT_PLUS_COD" && <p className="text-sm">Full online payment alongside the eligible split is {p.payInFullWhenCashEligible ? "enabled" : "disabled"}.</p>}
                <p className="text-sm">Effective {p.effectiveFrom}{p.effectiveTo ? ` until ${p.effectiveTo}` : " with no end date"}. Independent approval retains this window.</p>
              </div>
              {p.editable && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    setEditing(p);
                    setSelectedStoreId(p.storeId ?? "");
                    setMode(p.mode === "FULL_COD" ? "DEPOSIT_PLUS_COD" : p.mode);
                    setError("");
                    setNotice("");
                  }}
                >
                  {p.mode === "FULL_COD" ? "Migrate to 50/50 split" : "Edit policy"}
                </Button>
              )}
              {p.editable && p.approvalRequired && p.mode !== "FULL_COD" && <form className="w-full space-y-3" onSubmit={(e) => { e.preventDefault(); void approve(p, e.currentTarget); }}>
                <Label htmlFor={`settlement-${p.id}`}>Approved settlement timing</Label><Input id={`settlement-${p.id}`} name="settlementTiming" readOnly value={DRIVER_CASH_SETTLEMENT_TIMING} />
                {!p.payInFullWhenCashEligible && <label className="flex gap-2"><input type="checkbox" required /> I confirm full online payment will be hidden wherever this split is available.</label>}
                <Label htmlFor={`deposit-${p.id}`}>Confirm online deposit (%) for this version</Label><Input id={`deposit-${p.id}`} name="approvedDepositPercent" type="number" min={0.01} max={99.99} step={0.01} required />
                <label className="flex gap-3"><input name="remittanceVerified" type="checkbox" required />I reviewed the secure remittance instructions and operating procedure.</label>
                <Label htmlFor={`approval-${p.id}`}>Approval reason</Label><Input id={`approval-${p.id}`} name="reason" required minLength={10} maxLength={500} />
                <Button type="submit" loading={busy}>Approve and activate deposit + COD</Button>
              </form>}
              {p.editable && p.approvalRequired && p.mode === "FULL_COD" && (
                <p className="w-full text-sm text-amber-800">
                  Legacy 100% Full COD policy retired and cannot be activated.
                </p>
              )}
            </article>
          ))
        ) : (
          <p>No payment policies configured.</p>
        )}
      </section>
    </div>
  );
}

function localDateTime(value: string) {
  const date = new Date(value);
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
