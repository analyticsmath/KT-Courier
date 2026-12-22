"use client";

import { useState } from "react";
import Link from "next/link";
import { SystemSettingType } from "@/types/db";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Textarea } from "@/components/ui/Textarea";
import type { SystemSettingDto } from "@/lib/dto/settings.dto";
import { isVatSetting } from "@/lib/settings/vat-setting-keys";
import { VEHICLE_SUBTYPE_CATALOGUE_KEY } from "@/lib/driver-operations/vehicle-subtypes";
import { VehicleSubtypeCatalogueEditor } from "./VehicleSubtypeCatalogueEditor";
import { HighRiskAreasEditor } from "./HighRiskAreasEditor";

interface SettingRowProps {
  setting: SystemSettingDto;
  canChangeVat: boolean;
}

function SettingRow({ setting, canChangeVat }: SettingRowProps) {
  const vat = isVatSetting(setting.key);
  const readOnly = vat && !canChangeVat;
  const [reason, setReason] = useState("");
  const [rawValue, setRawValue] = useState(() => {
    if (setting.type === SystemSettingType.JSON) {
      return JSON.stringify(setting.value, null, 2);
    }
    if (setting.type === SystemSettingType.BOOLEAN) {
      return String(setting.value);
    }
    return String(setting.value ?? "");
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  async function saveSettingValue(value: unknown) {
    if (readOnly || (vat && reason.trim().length < 5)) return;
    setLoading(true);
    setError(null);
    setSuccess(false);

    try {
      const res = await fetch(`/api/admin/settings/${encodeURIComponent(setting.key)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value, ...(vat ? { reason: reason.trim() } : {}) }),
      });

      const data = (await res.json()) as { error?: string };

      if (!res.ok || data.error) {
        setError(data.error ?? "Failed to update setting.");
        return;
      }

      setSuccess(true);
      setReason("");
      setTimeout(() => setSuccess(false), 3000);
    } catch {
      setError("An unexpected error occurred. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  async function handleSave() {
    let value: unknown = rawValue;
    if (setting.type === SystemSettingType.JSON) {
      try {
        value = JSON.parse(rawValue);
      } catch {
        setError("Invalid JSON.");
        return;
      }
    } else if (setting.type === SystemSettingType.BOOLEAN) {
      value = rawValue === "true" ? true : rawValue === "false" ? false : rawValue;
    } else if (setting.type === SystemSettingType.NUMBER) {
      value = rawValue;
    }

    await saveSettingValue(value);
  }

  const inputId = `setting-${setting.key}`;
  const isHighRiskAreas = setting.key === "delivery.high_risk_areas";
  const isVehicleCatalogue = setting.key === VEHICLE_SUBTYPE_CATALOGUE_KEY;

  return (
    <div className="border border-[--kt-border] rounded-xl p-4 space-y-3">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <label htmlFor={inputId} className="block text-sm font-semibold text-[--kt-text]">
            {setting.label}
          </label>
          {setting.description && (
            <p className="text-xs text-[--kt-text-muted] mt-0.5">{setting.description}</p>
          )}
          <p className="text-xs text-[--kt-text-muted] mt-0.5 font-mono">{setting.key}</p>
        </div>
        <span className="shrink-0 text-xs font-medium text-[--kt-text-muted] bg-[--kt-surface-muted] px-2 py-0.5 rounded">
          {setting.type}
        </span>
      </div>

      {isVehicleCatalogue ? (
        <VehicleSubtypeCatalogueEditor initialValue={setting.value} onSave={saveSettingValue} loading={loading} />
      ) : isHighRiskAreas ? (
        <HighRiskAreasEditor
          initialValue={setting.value}
          onSave={saveSettingValue}
          loading={loading}
        />
      ) : setting.type === SystemSettingType.BOOLEAN ? (
        <div className="flex gap-3">
          {["true", "false"].map((v) => (
            <button
              key={v}
              type="button"
              disabled={readOnly || loading}
              onClick={() => setRawValue(v)}
              className={`px-3 py-1.5 rounded-lg text-sm font-semibold border transition-colors ${
                rawValue === v
                  ? "border-[--kt-brand-blue] bg-[--kt-blue-soft] text-[--kt-brand-blue]"
                  : "border-[--kt-border] text-[--kt-text-soft] "
              }`}
            >
              {v}
            </button>
          ))}
        </div>
      ) : setting.type === SystemSettingType.JSON ? (
        <Textarea
          id={inputId}
          value={rawValue}
          onChange={(e) => setRawValue(e.target.value)}
          rows={4}
          className="font-mono text-xs"
        />
      ) : (
        <Input
          id={inputId}
          disabled={readOnly || loading}
          type={setting.type === SystemSettingType.NUMBER ? "number" : "text"}
          value={rawValue}
          onChange={(e) => setRawValue(e.target.value)}
        />
      )}

      {vat && (readOnly ? <p className="text-xs">Only the superuser can change VAT.</p> : <div>
        <label htmlFor={inputId + "-reason"} className="block text-sm font-semibold">Reason for VAT change</label>
        <Textarea id={inputId + "-reason"} value={reason} onChange={e => setReason(e.target.value)} maxLength={500} rows={2} disabled={loading} />
      </div>)}

      {error && (
        <p className="text-xs text-[--kt-red]">{error}</p>
      )}

      {success && (
        <p className="text-xs text-green-600">Saved.</p>
      )}

      {!isHighRiskAreas && !isVehicleCatalogue && !readOnly && (
        <div className="flex justify-end">
          <Button variant="primary" size="sm" onClick={handleSave} disabled={loading || (vat && reason.trim().length < 5)}>
            {loading ? "Saving…" : "Save"}
          </Button>
        </div>
      )}
    </div>
  );
}

interface SettingsManagerProps {
  settings: SystemSettingDto[];
  canChangeVat: boolean;
}

export function SettingsManager({ settings, canChangeVat }: SettingsManagerProps) {
  const companyBanner = (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-blue-200 bg-blue-50/70 p-4">
      <div>
        <p className="text-sm font-bold text-slate-900">Company issuer identity &amp; PDF letterhead</p>
        <p className="text-xs text-slate-600">
          Manage the active registered legal name, CIPC registration, VAT status, and support contacts captured on Waybills and POD PDFs.
        </p>
      </div>
      <Link
        href="/admin/company-profile"
        className="inline-flex min-h-10 items-center rounded-lg bg-[--kt-brand-blue] px-4 text-xs font-bold text-white"
      >
        Manage Company Profile
      </Link>
    </div>
  );

  if (settings.length === 0) {
    return (
      <div className="space-y-4">
        {companyBanner}
        <p className="text-sm text-[--kt-text-muted]">
          No system settings have been configured yet.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {companyBanner}
      {settings.map((setting) => (
        <SettingRow key={setting.key} setting={setting} canChangeVat={canChangeVat} />
      ))}
    </div>
  );
}
