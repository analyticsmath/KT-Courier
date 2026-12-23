import type { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";
import { GET } from "@/app/api/tracking/orders/[orderId]/location/route";
import { LocationAccessError, resolveLocationAccess } from "@/lib/services/location-access.service";

vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => ({ id: "buyer", role: "CUSTOMER" }) }));
vi.mock("@/lib/auth/permissions", () => ({ hasPermission: vi.fn() }));
vi.mock("@/lib/services/location-access.service", () => ({
  resolveLocationAccess: vi.fn(),
  LocationAccessError: class extends Error { constructor(readonly code: string) { super(code); } },
}));

const request = () => GET({} as NextRequest, { params: Promise.resolve({ orderId: "parcel" }) });

it("distinguishes unavailable tracking from denied access without leaking internal errors", async () => {
  vi.mocked(resolveLocationAccess)
    .mockRejectedValueOnce(new Error("internal fault"))
    .mockRejectedValueOnce(new LocationAccessError("LOCATION_LIVE_SCOPE_EXPIRED"));
  const outage = await request();
  expect(outage.status).toBe(503);
  expect(outage.headers.get("cache-control")).toBe("private, no-store");
  expect(await outage.text()).not.toContain("internal fault");
  const denied = await request();
  expect(denied.status).toBe(403);
  expect(denied.headers.get("cache-control")).toBe("private, no-store");
});

it("returns only the active flag and the access service's projection", async () => {
  vi.mocked(resolveLocationAccess).mockResolvedValueOnce({
    active: true, order: { private: "internal" }, assignment: null, projection: null,
  });
  const response = await request();
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toEqual({ data: { active: true, latestKnownLocation: null } });
  expect(resolveLocationAccess).toHaveBeenCalledWith({
    actorUserId: "buyer", actorRole: "CUSTOMER", orderId: "parcel", purpose: "ACTIVE_DELIVERY_TRACKING",
  });
});
