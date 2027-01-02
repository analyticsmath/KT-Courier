import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { POST } from "@/app/api/admin/stores/[id]/go-live/route";

const state = vi.hoisted(() => ({
  user: vi.fn(), event: vi.fn(), origin: vi.fn(), rate: vi.fn(), approve: vi.fn(),
}));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: state.user }));
vi.mock("@/lib/services/security-events.service", () => ({
  recordSecurityEvent: state.event, SECURITY_EVENT_TYPES: { PERMISSION_DENIED: "PERMISSION_DENIED" },
}));
vi.mock("@/lib/security/request-origin", () => ({ enforceSameOriginRequest: state.origin }));
vi.mock("@/lib/security/rate-limit", () => ({ checkIpRateLimit: state.rate, RATE_LIMITS: { ORDER_ESTIMATE: {} } }));
vi.mock("@/lib/admin/store-owner-go-live.service", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/admin/store-owner-go-live.service")>(),
  approveStoreAndGoLive: state.approve,
}));

const command = {
  expected: { ownerId: "vendor", status: "PENDING", updatedAt: "2027-01-01T00:00:00.000Z", storeRevision: 1, globalRevision: 1 },
  reason: "Checked the submitted store evidence and collection details.",
  confirmReview: true,
};
const invoke = (body: unknown, headers = { "content-type": "application/json" }) =>
  POST(new NextRequest("http://localhost:3000/api/admin/stores/store-1/go-live", {
    method: "POST", headers, body: JSON.stringify(body),
  }), { params: Promise.resolve({ id: "store-1" }) });

describe("combined store approval route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.user.mockResolvedValue({ id: "owner-admin", role: "SUPER_ADMIN" });
    state.origin.mockResolvedValue(null);
    state.rate.mockResolvedValue({ ok: true });
    state.approve.mockResolvedValue({ state: "NOT_READY", blockers: ["No eligible product"], completed: [], publiclyVisible: false, coverageRegion: null });
  });
  it("rejects unauthenticated and regular admin callers before any mutation", async () => {
    state.user.mockResolvedValueOnce(null);
    expect((await invoke(command)).status).toBe(401);
    state.user.mockResolvedValueOnce({ id: "regular-admin", role: "ADMIN" });
    expect((await invoke(command)).status).toBe(403);
    expect(state.approve).not.toHaveBeenCalled();
  });
  it("enforces origin, per-actor rate limits, body size and strict validated confirmation", async () => {
    state.origin.mockResolvedValueOnce(NextResponse.json({}, { status: 403 }));
    expect((await invoke(command)).status).toBe(403);
    state.rate.mockResolvedValueOnce({ ok: false });
    expect((await invoke(command)).status).toBe(429);
    expect((await invoke(command, { "content-type": "text/plain" })).status).toBe(415);
    expect((await invoke({ ...command, reason: "x".repeat(17 * 1024) })).status).toBe(413);
    expect((await invoke({ ...command, confirmReview: false })).status).toBe(400);
    expect((await invoke({ ...command, actorId: "other" })).status).toBe(400);
    expect(state.approve).not.toHaveBeenCalled();
  });
  it("passes only the route store and session actor to the existing service", async () => {
    const response = await invoke(command);
    expect(response.status).toBe(200);
    expect((await response.json()).state).toBe("NOT_READY");
    expect(state.approve).toHaveBeenCalledExactlyOnceWith("store-1", "owner-admin", command);
    expect(state.rate).toHaveBeenCalledWith(expect.anything(), "admin:store-go-live:owner-admin", expect.anything());
  });
});
