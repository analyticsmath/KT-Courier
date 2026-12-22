"use client";

import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { DEFAULT_VEHICLE_SUBTYPE_CATALOGUE, parseVehicleSubtypeCatalogue, type VehicleSubtypeOption } from "@/lib/driver-operations/vehicle-subtypes";

export function VehicleSubtypeCatalogueEditor({ initialValue, onSave, loading }: {
  initialValue: unknown;
  onSave: (value: unknown) => Promise<void>;
  loading: boolean;
}) {
  const [entries, setEntries] = useState<readonly VehicleSubtypeOption[]>(() => parseVehicleSubtypeCatalogue(initialValue) ?? DEFAULT_VEHICLE_SUBTYPE_CATALOGUE.map(row => ({ ...row, enabled: false })));
  const valid = !!parseVehicleSubtypeCatalogue(entries);
  return <div className="space-y-3">
    <p className="text-xs text-[--kt-text-muted]">Disabling a category blocks new registrations, not previously registered vehicles. Dispatch classes cannot be changed here.</p>
    {entries.map(row => <div key={row.code} className="grid gap-2 sm:grid-cols-[1fr_1fr_auto] items-center">
      <div>
        <p className="text-xs font-semibold">{row.code}</p>
        <p className="text-xs text-[--kt-text-muted]">Dispatch class: {row.dispatchType}</p>
      </div>
      <Input aria-label={row.code + " label"} value={row.label} disabled={loading} maxLength={60} onChange={e => setEntries(old => old.map(item => item.code === row.code ? { ...item, label: e.target.value } : item))} />
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={row.enabled} disabled={loading} onChange={e => setEntries(old => old.map(item => item.code === row.code ? { ...item, enabled: e.target.checked } : item))} />
        Accept new registrations
      </label>
    </div>)}
    {!valid && <p className="text-xs text-[--kt-red]" role="status">Enter a unique nonempty label for every category.</p>}
    {!entries.some(row => row.enabled) && <p className="text-xs text-[--kt-text-muted]">All new vehicle registrations will be paused.</p>}
    <div className="flex justify-end"><Button variant="primary" size="sm" disabled={loading || !valid} onClick={() => onSave(entries)}>{loading ? "Saving…" : "Save vehicle catalogue"}</Button></div>
  </div>;
}
