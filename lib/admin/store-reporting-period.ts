import {
  dashboardWindow, johannesburgDateKey, johannesburgDateRange, parseDashboardPeriod,
} from "@/lib/dashboard-insights/dashboard-period";
import type { DashboardPeriod } from "@/lib/dashboard-insights/types";

export type StoreReportPeriod = DashboardPeriod | "THIS_WEEK" | "THIS_MONTH";
export type StoreReportingRange = { from: string; to: string };

export function parseStoreReportPeriod(value?: string): StoreReportPeriod {
  return value === "THIS_WEEK" || value === "THIS_MONTH" ? value : parseDashboardPeriod(value);
}

export function parseStoreReportingRange(from?: string, to?: string, now = new Date()): StoreReportingRange | null {
  if (!from || !to) return null;
  try {
    const { start } = johannesburgDateRange(from, to);
    return start > now ? null : { from, to };
  } catch {
    return null;
  }
}

export function storeReportWindow(period: StoreReportPeriod, now: Date, range?: StoreReportingRange | null) {
  const custom = range ? parseStoreReportingRange(range.from, range.to, now) : null;
  if (!custom && period !== "THIS_WEEK" && period !== "THIS_MONTH") {
    return { ...dashboardWindow(period, now), custom: null };
  }
  const today = johannesburgDateKey(now);
  // Work with the local calendar date even when the server is still on Sunday.
  const monday = new Date(today + "T00:00:00Z");
  monday.setUTCDate(monday.getUTCDate() - (monday.getUTCDay() + 6) % 7);
  const from = custom?.from ?? (period === "THIS_MONTH" ? today.slice(0, 8) + "01" : monday.toISOString().slice(0, 10));
  const to = custom && custom.to < today ? custom.to : today;
  const { start, end } = johannesburgDateRange(from, to);
  return {
    start, end: new Date(Math.min(now.getTime(), end.getTime() - 1)), custom,
    label: `${from} – ${to} · Johannesburg`,
  };
}
