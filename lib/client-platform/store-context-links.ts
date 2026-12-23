/** Store selection is navigation context, not authorization. The receiving
 * server must still revalidate ownership and employee permissions on every call. */
export function scopeStoreHref(href: string, storeId?: string | null): string {
  if (!storeId || !/^\/(?:store(?:\/|[?#]|$)|api\/store(?:\/|[?#]|$))/.test(href)) return href;
  const url = new URL(href, "https://workspace.invalid");
  url.searchParams.set("storeId", storeId);
  return url.pathname + url.search + url.hash;
}
/** Invoke at the time of a browser action, not module initialization. Tabs
 * remain independent and no mutable cookie or global selection is introduced. */
export function currentStoreScopedHref(href: string): string {
  if (typeof window === "undefined") return href;
  if (new URL(href, "https://workspace.invalid").searchParams.has("storeId")) return href;
  return scopeStoreHref(href, new URLSearchParams(window.location.search).get("storeId"));
}
