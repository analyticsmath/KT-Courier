import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  storeAccess: vi.fn(),
  actor: vi.fn(),
  count: vi.fn(),
  permission: vi.fn(),
}));

vi.mock("@/lib/client-platform/store-access", () => ({ storeAccess: mocks.storeAccess }));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: vi.fn() }));
vi.mock("@/lib/db/prisma", () => ({
  prisma: { user: { findUnique: mocks.actor }, permission: { count: mocks.count, findUnique: mocks.permission } },
}));

import { requireStoreOrderActor } from "@/lib/store-orders/store-order-auth";

describe("marketplace fulfilment workspace authorization", () => {
  const input = { actorUserId: "shared-actor", storeId: "store-b", permission: "store_orders.accept" as const };

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.actor.mockResolvedValue({ id: "shared-actor", role: "STORE", status: "ACTIVE" });
    mocks.count.mockResolvedValue(1);
    mocks.permission.mockResolvedValue({ rolePermissions: [{ enabled: true }], userPermissions: [] });
    mocks.storeAccess.mockResolvedValue({ store: { id: "store-b", status: "ACTIVE" } });
  });

  it("authorizes the exact order workspace even for an actor with multiple memberships", async () => {
    await expect(requireStoreOrderActor(input)).resolves.toBeUndefined();
    expect(mocks.storeAccess).toHaveBeenCalledWith("shared-actor", "orders", "store-b");
  });

  it.each([
    { id: "store-a", status: "ACTIVE" },
    { id: "store-b", status: "SUSPENDED" },
  ])("rejects access to a mismatched or inactive workspace: %j", async (store) => {
    mocks.storeAccess.mockResolvedValue({ store });
    await expect(requireStoreOrderActor(input)).rejects.toMatchObject({ code: "STORE_ORDER_ACCESS_DENIED" });
  });

  it("rejects a revoked workspace membership", async () => {
    mocks.storeAccess.mockRejectedValue(new Error("Not a member"));
    await expect(requireStoreOrderActor(input)).rejects.toMatchObject({ code: "STORE_ORDER_ACCESS_DENIED" });
  });

  it("rejects an explicit order permission denial", async () => {
    mocks.permission.mockResolvedValue({
      rolePermissions: [{ enabled: true }],
      userPermissions: [{ effect: "DENY" }],
    });
    await expect(requireStoreOrderActor(input)).rejects.toMatchObject({ code: "STORE_ORDER_ACCESS_DENIED" });
  });
});
