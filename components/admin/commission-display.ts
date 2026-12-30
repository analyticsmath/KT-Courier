const sast = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Africa/Johannesburg", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit",
});
export const planDate = (date: string) => sast.format(new Date(date));
export const planLabel = (code: string) => code.slice(0, 1) + code.slice(1).toLowerCase().replaceAll("_", " ");
export function planScope(key: string, names: ReadonlyMap<string, string>) {
  if (key === "GLOBAL:COURIER_ORDER") return "Courier orders";
  if (key === "QA:COURIER_ORDER") return "Test courier orders (QA)";
  if (key.startsWith("STORE:")) return names.get(key.slice(6)) ?? "Store · " + key.slice(6);
  if (key.startsWith("PROMOTER:")) return "KT50 · " + key.slice(9);
  return key;
}

// South African operations use SAST (UTC+02:00) throughout the year. Inputs
// deliberately do not depend on the reviewing administrator's device timezone.
export function planInstant(local: string, original?: string | null) {
  if (original && local === planInput(original)) return original;
  return new Date(local + "+02:00").toISOString();
}

export function planInput(instant: string) {
  return new Date(Date.parse(instant) + 2 * 60 * 60 * 1000).toISOString().slice(0, 16);
}
