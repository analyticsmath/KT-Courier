"use client";

import { Input } from "@/components/ui/Input";
import { Label } from "@/components/ui/Label";
import { STORE_WEEKDAYS, type StoreOperatingHours, type StoreWeekday } from "@/lib/qa-acceptance/operating-hours";

const WEEKDAY_DISPLAY: Record<StoreWeekday, string> = {
  monday: "Monday",
  tuesday: "Tuesday",
  wednesday: "Wednesday",
  thursday: "Thursday",
  friday: "Friday",
  saturday: "Saturday",
  sunday: "Sunday",
};

/** Shared schedule editor; no persistence or authority of its own. */
export function StoreOperatingHoursFields({ value, onChange, idPrefix, errors = [] }: {
  value: StoreOperatingHours;
  onChange: (value: StoreOperatingHours) => void;
  idPrefix: string;
  errors?: [string, string][];
}) {
  function updateDaySchedule(day: StoreWeekday, patch: Partial<{ closed: boolean; open: string; close: string }>) {
    onChange({ ...value, days: { ...value.days, [day]: { ...value.days[day], ...patch } } });
  }
  return (
      <div>
        <h2 className="text-sm font-bold text-[--kt-text] mb-2">Trading &amp; collection hours ({value.timezone})</h2>
        <p className="text-xs text-[--kt-text-soft] mb-4">Confirm actual trading days and courier collection notes. An earlier closing time means the next day. All times are SAST.</p>
        {errors.map(([field, message]) => <p key={field} role="alert" className="text-sm text-[--kt-red]">{field.replace(/^operatingHours\.?/, "")}: {message}</p>)}
        <div className="space-y-3 rounded-xl border border-[--kt-border] p-4">
          {STORE_WEEKDAYS.map((day) => {
            const slot = value.days[day];
            return (
              <div key={day} className="grid grid-cols-1 gap-2 sm:grid-cols-[130px_90px_1fr_1fr] sm:items-center">
                <span className="text-xs font-semibold text-[--kt-text]">{WEEKDAY_DISPLAY[day]}</span>
                <label className="inline-flex items-center gap-2 text-xs text-[--kt-text-soft]">
                  <input
                    type="checkbox"
                    aria-label={WEEKDAY_DISPLAY[day] + " open"}
                    checked={!slot.closed}
                    onChange={(e) =>
                      updateDaySchedule(day, {
                        closed: !e.target.checked,
                        ...(!e.target.checked ? { open: undefined, close: undefined } : (!slot.open || !slot.close)
                          ? { open: "08:00", close: "17:00" }
                          : {}),
                      })
                    }
                  />
                  Open
                </label>
                <Input
                  id={`${idPrefix}_hours_${day}_open`}
                  type="time"
                  aria-label={`${WEEKDAY_DISPLAY[day]} open time`}
                  disabled={slot.closed}
                  value={slot.closed ? "" : (slot.open ?? "08:00")}
                  onChange={(e) => updateDaySchedule(day, { open: e.target.value })}
                />
                <Input
                  id={`${idPrefix}_hours_${day}_close`}
                  type="time"
                  aria-label={`${WEEKDAY_DISPLAY[day]} close time`}
                  disabled={slot.closed}
                  value={slot.closed ? "" : (slot.close ?? "17:00")}
                  onChange={(e) => updateDaySchedule(day, { close: e.target.value })}
                />
              </div>
            );
          })}
          <div className="pt-2">
            <Label htmlFor={`${idPrefix}_collection_note`}>Collection window note</Label>
            <Input
              id={`${idPrefix}_collection_note`}
              value={value.collectionWindowNote ?? ""}
              onChange={(e) => onChange({ ...value, collectionWindowNote: e.target.value })}
              placeholder="Courier collection Monday to Friday, 09:00 to 16:30 SAST."
            />
          </div>
        </div>
      </div>
  );
}
