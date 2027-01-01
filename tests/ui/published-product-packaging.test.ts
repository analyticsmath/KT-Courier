import { isValidElement, type ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ permission: vi.fn() }));
vi.mock("@/lib/client-platform/business-auth", () => ({ requireBusinessPage: async () => {} }));
vi.mock("@/lib/services/catalog-page.service", () => ({ getCurrentStoreForCatalogPage: async () => ({ store: { id: "store" } }) }));
vi.mock("@/lib/services/catalog-product.service", () => ({ getStoreCatalogProduct: async () => ({ publicReference: "CP-published", sourceStoreId: "store", scope: "STORE_PRIVATE", title: "Published apples", status: "ACTIVE", moderationStatus: "APPROVED", publicationStatus: "PUBLISHED", primaryCategory: { path: "/groceries" }, variants: [], media: [], offers: [{ publicReference: "CO-apples", storeSku: "APPLES" }], brand: null }) }));
vi.mock("@/lib/services/catalog-packaging.service", async importActual => ({
  ...await importActual<typeof import("@/lib/services/catalog-packaging.service")>(),
  listCatalogPackagingForOffers: async () => [{
    offerReference: "CO-apples", storeId: "store", actorUserId: "reviewer", source: "SUPER_ADMIN",
    lengthCm: 12, widthCm: 10, heightCm: 8, weightKg: 1, description: "One box of apples",
    revision: "7b6c033a-340a-4888-9319-876fca284f87", submittedAt: "2026-12-31T12:00:00Z",
  }],
}));
vi.mock("@/lib/commercial/parcel-profiles", () => ({ publicParcelProfiles: async () => [] }));
vi.mock("@/lib/catalog/catalog-auth", () => ({ requireStoreCatalogPermission: mocks.permission }));
import Page from "@/app/(store)/store/catalog/products/[publicReference]/page";
import { StorePackagingManager } from "@/components/catalog/StorePackagingManager";
import { StoreCatalogProductActions } from "@/components/catalog/StoreCatalogProductActions";
function includes(node: ReactNode, type: unknown): boolean {
  if (Array.isArray(node)) return node.some(child => includes(child, type));
  if (!isValidElement<{ children?: ReactNode }>(node)) return false;
  return node.type === type || includes(node.props.children, type);
}
beforeEach(() => mocks.permission.mockReset());
it("offers packaging submission on an already published product without opening draft editing", async () => { mocks.permission.mockResolvedValue({ store: { id: "store" }, user: { id: "owner" } }); const page = await Page({ params: Promise.resolve({ publicReference: "CP-published" }) }); expect(includes(page, StorePackagingManager)).toBe(true); expect(includes(page, StoreCatalogProductActions)).toBe(false); expect(mocks.permission).toHaveBeenCalledTimes(1); });
it("keeps packaging controls hidden when catalog management is denied", async () => { mocks.permission.mockResolvedValue({ response: { status: 403 } }); const page = await Page({ params: Promise.resolve({ publicReference: "CP-published" }) }); expect(includes(page, StorePackagingManager)).toBe(false); });

it("passes the selected delivery offer and measurements without internal reviewer identity", async () => {
  mocks.permission.mockResolvedValue({ store: { id: "store" }, user: { id: "owner" } });
  const page = await Page({ params: Promise.resolve({ publicReference: "CP-published" }),
    searchParams: Promise.resolve({ packageOffer: "CO-apples" }) });
  function findManager(node: ReactNode): unknown {
    if (Array.isArray(node)) return node.map(findManager).find(Boolean);
    if (!isValidElement<{ children?: ReactNode }>(node)) return undefined;
    return node.type === StorePackagingManager ? node.props : findManager(node.props.children);
  }
  const props = findManager(page);
  expect(props).toMatchObject({ preferredOffer: "CO-apples", initial: [{ source: "SUPER_ADMIN", weightKg: 1 }] });
  expect(JSON.stringify(props)).not.toContain("actorUserId");
});
