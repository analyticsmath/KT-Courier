"use client";

import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { PROVINCES } from "@/lib/client-platform/contracts";
import { INITIAL_HIGH_RISK_AREAS, parseHighRiskAreas, type HighRiskArea } from "@/lib/settings/high-risk-area-policy";

type EditableLocality = {
  id: string;
  municipality: string;
  province: HighRiskArea["province"];
  name: string;
  suburbsText: string;
  reviewSuburbsText: string;
  citiesText: string;
  notes: string;
  active: boolean;
};

function toEditable(areas: readonly HighRiskArea[]): EditableLocality[] {
  return areas.map((area) => ({
    id: area.id,
    municipality: area.municipality,
    province: area.province,
    name: area.name,
    suburbsText: area.suburbs.join(", "),
    reviewSuburbsText: (area.reviewSuburbs ?? []).join(", "),
    citiesText: area.cities.join(", "),
    notes: area.notes,
    active: area.active,
  }));
}

function buildLocalityId(
  municipality: string,
  name: string,
  existingIds: readonly string[],
): string {
  const prefix = municipality === "PRETORIA" ? "pta" : municipality === "JOHANNESBURG" ? "jhb" : "area";
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "locality";
  const base = `${prefix}-${slug.length < 2 ? `${slug}-area` : slug}`;
  if (!existingIds.includes(base)) return base;
  let counter = 2;
  while (existingIds.includes(`${base}-${counter}`)) counter += 1;
  return `${base}-${counter}`;
}

export function HighRiskAreasEditor({
  initialValue,
  onSave,
  loading,
}: Readonly<{
  initialValue: unknown;
  onSave: (value: readonly HighRiskArea[]) => Promise<void>;
  loading: boolean;
}>) {
  const seeded = parseHighRiskAreas(initialValue) ?? INITIAL_HIGH_RISK_AREAS;
  const [rows, setRows] = useState<EditableLocality[]>(() => toEditable(seeded));
  const [validationError, setValidationError] = useState<string | null>(null);

  function updateRow(index: number, patch: Partial<EditableLocality>) {
    setValidationError(null);
    setRows((prev) => prev.map((row, idx) => (idx === index ? { ...row, ...patch } : row)));
  }

  function handleAddLocality() {
    setValidationError(null);
    setRows((prev) => {
      const municipality: "JOHANNESBURG" | "PRETORIA" = "JOHANNESBURG";
      const existingIds = prev.map((r) => r.id);
      const nextNum = prev.length + 1;
      const defaultName = `New restricted locality ${nextNum}`;
      return [
        ...prev,
        {
          id: buildLocalityId(municipality, defaultName, existingIds),
          municipality,
          province: "Gauteng",
          name: defaultName,
          suburbsText: "Suburb Name",
          reviewSuburbsText: "",
          citiesText: "Johannesburg",
          notes: "Cash on delivery disabled pending security risk review.",
          active: true,
        },
      ];
    });
  }

  function handleRemoveLocality(index: number) {
    if (rows.length <= 1) {
      setValidationError("At least one configured high-risk locality entry must remain.");
      return;
    }
    setValidationError(null);
    setRows((prev) => prev.filter((_, idx) => idx !== index));
  }

  async function handleSubmit() {
    const candidate = rows.map((row) => ({
      id: row.id.trim(),
      municipality: row.municipality,
      name: row.name.trim(),
      suburbs: row.suburbsText.split(",").map((s) => s.trim()).filter(Boolean),
      reviewSuburbs: row.reviewSuburbsText.split(",").map(s => s.trim()).filter(Boolean),
      cities: row.citiesText.split(",").map((s) => s.trim()).filter(Boolean),
      province: row.province,
      notes: row.notes.trim(),
      active: row.active,
    }));
    const validated = parseHighRiskAreas(candidate);
    if (!validated) {
      setValidationError("Every locality needs a unique valid ID, name (>= 2 chars), at least one suburb and city, and operational notes.");
      return;
    }
    setValidationError(null);
    await onSave(validated);
  }

  return (
    <div className="space-y-4">
      <div className="space-y-3">
        {rows.map((row, index) => (
          <div
            key={`${row.id}-${index}`}
            className="rounded-xl border border-[--kt-border] bg-slate-50/70 p-3 space-y-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-3">
                <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-800">
                  <input
                    type="checkbox"
                    checked={row.active}
                    onChange={(e) => updateRow(index, { active: e.target.checked })}
                  />
                  Cash disabled (active restriction)
                </label>
                <span className="font-mono text-[11px] text-slate-500">{row.id}</span>
              </div>
              <button
                type="button"
                onClick={() => handleRemoveLocality(index)}
                className="text-xs font-semibold text-red-700 hover:underline"
              >
                Remove
              </button>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor={`hra-name-${index}`} className="block text-xs font-semibold text-slate-700 mb-1">
                  Locality name
                </label>
                <Input
                  id={`hra-name-${index}`}
                  value={row.name}
                  onChange={(e) => updateRow(index, { name: e.target.value })}
                />
              </div>

              <div>
                <label htmlFor={`hra-muni-${index}`} className="block text-xs font-semibold text-slate-700 mb-1">
                  Municipality
                </label>
                <Input id={`hra-muni-${index}`} value={row.municipality}
                  onChange={e => updateRow(index, { municipality: e.target.value })} />
              </div>
              <div>
                <label htmlFor={`hra-province-${index}`} className="block text-xs font-semibold text-slate-700 mb-1">
                  Province
                </label>
                <select id={`hra-province-${index}`} value={row.province}
                  onChange={e => {
                    const province = PROVINCES.find(p => p === e.target.value);
                    if (province) updateRow(index, { province });
                  }} className="h-10 w-full rounded-lg border border-[--kt-border] bg-white px-3 text-sm">
                  {PROVINCES.map(province => <option key={province} value={province}>{province}</option>)}
                </select>
              </div>

              <div>
                <label htmlFor={`hra-suburbs-${index}`} className="block text-xs font-semibold text-slate-700 mb-1">
                  Suburbs / extensions (comma-separated)
                </label>
                <Input
                  id={`hra-suburbs-${index}`}
                  value={row.suburbsText}
                  onChange={(e) => updateRow(index, { suburbsText: e.target.value })}
                />
              </div>

              <div>
                <label htmlFor={`hra-review-suburbs-${index}`} className="block text-xs font-semibold text-slate-700 mb-1">
                  Uncertain locality labels (digital only until verified)
                </label>
                <Input id={`hra-review-suburbs-${index}`} value={row.reviewSuburbsText}
                  placeholder="Comma-separated provider names"
                  onChange={e => updateRow(index, { reviewSuburbsText: e.target.value })} />
              </div>

              <div>
                <label htmlFor={`hra-cities-${index}`} className="block text-xs font-semibold text-slate-700 mb-1">
                  Cities (comma-separated)
                </label>
                <Input
                  id={`hra-cities-${index}`}
                  value={row.citiesText}
                  onChange={(e) => updateRow(index, { citiesText: e.target.value })}
                />
              </div>
            </div>

            <div>
              <label htmlFor={`hra-notes-${index}`} className="block text-xs font-semibold text-slate-700 mb-1">
                Operational notes
              </label>
              <Input
                id={`hra-notes-${index}`}
                value={row.notes}
                onChange={(e) => updateRow(index, { notes: e.target.value })}
              />
            </div>
          </div>
        ))}
      </div>

      {validationError && <p className="text-xs text-[--kt-red]">{validationError}</p>}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <Button type="button" variant="secondary" size="sm" onClick={handleAddLocality}>
          Add locality
        </Button>
        <Button type="button" variant="primary" size="sm" onClick={handleSubmit} disabled={loading}>
          {loading ? "Saving…" : "Save"}
        </Button>
      </div>
    </div>
  );
}
