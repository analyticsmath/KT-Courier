import { NextRequest } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({ auth: vi.fn(), approve: vi.fn(), activate: vi.fn() }));
vi.mock("@/lib/auth/admin-api", () => ({ requireAdminApiPermission: hooks.auth }));
vi.mock("@/lib/auth/permissions", () => ({ hasPermission: hooks.approve }));
vi.mock("@/lib/store-orders/operational-policy.service", () => ({ activateStoreOrderOperationalPolicy: hooks.activate }));
vi.mock("@/lib/store-orders/api-policy", async importActual => ({
  ...await importActual<typeof import("@/lib/store-orders/api-policy")>(), enforceStoreOrderMutation: async () => null,
}));
import { POST } from "@/app/api/admin/store-order-policies/route";

const publish = { action: "publish", reference: "sopolicy_saved", expectedStatus: "DRAFT", expectedActive: null };
const post = (data: unknown) => POST(new NextRequest("https://example.test/api/admin/store-order-policies", {
  method: "POST", body: JSON.stringify(data), headers: { "Content-Type": "application/json" },
}));
beforeEach(() => {
  hooks.auth.mockResolvedValue({ user: { role: "SUPER_ADMIN", id: "owner" } });
  hooks.approve.mockResolvedValue(true);
  hooks.activate.mockResolvedValue({ publicReference: publish.reference, status: "ACTIVE" });
});
it("authorises direct sign-off only for the logged-in owner with approval access", async () => {
  hooks.auth.mockResolvedValueOnce({ user: { role: "ADMIN", id: "admin" } });
  expect((await post(publish)).status).toBe(403);
  hooks.approve.mockResolvedValueOnce(false);
  expect((await post(publish)).status).toBe(403);
  expect((await post({ ...publish, activatedByUserId: "other" })).status).toBe(422);
  expect((await post({ ...publish, expectedActive: undefined })).status).toBe(422);
  expect(hooks.activate).not.toHaveBeenCalled();
  expect((await post(publish)).status).toBe(200);
  expect(hooks.activate).toHaveBeenCalledWith({
    ownerAction: "PUBLISH", activatedByUserId: "owner", publicReference: publish.reference,
    expectedStatus: "DRAFT", expectedActive: null,
  });
});
