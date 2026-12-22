import type { DashboardPeriod, DashboardWindow } from "./types";

export const DASHBOARD_TIMEZONE = "Africa/Johannesburg";
const DAY = 86_400_000;
const OFFSET = 2 * 3_600_000; // Johannesburg is UTC+02, with no daylight-saving transition.
/** SAST business-date keys and half-open ranges, independent of server/browser zone. */
export function johannesburgDateKey(at: Date = new Date()): string {
  if (!Number.isFinite(at.getTime())) throw new Error("Invalid business date");
  return new Date(at.getTime() + OFFSET).toISOString().slice(0, 10);
}
export function johannesburgDayStart(key: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) throw new Error("Invalid business date");
  const utc = new Date(key + "T00:00:00Z");
  if (!Number.isFinite(utc.getTime()) || utc.toISOString().slice(0, 10) !== key) throw new Error("Invalid business date");
  return new Date(utc.getTime() - OFFSET);
}
export function johannesburgDateRange(from: string, to: string) {
  const start = johannesburgDayStart(from);
  const end = new Date(johannesburgDayStart(to).getTime() + DAY);
  if (end <= start || end.getTime() - start.getTime() > 366 * DAY) throw new Error("Choose a valid range of up to 366 days.");
  return { start, end };
}
export function parseJohannesburgLocalTime(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) return null;
  try {
    const start = johannesburgDayStart(value.slice(0, 10));
    const [hour, minute] = value.slice(11).split(":").map(Number);
    return new Date(start.getTime() + (hour * 60 + minute) * 60_000);
  } catch { return null; }
}

export function parseDashboardPeriod(
  value: string | string[] | undefined,
): DashboardPeriod {
  return value === "TODAY" || value === "30_DAYS" || value === "12_WEEKS"
    ? value
    : "7_DAYS";
}
export function dashboardWindow(
  period: DashboardPeriod,
  now = new Date(),
): DashboardWindow {
  if (!Number.isFinite(now.getTime()))
    throw new Error("Invalid dashboard date");
  const midnight = johannesburgDayStart(johannesburgDateKey(now)).getTime();
  const days = { TODAY: 1, "7_DAYS": 7, "30_DAYS": 30, "12_WEEKS": 84 }[period];
  const start = new Date(midnight - (days - 1) * DAY);
  const end = new Date(now);
  const previousStart = new Date(
    start.getTime() - (end.getTime() - start.getTime()),
  );
  const formatter = new Intl.DateTimeFormat("en-ZA", {
    timeZone: DASHBOARD_TIMEZONE,
    day: "numeric",
    month: "short",
    year: "numeric",
  });
  return Object.freeze({
    period,
    start,
    end,
    previousStart,
    label: `${formatter.format(start)} – ${formatter.format(end)} · Johannesburg · through ${new Intl.DateTimeFormat("en-ZA", { timeZone: DASHBOARD_TIMEZONE, hour: "2-digit", minute: "2-digit" }).format(end)}`,
  });
}

/** Keep record timestamps aligned with dashboard periods and freshness clocks. */
export function formatDashboardDateTime(value: Date | string): string {
  return (
    new Intl.DateTimeFormat("en-GB", {
      timeZone: DASHBOARD_TIMEZONE,
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(value)) + " SAST"
  );
}
