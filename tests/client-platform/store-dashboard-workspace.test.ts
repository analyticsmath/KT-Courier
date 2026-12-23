import { beforeEach, describe, expect, it, vi } from "vitest";
const mock = vi.hoisted(() => ({ access: vi.fn(), user: vi.fn(), count: vi.fn(), first: vi.fn() }));
vi.mock("@/lib/client-platform/store-access", () => ({ storeAccess: mock.access }));
vi.mock("@/lib/db/prisma", () => ({ prisma: {
  user: { findUnique: mock.user }, store: { findFirst: mock.first }, order: { count: mock.count },
} }));
import { getStoreDashboardData } from "@/lib/services/stores.service";
describe("store dashboard workspace", () => {
  beforeEach(() => { vi.resetAllMocks(); mock.user.mockResolvedValue({ id: "owner" }); mock.count.mockResolvedValue(2); });
  it("uses the authorized selection and does not aggregate another owned store", async () => {
    mock.access.mockResolvedValue({ store: { id: "second-store" } });
    const result = await getStoreDashboardData("owner");
    expect(result.store.id).toBe("second-store");
    expect(mock.count).toHaveBeenCalledWith({ where: { storeId: "second-store" } });
    expect(mock.first).not.toHaveBeenCalled();
  });
  it("never loads dashboard data when workspace access has been revoked", async () => {
    mock.access.mockRejectedValue(new Error("No access"));
    await expect(getStoreDashboardData("owner")).rejects.toThrow("No access");
    expect(mock.user).not.toHaveBeenCalled();
    expect(mock.count).not.toHaveBeenCalled();
  });
});
