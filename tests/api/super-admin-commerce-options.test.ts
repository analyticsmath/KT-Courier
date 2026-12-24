import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(), limit: vi.fn(), stores: vi.fn(), products: vi.fn(), offers: vi.fn(),
}));
vi.mock("@/lib/auth/admin-api", () => ({ requireSuperAdminApi: mocks.auth }));
vi.mock("@/lib/db/prisma", () => ({ prisma: {
  store: { findMany: mocks.stores }, catalogProduct: { findMany: mocks.products }, storeCatalogOffer: { findMany: mocks.offers },
} }));
vi.mock("@/lib/security/rate-limit", () => ({ checkIpRateLimit: mocks.limit, RATE_LIMITS: { CATALOG_MUTATION: {} } }));
vi.mock("@/lib/security/request-origin", () => ({ enforceSameOriginRequest: async () => null }));
import { POST } from "@/app/api/admin/super-admin/commerce/route";

const query = (params: string) => POST(new NextRequest("https://example.test/api/admin/super-admin/commerce?lookup=options", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify(Object.fromEntries(new URLSearchParams(params))),
}));
beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: "owner", role: "SUPER_ADMIN" } });
  mocks.limit.mockResolvedValue({ ok: true });
});

describe("managed catalog option lookup", () => {
  it("checks the session, request budget and store before accessing data", async () => {
    mocks.auth.mockResolvedValueOnce({ response: NextResponse.json({}, { status: 403 }) });
    expect((await query("kind=products&storeId=abc")).status).toBe(403);
    expect(mocks.limit).not.toHaveBeenCalled();
    mocks.limit.mockResolvedValueOnce({ ok: false });
    expect((await query("kind=products&storeId=abc")).status).toBe(429);
    expect((await query("kind=products")).status).toBe(422);
    expect((await query("kind=products&storeId=abc&page=-1")).status).toBe(422);
    expect((await query("action=CREATE_STORE&data=ignored")).status).toBe(422);
    expect(mocks.products).not.toHaveBeenCalled();
  });
  it("reaches stores beyond 150 with stable ordering and bounded private responses", async () => {
    mocks.stores.mockResolvedValue(Array.from({ length: 31 }, (_, i) => ({
      id: "id" + i, name: "Shop", slug: "shop" + i, status: "ACTIVE", contactEmail: "private@example.test",
    })));
    const res = await query("kind=stores&search=Shop&page=6");
    expect(mocks.stores).toHaveBeenCalledWith(expect.objectContaining({
      take: 31, skip: 150, orderBy: [{ name: "asc" }, { id: "asc" }],
    }));
    expect(res.headers.get("Cache-Control")).toContain("no-store");
    const data = await res.json();
    expect(data.hasNext).toBe(true);
    expect(data.items).toHaveLength(30);
    expect(data.items[0]).toEqual({ value: "id0", label: "Shop · /shop0 (active)" });
  });
  it("applies store ownership and editable status before paging products and priced options", async () => {
    mocks.products.mockResolvedValue([]);
    mocks.offers.mockResolvedValue([]);
    await query("kind=products&storeId=target&page=11&search=apples");
    expect(mocks.products.mock.calls[0][0]).toMatchObject({
      skip: 300, where: { scope: "STORE_PRIVATE", sourceStoreId: "target", status: { in: ["DRAFT", "NEEDS_CHANGES"] } },
    });
    await query("kind=draftOffers&storeId=target&page=11");
    expect(mocks.offers.mock.calls[0][0]).toMatchObject({ skip: 300, where: { storeId: "target", status: "DRAFT" } });
  });
});
