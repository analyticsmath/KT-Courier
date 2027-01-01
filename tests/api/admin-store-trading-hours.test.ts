import { StoreEditConflict } from "@/lib/storefront/store-edit-version";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { DEFAULT_STORE_OPERATING_HOURS } from "@/lib/qa-acceptance/operating-hours";

const f = vi.hoisted(() => ({ auth: vi.fn(), origin: vi.fn(), read: vi.fn(), save: vi.fn(), audit: vi.fn() }));
vi.mock("@/lib/auth/admin-api", () => ({ requireAdminApiPermission: f.auth }));
vi.mock("@/lib/security/request-origin", () => ({ enforceSameOriginRequest: f.origin }));
vi.mock("@/lib/services/admin-stores.service", () => ({ getStoreDetail: f.read, adminUpdateStore: f.save }));
vi.mock("@/lib/services/admin-activity.service", () => ({ recordAdminActivity: f.audit }));
import { PATCH } from "@/app/api/admin/stores/[id]/route";
import { PERMISSIONS } from "@/lib/auth/permission-keys";

const ctx = { params: Promise.resolve({ id: "store-1" }) };
const request = (payload: unknown) => new NextRequest("http://localhost/api/admin/stores/store-1", {
  method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
});
beforeEach(() => {
  vi.resetAllMocks();
  f.auth.mockResolvedValue({ user: { id: "admin-1" } });
  f.origin.mockResolvedValue(null);
  f.read.mockResolvedValue({ id: "store-1", name: "Shop" });
  f.save.mockResolvedValue({ id: "store-1", operatingHours: DEFAULT_STORE_OPERATING_HOURS });
});
describe("admin store trading hours", () => {
  it("saves the validated schedule on the specified store and records the admin action", async () => {
    const res = await PATCH(request({ operatingHours: DEFAULT_STORE_OPERATING_HOURS }), ctx);
    expect(res.status).toBe(200);
    expect(f.auth).toHaveBeenCalledWith(PERMISSIONS.STORES_UPDATE, expect.anything());
    expect(f.save).toHaveBeenCalledWith("store-1", { operatingHours: DEFAULT_STORE_OPERATING_HOURS });
    expect(f.audit).toHaveBeenCalledWith(expect.objectContaining({ actorUserId: "admin-1", entityId: "store-1", metadata: { changes: ["operatingHours"] } }));
  });
  it("rejects wrong or incomplete schedule data, and cannot activate a store through this form", async () => {
    for (const body of [{ operatingHours: { days: {} } }, { operatingHours: DEFAULT_STORE_OPERATING_HOURS, status: "ACTIVE" }]) {
      expect((await PATCH(request(body), ctx)).status).toBe(422);
    }
    expect(f.save).not.toHaveBeenCalled();
  });
  it("returns a conflict without claiming a stale update was saved", async () => {
    f.save.mockRejectedValueOnce(new StoreEditConflict());
    const body = { operatingHours: DEFAULT_STORE_OPERATING_HOURS, expectedHoursVersion: "a".repeat(64) };
    const res = await PATCH(request(body), ctx);
    expect(res.status).toBe(409);
    expect(f.save).toHaveBeenCalledWith("store-1", body);
    expect(f.audit).not.toHaveBeenCalled();
  });
  it("requires authorization and same-origin requests", async () => {
    const denial = () => NextResponse.json({ error: "Denied" }, { status: 403 });
    f.auth.mockResolvedValueOnce({ response: denial() });
    expect((await PATCH(request({ operatingHours: DEFAULT_STORE_OPERATING_HOURS }), ctx)).status).toBe(403);
    f.origin.mockResolvedValueOnce(denial());
    expect((await PATCH(request({ operatingHours: DEFAULT_STORE_OPERATING_HOURS }), ctx)).status).toBe(403);
    expect(f.save).not.toHaveBeenCalled();
  });
});
