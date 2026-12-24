import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { PERMISSIONS } from "@/lib/auth/permission-keys";

const mocks = vi.hoisted(() => ({
  list: vi.fn(async () => ({ data: [], total: 51 })),
  authorize: vi.fn(async () => ({ id: "reviewer", role: "ADMIN" })),
  redirect: vi.fn((href: string) => { throw new Error(href); }),
}));
vi.mock("@/lib/auth/guards", () => ({ requireAdminPagePermission: mocks.authorize }));
vi.mock("@/lib/auth/permissions", () => ({ hasPermission: async () => false }));
vi.mock("@/lib/services/admin-stores.service", () => ({ listStores: mocks.list }));
vi.mock("@/lib/admin/store-application-follow-up", () => ({ readStoreApplicationFollowUpSummaries: async () => new Map() }));
vi.mock("@/lib/services/admin-store-operations.service", () => ({ parseStoreReportingRange: () => null }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
import AdminStoresPage from "@/app/(admin)/admin/stores/page";

describe("admin store directory navigation", () => {
  const query = { status: "LIVE", search: "A & B", minProducts: "2", maxOrders: "0", rating: "unrated", period: "7_DAYS" };
  it("forwards filters to the directory and keeps them in status and pagination links", async () => {
    const page = await AdminStoresPage({ searchParams: Promise.resolve({ ...query, page: "2" }) });
    expect(mocks.authorize).toHaveBeenCalledWith(PERMISSIONS.STORES_READ);
    expect(mocks.list).toHaveBeenCalledWith(expect.objectContaining({
      search: "A & B", page: 2, live: true, status: "ACTIVE", metrics: { minProducts: 2, maxOrders: 0, rating: "unrated" },
    }));
    const html = renderToStaticMarkup(page);
    const links = [...html.matchAll(/href="(\/admin\/stores\?[^"]+)"/g)].map(match =>
      Object.fromEntries(new URL(match[1].replaceAll("&amp;", "&"), "https://test.invalid").searchParams));
    expect(links).toContainEqual({ ...query, page: "3" });
    expect(links).toContainEqual({ ...query, status: "SUSPENDED" });
    expect(links).toContainEqual({ status: "LIVE", period: "7_DAYS" });
    expect(html).not.toContain("Prepare checkout certifications");
  });
  it("returns from a stale page to the last filtered page", async () => {
    await expect(AdminStoresPage({ searchParams: Promise.resolve({ ...query, page: "42" }) })).rejects.toThrow();
    const href = mocks.redirect.mock.calls.at(-1)?.[0];
    expect(Object.fromEntries(new URL(href!, "https://test.invalid").searchParams)).toEqual({ ...query, page: "3" });
  });
});
