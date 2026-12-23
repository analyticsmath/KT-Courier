import { describe, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
const mocks = vi.hoisted(() => ({
  user: vi.fn(), store: vi.fn(), override: vi.fn(), authority: vi.fn(), contract: vi.fn(),
}));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: mocks.user }));
vi.mock("@/lib/db/prisma", () => ({ prisma: {
  store: { findUnique: mocks.store }, userPermission: { findFirst: mocks.override },
  subscriptionStoreBillingAuthority: { findFirst: mocks.authority }, subscriptionContract: { findUnique: mocks.contract },
} }));
import { requireSubscriptionStoreActor, requireSubscriptionStoreReference } from "@/lib/subscriptions/api-policy";
describe("store membership actions preserve the selected workspace", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.user.mockResolvedValue({ id: "owner" });
    mocks.store.mockResolvedValue({ ownerUserId: "owner" });
    mocks.override.mockResolvedValue(null);
    mocks.authority.mockResolvedValue(null);
    mocks.contract.mockResolvedValue({ storeId: "shop-a" });
  });
  const request = (query: string) => new NextRequest("https://example.test/api/store/subscription/member/pause" + query);
  it("accepts an owned membership in the selected workspace", async () => {
    expect((await requireSubscriptionStoreReference(request("?storeId=shop-a"), "member")).response).toBeNull();
    expect(mocks.store).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "shop-a" } }));
  });
  it("rejects a membership reference from another store even for the owner", async () => {
    const result = await requireSubscriptionStoreReference(request("?storeId=shop-b"), "member");
    expect(result.response?.status).toBe(404);
    expect(mocks.store).not.toHaveBeenCalled();
  });
  it("rejects ambiguous repeated context and preserves permission denial", async () => {
    expect((await requireSubscriptionStoreActor(request("?storeId=shop-a&storeId=shop-b"), "shop-a")).response?.status).toBe(404);
    mocks.override.mockResolvedValue({ effect: "DENY" });
    expect((await requireSubscriptionStoreActor(request("?storeId=shop-a"), "shop-a")).response?.status).toBe(404);
  });
});
