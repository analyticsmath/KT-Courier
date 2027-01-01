"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Input } from "@/components/ui/Input";
import { Label } from "@/components/ui/Label";
import { Button } from "@/components/ui/Button";
import { StoreOperatingHoursFields } from "./StoreOperatingHoursFields";
import {
  DEFAULT_STORE_OPERATING_HOURS,
  type StoreOperatingHours,
} from "@/lib/qa-acceptance/operating-hours";

interface StoreProfileFormProps {
  defaultValues?: {
    storeName?: string;
    contactPerson?: string;
    businessPhone?: string;
    businessEmail?: string;
    addressLine1?: string;
    addressLine2?: string;
    city?: string;
    province?: string;
    postalCode?: string;
    operatingHours?: StoreOperatingHours | null;
  };
  showReviewLink?: boolean;
  version?: string;
  userEmail?: string;
  storeId?: string;
}

export function StoreProfileForm({ defaultValues, userEmail, storeId, version, showReviewLink }: StoreProfileFormProps) {
  const router = useRouter();
  const baseline = useRef(version);
  const pending = useRef(false);
  const [fields, setFields] = useState({
    storeName: defaultValues?.storeName ?? "",
    contactPerson: defaultValues?.contactPerson ?? "",
    businessPhone: defaultValues?.businessPhone ?? "",
    businessEmail: defaultValues?.businessEmail ?? "",
    addressLine1: defaultValues?.addressLine1 ?? "",
    addressLine2: defaultValues?.addressLine2 ?? "",
    city: defaultValues?.city ?? "",
    province: defaultValues?.province ?? "",
    postalCode: defaultValues?.postalCode ?? "",
  });
  const [operatingHours, setOperatingHours] = useState<StoreOperatingHours>(
    () => defaultValues?.operatingHours ?? DEFAULT_STORE_OPERATING_HOURS,
  );
  const [saveHours, setSaveHours] = useState(Boolean(defaultValues?.operatingHours));
  const [saved, setSaved] = useState(false);
  const [pickupFeedback, setPickupFeedback] = useState<{ message: string; checkedAt: string | null } | null>(null);
  const [loading, setLoading] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [serverError, setServerError] = useState<string | null>(null);

  function set(key: keyof typeof fields) {
    return (e: React.ChangeEvent<HTMLInputElement>) => {
      setSaved(false);
      setFields((f) => ({ ...f, [key]: e.target.value }));
    };
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (pending.current) return;
    pending.current = true;
    setLoading(true);
    setSaved(false);
    setErrors({});
    setServerError(null);

    const body = {
      expectedProfileVersion: baseline.current,
      storeName: fields.storeName.trim(),
      contactPerson: fields.contactPerson.trim(),
      businessPhone: fields.businessPhone.trim(),
      businessEmail: fields.businessEmail.trim(),
      ...(saveHours && { operatingHours }),
    };

    try {
      const res = await fetch(storeId ? `/api/store/profile?storeId=${encodeURIComponent(storeId)}` : "/api/store/profile", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      const data = await res.json() as {
        profileVersion?: string;
        success?: boolean;
        fields?: Record<string, string>;
        error?: string;
        pickupPreflight?: { message: string; checkedAt: string | null } | null;
      };

      if (!res.ok) {
        if (data.fields) {
          setErrors(data.fields);
        } else {
          setServerError(data.error ?? "The changes could not be saved. Please try again.");
        }
        return;
      }

      if (data.profileVersion) baseline.current = data.profileVersion;
      setPickupFeedback(data.pickupPreflight ?? null);
      setSaved(true);
      router.refresh();
    } catch {
      setServerError("Network error. Please try again.");
    } finally {
      pending.current = false;
      setLoading(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} noValidate className="space-y-6">
      <fieldset disabled={loading} className="space-y-6">
      <div>
        <h2 className="text-sm font-bold text-[--kt-text] mb-5">Store information</h2>
        <p className="mb-3 text-sm">For review, include a contact person, business phone and email. You can save a draft and finish later.</p>
        <div className="space-y-4">
          <div>
            <Label htmlFor="sp_store_name" required>Business / store name</Label>
            <Input
              id="sp_store_name"
              value={fields.storeName}
              onChange={set("storeName")}
              placeholder="Your store name"
              error={errors.storeName}
              required
            />
          </div>
          <div>
            <Label htmlFor="sp_contact_person" required>Contact person</Label>
            <Input
              id="sp_contact_person"
              value={fields.contactPerson}
              onChange={set("contactPerson")}
              placeholder="Full name"
              error={errors.contactPerson}
              required
            />
          </div>
          <div>
            <Label htmlFor="sp_business_phone">Business phone</Label>
            <Input
              id="sp_business_phone"
              type="tel"
              value={fields.businessPhone}
              onChange={set("businessPhone")}
              placeholder="+27 11 123 4567"
              error={errors.businessPhone}
            />
          </div>
          <div>
            <Label htmlFor="sp_business_email">Business email</Label>
            <Input
              id="sp_business_email"
              type="email"
              value={fields.businessEmail}
              onChange={set("businessEmail")}
              placeholder="store@example.com"
              error={errors.businessEmail}
            />
          </div>
        </div>
      </div>

      <div id="trading-hours" className="scroll-mt-24 space-y-3">
      {!defaultValues?.operatingHours && <div className="rounded-lg border p-3 text-sm">
        <p>No trading hours have been saved yet. Edit the suggested hours or confirm them below. Leave this unchecked to save only your contact details.</p>
        <label className="mt-2 flex items-center gap-2 font-medium">
          <input type="checkbox" checked={saveHours} onChange={e => { setSaved(false); setSaveHours(e.target.checked); }} />
          Save this schedule as my trading hours
        </label>
      </div>}
      <StoreOperatingHoursFields
        value={operatingHours}
        onChange={value => { setSaved(false); setSaveHours(true); setOperatingHours(value); }}
        idPrefix="sp"
        errors={Object.entries(errors).filter(([key]) => key.startsWith("operatingHours"))}
      />
      </div>

      <div>
        <h2 className="text-sm font-bold text-[--kt-text] mb-4">Login / account email</h2>
        <Input
          id="sp_user_email"
          type="email"
          value={userEmail ?? ""}
          readOnly
          disabled
          helpText="Login email cannot be changed here."
        />
      </div>

      {serverError && (
        <p className="text-sm text-[--kt-red]" role="alert">{serverError}</p>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" variant="primary" size="md" loading={loading}>
          Save changes
        </Button>
        {saved && (
          <span role="status" className="text-sm text-[--kt-green] font-medium">Changes saved</span>
        )}
        {saved && showReviewLink && <a href="#profile-review" className="text-sm underline">Return to profile review</a>}
      </div>
      {saved && pickupFeedback && <p role="status" className="text-sm">{pickupFeedback.message}{pickupFeedback.checkedAt && <> Checked {new Date(pickupFeedback.checkedAt).toLocaleString("en-ZA", { timeZone: "Africa/Johannesburg" })} SAST.</>} <a href="#pickup-address" className="underline">Review pickup address</a></p>}
      </fieldset>
    </form>
  );
}
