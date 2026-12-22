import { z } from "zod";
import { johannesburgDateKey, johannesburgDayStart } from "@/lib/dashboard-insights/dashboard-period";

const time = z.string().regex(/^(?:[01]\d|2[0-3]):(?:00|30)$/);
const date = z.string().refine(value => {
  try { johannesburgDayStart(value); return true; } catch { return false; }
}, "Enter a valid South African calendar date.");
export const CollectionScheduleSchema = z.object({
  weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7).refine(days => new Set(days).size === days.length, "Choose unique collection days."),
  opens: time,
  closes: z.union([time, z.literal("24:00")]),
  capacityPerSlot: z.number().int().min(1).max(1000),
  leadHours: z.number().int().min(1).max(168),
  advanceDays: z.number().int().min(1).max(90),
  closedDates: z.array(date).max(366).refine(days => new Set(days).size === days.length, "Closure dates must be unique."),
}).strict().refine(s => s.opens < s.closes, { path: ["closes"], message: "The collection window must close after opening." });
export type CollectionSchedule = z.infer<typeof CollectionScheduleSchema>;

export const COLLECTION_SLOT_MINUTES = 30;
export const COLLECTION_SLOT_MS = COLLECTION_SLOT_MINUTES * 60_000;

export function collectionSlot(policy: CollectionSchedule, at: Date, now = new Date()): { start: Date; end: Date } | null {
  if (!Number.isFinite(at.getTime()) || at.getTime() % COLLECTION_SLOT_MS !== 0) return null;
  if (at.getTime() < now.getTime() + policy.leadHours * 3_600_000) return null;
  if (at.getTime() >= johannesburgDayStart(johannesburgDateKey(now)).getTime() + (policy.advanceDays + 1) * 86_400_000) return null;
  const key = johannesburgDateKey(at);
  if (policy.closedDates.includes(key)) return null;
  const day = new Date(key + "T00:00:00Z").getUTCDay() || 7;
  if (!policy.weekdays.includes(day)) return null;
  const start = johannesburgDayStart(key);
  const mins = (at.getTime() - start.getTime()) / 60_000;
  const minuteOfDay = (v: string) => { const [h, m] = v.split(":").map(Number); return h * 60 + m; };
  if (mins < minuteOfDay(policy.opens) || mins + COLLECTION_SLOT_MINUTES > minuteOfDay(policy.closes)) return null;
  return { start: at, end: new Date(at.getTime() + COLLECTION_SLOT_MS) };
}
