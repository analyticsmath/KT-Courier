import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
const mocks = vi.hoisted(() => ({
  user: vi.fn(),
  storeAccess: vi.fn(),
  findFirst: vi.fn(),
  upload: vi.fn(),
  rebuild: vi.fn(),
}));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: mocks.user }));
vi.mock("@/lib/client-platform/store-access", () => ({ storeAccess: mocks.storeAccess }));
vi.mock("@/lib/client-platform/catalog-image-upload", () => ({ uploadNormalizedStoreImage: mocks.upload }));
vi.mock("@/lib/services/storefront-store.service", () => ({ rebuildStorefrontStoreDocument: mocks.rebuild }));
vi.mock("@/lib/db/prisma", () => ({ prisma: { catalogMediaAsset: { findFirst: mocks.findFirst } } }));
import { GET, POST, DELETE } from "@/app/api/store/profile-media/route";
const request = (method: string) => new NextRequest("https://ktcouriers.com/api/store/profile-media", { method });
beforeEach(() => {
  vi.resetAllMocks();
  mocks.user.mockResolvedValue({ id: "worker-a", role: "CUSTOMER", status: "ACTIVE" });
  mocks.findFirst.mockResolvedValue({ publicReference: "CMA-IMAGE" });
});
describe("store branding scoped artwork access", () => {
  it.each([["marketing.artwork"], ["settings"], ["marketing"]])("allows authorized %s staff to view only their own business logo and hero", async permission => {
    mocks.storeAccess.mockResolvedValue({ store: { id: "store-a" }, owner: false, permissions: [permission] });
    const result = await GET(request("GET"));
    expect(result.status).toBe(200);
    expect(mocks.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ ownerStoreId: "store-a", ownerType: "STORE", purpose: "STORE_HERO" }) }));
  });
  it.each(["marketing.advertising", "marketing.funding", "finance.reports", "orders"])("denies %s alone before viewing, uploading or deleting branding", async permission => {
    mocks.storeAccess.mockResolvedValue({ store: { id: "store-a" }, owner: false, permissions: [permission] });
    expect((await GET(request("GET"))).status).toBe(403);
    expect((await POST(request("POST"))).status).toBe(403);
    expect((await DELETE(request("DELETE"))).status).toBe(403);
    expect(mocks.findFirst).not.toHaveBeenCalled();
    expect(mocks.upload).not.toHaveBeenCalled();
  });
  it("uses the existing normalized and scoped branding media upload authority", async () => {
    mocks.storeAccess.mockResolvedValue({ store: { id: "store-a" }, owner: false, permissions: ["marketing.artwork"] });
    mocks.upload.mockResolvedValue(new Response(null, { status: 201 }));
    expect((await POST(request("POST"))).status).toBe(201);
    expect(mocks.upload).toHaveBeenCalledWith(expect.anything(), "worker-a", "store-a", ["STORE_LOGO", "STORE_HERO"]);
    expect(mocks.rebuild).toHaveBeenCalledWith("store-a");
  });
});
