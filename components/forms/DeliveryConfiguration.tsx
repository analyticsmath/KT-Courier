"use client";
import { useState, useEffect } from "react";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Label } from "@/components/ui/Label";
import {
  PROVINCES,
  SIZES,
  type DeliveryConfiguration as Config,
} from "@/lib/client-platform/contracts";
type Version = Config & { version: number; id: string };
export function DeliveryConfiguration({ modules = [] }: { modules?: { id: string; displayName: string }[] }) {
  const [rows, setRows] = useState<Version[]>([]);
  const [selected, setSelected] = useState<Version | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    fetch("/api/admin/delivery-configuration")
      .then(async (r) => {
        const v = await r.json();
        if (!r.ok) throw new Error(v.error);
        setRows(v);
      })
      .catch((e) => setMessage(e.message));
  }, []);
  return (
    <div className="space-y-6">
      <Label htmlFor="service-config">Delivery service</Label>
      <select
        id="service-config"
        className="w-full border-b py-3"
        onChange={(e) =>
          setSelected(rows.find((r) => r.stableKey === e.target.value) ?? null)
        }
      >
        <option value="">Create new service</option>
        {rows.map((r) => (
          <option key={r.stableKey} value={r.stableKey}>
            {r.displayName} · v{r.version} · {r.active ? "active" : "draft"}
          </option>
        ))}
      </select>
      <form
        key={selected?.id ?? "new"}
        className="space-y-5"
        onSubmit={async (e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          setBusy(true);
          setMessage("");
          const tariff = (size: string) => ({
            baseFee: f.get(`${size}-base`),
            perKmRate: f.get(`${size}-km`),
            maximumWeightKg: f.get(`${size}-weight`)
              ? Number(f.get(`${size}-weight`))
              : null,
            minimumCharge: f.get(`${size}-minimum`) || null,
          });
          try {
            const r = await fetch("/api/admin/delivery-configuration", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                stableKey: f.get("stableKey"),
                displayName: f.get("displayName"),
                active: f.get("active") === "on",
                turnaround: f.get("turnaround"),
                provinces: f.getAll("province"),
                regionIds: selected?.regionIds ?? [],
                businessModuleId: f.get("businessModuleId") || null,
                collectionSchedule: f.get("scheduleEnabled") === "on" ? {
                  weekdays: f.getAll("collectionDay").map(Number),
                  opens: f.get("collectionOpens"),
                  closes: f.get("collectionCloses"),
                  capacityPerSlot: Number(f.get("collectionCapacity")),
                  leadHours: Number(f.get("collectionLeadHours")),
                  advanceDays: Number(f.get("collectionAdvanceDays")),
                  closedDates: String(f.get("collectionClosedDates") ?? "").split(/[,\n]/).map(v => v.trim()).filter(Boolean),
                } : null,
                tariffs: {
                  SMALL: tariff("SMALL"),
                  MEDIUM: tariff("MEDIUM"),
                  LARGE: tariff("LARGE"),
                },
                expectedVersion: selected?.version ?? 0,
                reason: f.get("reason"),
              }),
            });
            const v = await r.json();
            if (!r.ok) throw new Error(v.error);
            const list = await fetch("/api/admin/delivery-configuration");
            if (!list.ok)
              throw new Error(
                "Saved. Refresh the service list before another change.",
              );
            const updated = await list.json();
            setRows(updated);
            setSelected(
              updated.find((r: Version) => r.stableKey === f.get("stableKey")),
            );
            setMessage("New service version saved.");
          } catch (e) {
            setMessage(e instanceof Error ? e.message : "Save unavailable.");
          } finally {
            setBusy(false);
          }
        }}
      >
        <div className="grid gap-5 sm:grid-cols-2">
          <div>
            <Label htmlFor="stableKey">Stable service key</Label>
            <Input
              id="stableKey"
              name="stableKey"
              required
              pattern="CLIENT_[A-Z0-9_]{2,40}"
              defaultValue={selected?.stableKey ?? "CLIENT_"}
              readOnly={!!selected}
            />
          </div>
          <div>
            <Label htmlFor="displayName">Service name</Label>
            <Input
              id="displayName"
              name="displayName"
              required
              defaultValue={selected?.displayName ?? ""}
            />
          </div>
          <div><Label htmlFor="businessModuleId">Business module</Label><select name="businessModuleId" id="businessModuleId" className="w-full rounded border p-2" defaultValue={selected?.businessModuleId ?? ""}><option value="">General courier service</option>{modules.map(module => <option key={module.id} value={module.id}>{module.displayName}</option>)}</select><a href="/admin/business-modules" className="underline text-xs">Manage modules</a></div>
          <div>
            <Label htmlFor="turnaround">Turnaround</Label>
            <Input
              id="turnaround"
              name="turnaround"
              required
              defaultValue={selected?.turnaround ?? ""}
            />
          </div>
          <label>
            <input
              name="active"
              type="checkbox"
              defaultChecked={selected?.active}
            />{" "}
            Available for quotations
          </label>
        </div>
        <fieldset>
          <legend className="mb-3 font-semibold">Active provinces</legend>
          <div className="grid gap-3 sm:grid-cols-3">
            {PROVINCES.map((p) => (
              <label key={p}>
                <input
                  name="province"
                  type="checkbox"
                  value={p}
                  defaultChecked={selected?.provinces.includes(p)}
                />{" "}
                {p}
              </label>
            ))}
          </div>
          <p className="mt-3 text-sm">
            Mapped addresses must also fall inside operationally active delivery
            regions. Configure those regions in coverage settings.
          </p>
        </fieldset>
        <fieldset className="space-y-3">
          <legend className="font-semibold">Scheduled collection capacity (South African time)</legend>
          <label className="flex items-center gap-2"><input name="scheduleEnabled" type="checkbox" defaultChecked={!!selected?.collectionSchedule} /> Offer advance collection slots</label>
          <p className="text-sm">Each 30-minute slot is limited per originating region and service. When disabled, standard unscheduled bookings remain available.</p>
          <div className="flex flex-wrap gap-3">{["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((day, i) =>
            <label key={day}><input type="checkbox" name="collectionDay" value={i + 1} defaultChecked={selected?.collectionSchedule?.weekdays.includes(i + 1)} /> {day}</label>)}</div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div><Label htmlFor="collectionOpens">Opening time (HH:MM)</Label><Input name="collectionOpens" id="collectionOpens" type="time" step={1800} defaultValue={selected?.collectionSchedule?.opens ?? ""} /></div>
            <div><Label htmlFor="collectionCloses">Closing time (HH:MM; 24:00 allowed)</Label><Input name="collectionCloses" id="collectionCloses" placeholder="17:00" defaultValue={selected?.collectionSchedule?.closes ?? ""} /></div>
            <div><Label htmlFor="collectionCapacity">Maximum bookings per slot / region</Label><Input type="number" id="collectionCapacity" name="collectionCapacity" min={1} max={1000} defaultValue={selected?.collectionSchedule?.capacityPerSlot ?? ""} /></div>
            <div><Label htmlFor="collectionLeadHours">Minimum booking notice (hours)</Label><Input type="number" id="collectionLeadHours" name="collectionLeadHours" min={1} max={168} defaultValue={selected?.collectionSchedule?.leadHours ?? ""} /></div>
            <div><Label htmlFor="collectionAdvanceDays">Maximum days ahead</Label><Input type="number" id="collectionAdvanceDays" name="collectionAdvanceDays" min={1} max={90} defaultValue={selected?.collectionSchedule?.advanceDays ?? ""} /></div>
            <div><Label htmlFor="collectionClosedDates">Holiday / closure dates (YYYY-MM-DD, comma separated)</Label><Input id="collectionClosedDates" name="collectionClosedDates" defaultValue={selected?.collectionSchedule?.closedDates.join(", ") ?? ""} /></div>
          </div>
        </fieldset>
        {SIZES.map((size) => (
          <fieldset key={size} className="grid gap-4 sm:grid-cols-4">
            <legend className="mb-3 font-semibold">
              {size.toLowerCase()} parcel
            </legend>
            {(
              [
                ["base", "Base fee (R)", selected?.tariffs[size].baseFee],
                ["km", "Rate / km (R)", selected?.tariffs[size].perKmRate],
                [
                  "weight",
                  "Maximum kg (optional)",
                  selected?.tariffs[size].maximumWeightKg,
                ],
                [
                  "minimum",
                  "Minimum charge (optional)",
                  selected?.tariffs[size].minimumCharge,
                ],
              ] as const
            ).map(([key, label, value]) => (
              <div key={key}>
                <Label htmlFor={`${size}-${key}`}>{label}</Label>
                <Input
                  id={`${size}-${key}`}
                  name={`${size}-${key}`}
                  type="number"
                  min={0}
                  step={key === "weight" ? "0.0001" : "0.01"}
                  required={key === "base" || key === "km"}
                  defaultValue={value ?? ""}
                />
              </div>
            ))}
          </fieldset>
        ))}
        <Label htmlFor="config-reason">Reason for change</Label>
        <Input
          id="config-reason"
          name="reason"
          required
          minLength={5}
          maxLength={500}
        />
        <Button type="submit" loading={busy}>
          Save a new version
        </Button>
      </form>
      {message && <p role="status">{message}</p>}
    </div>
  );
}
