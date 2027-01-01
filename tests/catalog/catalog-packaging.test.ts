import { beforeEach, describe, expect, it, vi } from "vitest";
import { CatalogPackagingSchema } from "@/lib/validation/catalog-packaging";
const mocks = vi.hoisted(() => ({ findFirst: vi.fn(), findUnique: vi.fn(), findMany: vi.fn(), upsert: vi.fn(), create: vi.fn() }));
vi.mock("@/lib/commercial/parcel-profiles", () => ({ publicParcelProfiles: async () => [{ lengthCm: 70, widthCm: 50, heightCm: 50, maximumWeightKg: 30 }] }));
vi.mock("@/lib/db/prisma", () => ({ prisma: { systemSetting: { findUnique: mocks.findUnique, findMany: mocks.findMany } } }));
import { listStorePackagingPage, saveCatalogPackaging, findCatalogPackagingDeclaration, listCatalogPackagingForOffers, listCatalogPackagingPage } from "@/lib/services/catalog-packaging.service";
const input = { lengthCm: 20, widthCm: 15, heightCm: 5, weightKg: 1.2, description: "One sealed package including protective padding." };
beforeEach(() => vi.clearAllMocks());
describe("vendor package evidence", () => {
  it("keeps internal IDs out of the vendor view of an owner measurement", async () => {
    const key = "vendor_catalog_packaging:CO-101";
    const unit = { ...input, source: "SUPER_ADMIN", offerReference: "CO-101", revision: crypto.randomUUID(), submittedAt: new Date().toISOString() };
    mocks.findMany.mockResolvedValueOnce([{ key }]).mockResolvedValueOnce([
      { key, value: { ...unit, storeId: "seller", actorUserId: "internal-reviewer" } },
    ]);
    expect((await listStorePackagingPage("seller")).declarations).toEqual([unit]);
  });
  it("paginates only the selected vendor’s declarations and validates each returned key", async () => {
    const keys = Array.from({ length: 101 }, (_, index) => ({ key: "vendor_catalog_packaging:CO-" + (100 + index) }));
    mocks.findMany.mockResolvedValueOnce(keys).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const first = await listStorePackagingPage("seller");
    expect(first.nextCursor).toBe("CO-199");
    await listStorePackagingPage("seller", first.nextCursor!);
    expect(mocks.findMany.mock.calls[2][0]).toMatchObject({
      where: { value: { path: ["storeId"], equals: "seller" }, key: { gt: "vendor_catalog_packaging:CO-199" } },
      take: 101,
    });
  });
  it("retrieves the exact vendor revision outside the newest 500 global records", async () => {
    const declaration = { ...input, offerReference: "CO-older", storeId: "store-a", actorUserId: "vendor-a", revision: "b8a51352-1fc0-4d80-9e84-6ef7618d6e31", submittedAt: "2026-10-25T08:00:00.000Z" };
    mocks.findUnique.mockResolvedValue({ value: declaration });
    await expect(findCatalogPackagingDeclaration(declaration.offerReference, declaration.revision)).resolves.toEqual(declaration);
    expect(mocks.findUnique).toHaveBeenCalledWith({ where: { key: "vendor_catalog_packaging:CO-older" } });
    await expect(findCatalogPackagingDeclaration(declaration.offerReference, "57e9e062-1de2-4c1e-94dd-a205d57b0afb")).resolves.toBeNull();
    mocks.findUnique.mockResolvedValue({ value: { ...declaration, offerReference: "CO-foreign" } });
    await expect(findCatalogPackagingDeclaration(declaration.offerReference, declaration.revision)).resolves.toBeNull();
    mocks.findUnique.mockResolvedValue({ value: { ...declaration, weightKg: -10 } });
    await expect(findCatalogPackagingDeclaration(declaration.offerReference, declaration.revision)).resolves.toBeNull();
  });
  it("batch-resolves only valid packaging declarations owned by the target store", async () => {
    const valid = { ...input, offerReference: "CO-valid", storeId: "store-a", actorUserId: "vendor-a", revision: "rev-a", submittedAt: "2026-10-25T08:00:00.000Z" };
    mocks.findMany.mockResolvedValue([
      { key: "vendor_catalog_packaging:CO-valid", value: valid },
      { key: "vendor_catalog_packaging:CO-foreign", value: { ...valid, offerReference: "CO-foreign", storeId: "store-b" } },
      { key: "vendor_catalog_packaging:CO-invalid", value: { ...valid, offerReference: "CO-invalid", weightKg: -1 } },
    ]);
    await expect(listCatalogPackagingForOffers("store-a", ["CO-valid", "CO-foreign", "CO-invalid"])).resolves.toEqual([valid]);
    expect(mocks.findMany).toHaveBeenCalledWith({
      where: { key: { in: ["vendor_catalog_packaging:CO-valid", "vendor_catalog_packaging:CO-foreign", "vendor_catalog_packaging:CO-invalid"] } },
      select: { key: true, value: true },
    });
  });
  it("paginates vendor submissions so older submissions remain discoverable", async () => {
    const pages = Array.from({ length: 101 }, (_, index) => ({
      id: `page-${index}`,
      value: { ...input, offerReference: `offer-${index}`, storeId: "store", actorUserId: "vendor", revision: `rev-${index}`, submittedAt: "2026-10-25T08:00:00.000Z" },
    }));
    mocks.findMany.mockResolvedValueOnce(pages).mockResolvedValueOnce([{
      id: "last-page", value: { ...input, offerReference: "last-offer", storeId: "store", actorUserId: "vendor", revision: "last-revision", submittedAt: "2026-10-25T08:00:00.000Z" },
    }]);
    const first = await listCatalogPackagingPage();
    expect(first.declarations).toHaveLength(100);
    expect(first.nextCursor).toBe("page-99");
    const second = await listCatalogPackagingPage(first.nextCursor!);
    expect(second.declarations).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    expect(mocks.findMany.mock.calls[1][0]).toMatchObject({ cursor: { id: "page-99" }, skip: 1, take: 101 });
  });
  it("rejects invalid measurements and unsupported precision", () => { for (const lengthCm of [0, -1, Infinity, 1001, 1.12345]) expect(CatalogPackagingSchema.safeParse({ ...input, lengthCm }).success).toBe(false); expect(CatalogPackagingSchema.safeParse(input).success).toBe(true); });
  it("rejects packages beyond configured courier limits", async () => { await expect(saveCatalogPackaging("store", "actor", "CO-test", { ...input, lengthCm: 71 }, {} as never)).rejects.toMatchObject({ code: "PACKAGE_LIMIT_EXCEEDED" }); expect(mocks.upsert).not.toHaveBeenCalled(); });
  it("checks store ownership before writing package evidence", async () => { mocks.findFirst.mockResolvedValue(null); const tx = { storeCatalogOffer: { findFirst: mocks.findFirst }, systemSetting: { upsert: mocks.upsert }, adminActivityLog: { create: mocks.create } }; await expect(saveCatalogPackaging("wrong-store", "actor", "CO-test", input, tx as never)).rejects.toMatchObject({ code: "CATALOG_OWNERSHIP_DENIED" }); expect(mocks.upsert).not.toHaveBeenCalled(); });
  it("records measurements as a new auditable declaration without commercial approval", async () => { mocks.findFirst.mockResolvedValue({ id: "offer-id" }); const tx = { storeCatalogOffer: { findFirst: mocks.findFirst }, systemSetting: { upsert: mocks.upsert }, adminActivityLog: { create: mocks.create } }; const first = await saveCatalogPackaging("store", "actor", "CO-test", input, tx as never); const second = await saveCatalogPackaging("store", "actor", "CO-test", input, tx as never); expect(first.revision).not.toBe(second.revision); expect(first).not.toHaveProperty("approvedByUserId"); expect(mocks.upsert.mock.calls[0][0].create.value).toMatchObject({ ...input, storeId: "store", actorUserId: "actor" }); expect(mocks.create).toHaveBeenCalledTimes(2); });
});
