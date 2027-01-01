import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ getStoreDetail: vi.fn(), setStoreStatus: vi.fn() }));
vi.mock("@/lib/services/admin-stores.service", () => ({
  ...mocks, StoreStatusConflict: class extends Error {}, StoreActivationReadinessError: class extends Error {},
}));
vi.mock("@/lib/admin/store-checkout-certification.service", () => ({ StoreCertificationError: class extends Error {} }));
vi.mock("@/lib/auth/admin-api", () => ({ requireAdminApiPermission: async () => ({ user: { id: "reviewer" } }) }));
vi.mock("@/lib/security/request-origin", () => ({ enforceSameOriginRequest: async () => null }));
import { PATCH } from "@/app/api/admin/stores/[id]/status/route";
import { StoreStatusConflict } from "@/lib/services/admin-stores.service";
const updatedAt = new Date("2026-12-31T09:00:00.000Z");
const send = (body: unknown) => PATCH(new NextRequest("https://example.test/api/admin/stores/shop/status", {
  method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
}), { params: Promise.resolve({ id: "shop" }) });

it.each(["SUSPENDED", "DISABLED"])("never converts an old approval into reinstatement of a %s store", async status => {
  mocks.getStoreDetail.mockResolvedValue({ status, updatedAt });
  expect((await send({ status: "ACTIVE" })).status).toBe(409);
  expect(mocks.setStoreStatus).not.toHaveBeenCalled();
  mocks.setStoreStatus.mockResolvedValue({ id: "shop", status: "ACTIVE" });
  expect((await send({ status: "ACTIVE", expectedStatus: status, expectedUpdatedAt: updatedAt.toISOString() })).status).toBe(200);
  expect(mocks.setStoreStatus).toHaveBeenCalledWith("shop", "ACTIVE", expect.objectContaining({
    expectedStatus: status, expectedUpdatedAt: updatedAt.toISOString(), actorUserId: "reviewer",
  }));
});

it("keeps initial approvals compatible and reports conflicts detected under the store lock", async () => {
  mocks.getStoreDetail.mockResolvedValue({ status: "PENDING", updatedAt });
  mocks.setStoreStatus.mockRejectedValueOnce(new StoreStatusConflict());
  expect((await send({ status: "ACTIVE" })).status).toBe(409);
  expect(mocks.setStoreStatus).toHaveBeenCalledWith("shop", "ACTIVE", expect.objectContaining({
    expectedStatus: "PENDING", expectedUpdatedAt: updatedAt.toISOString(),
  }));
});
