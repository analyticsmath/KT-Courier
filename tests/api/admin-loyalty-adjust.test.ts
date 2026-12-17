import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
const mock = vi.hoisted(() => ({ authorize: vi.fn(), adjust: vi.fn(), origin: vi.fn() }));
vi.mock("@/lib/auth/admin-api", () => ({ requireAdminApiPermission: mock.authorize }));
vi.mock("@/lib/security/request-origin", () => ({ enforceSameOriginRequest: mock.origin }));
vi.mock("@/lib/rewards/customer-loyalty-admin.service", () => ({ adjustCustomerLoyaltyPoints: mock.adjust }));
import { POST } from "@/app/api/admin/loyalty/adjust/route";
const payload = { customerUserId: "customer-a", deltaPoints: "-20", reason: "Correction to award", operationId: "96361af2-582b-4ccb-89ed-22891f972420" };
function request(body: object) {
  return new NextRequest("https://ktcouriers.test/api/admin/loyalty/adjust", {
    method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" },
  });
}
describe("Admin points adjustment API", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mock.origin.mockResolvedValue(null);
    mock.authorize.mockResolvedValue({ user: { id: "admin-a", role: "SUPER_ADMIN" } });
    mock.adjust.mockResolvedValue({ customerUserId: "customer-a", availablePoints: "80", debtPoints: "0", version: 2 });
  });
  it("enforces origin and permission before any adjustment", async () => {
    mock.origin.mockResolvedValueOnce(new Response(null, { status: 403 }));
    expect((await POST(request(payload))).status).toBe(403);
    expect(mock.authorize).not.toHaveBeenCalled();
    mock.authorize.mockResolvedValueOnce({ response: new Response(null, { status: 403 }) });
    expect((await POST(request(payload))).status).toBe(403);
    expect(mock.authorize).toHaveBeenCalledWith(PERMISSIONS.CUSTOMERS_UPDATE, { request: expect.any(NextRequest) });
    expect(mock.adjust).not.toHaveBeenCalled();
  });
  it("refuses a delegated normal administrator even with the update permission", async () => {
    mock.authorize.mockResolvedValueOnce({ user: { id: "admin-a", role: "ADMIN" } });
    expect((await POST(request(payload))).status).toBe(403);
    expect(mock.adjust).not.toHaveBeenCalled();
  });
  it("binds the authenticated actor and operation ID and returns a private receipt", async () => {
    const response = await POST(request({ ...payload, actorUserId: "forged-actor" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(mock.adjust).toHaveBeenCalledWith({ ...payload, deltaPoints: -20n, actorUserId: "admin-a" });
  });
  it("rejects zero, malformed and excessively large adjustments", async () => {
    for (const deltaPoints of ["0", "1.5", "1000000000", "1e9"]) expect((await POST(request({ ...payload, deltaPoints }))).status).toBe(422);
    expect(mock.adjust).not.toHaveBeenCalled();
  });
  it("returns conflict on contradictory operation replay", async () => {
    mock.adjust.mockRejectedValueOnce(new Error("LOYALTY_OPERATION_CONFLICT"));
    expect((await POST(request(payload))).status).toBe(409);
  });
});
