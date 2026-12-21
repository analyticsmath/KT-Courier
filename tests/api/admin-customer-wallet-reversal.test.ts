import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AdminWalletReversalError } from "@/lib/services/admin-customer-wallet-reversal-policy";

const mocks = vi.hoisted(() => ({ origin: vi.fn(), auth: vi.fn(), rate: vi.fn(), reverse: vi.fn() }));
vi.mock("@/lib/security/request-origin", () => ({ enforceSameOriginRequest: mocks.origin }));
vi.mock("@/lib/auth/admin-api", () => ({ requireSuperAdminApi: mocks.auth }));
vi.mock("@/lib/security/rate-limit", () => ({ checkIpRateLimit: mocks.rate }));
vi.mock("@/lib/services/admin-customer-wallet-reversal.service", () => ({ reverseCustomerWalletGrantBySuperAdmin: mocks.reverse }));
import { POST } from "@/app/api/admin/users/[id]/wallet-credit/reverse/route";

const command = { grantReference: "LJ-12345678-1234-1234-1234-123456789ABC", reason: "Incorrect customer courtesy credit", operationId: "correction-123" };
const call = (value: unknown = command, contentType = "application/json") => POST(new NextRequest(
  "https://ktcouriers.test/api/admin/users/customer-1/wallet-credit/reverse", {
    method: "POST", headers: { Origin: "https://ktcouriers.test", "Content-Type": contentType }, body: JSON.stringify(value),
  }), { params: Promise.resolve({ id: "customer-1" }) });

describe("owner-only wallet correction API", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.origin.mockResolvedValue(null);
    mocks.auth.mockResolvedValue({ user: { id: "owner" }, response: null });
    mocks.rate.mockResolvedValue({ ok: true });
    mocks.reverse.mockResolvedValue({ journalReference: "LJ-CORRECTION", originalJournalReference: command.grantReference, amount: "50.00", availableBalanceAfter: "0.00", status: "REVERSED" });
  });
  it("requires origin, owner permission, and distributed rate enforcement", async () => {
    mocks.origin.mockResolvedValueOnce(new Response(null, { status: 403 }));
    expect((await call()).status).toBe(403);
    mocks.auth.mockResolvedValueOnce({ response: new Response(null, { status: 403 }) });
    expect((await call()).status).toBe(403);
    mocks.rate.mockResolvedValueOnce({ ok: false, failClosed: true });
    expect((await call()).status).toBe(503);
    expect(mocks.reverse).not.toHaveBeenCalled();
  });
  it("rejects arbitrary debits and binds the path customer to the authenticated owner", async () => {
    expect((await call({ ...command, amount: "100.00" })).status).toBe(422);
    expect((await call(command, "text/plain")).status).toBe(415);
    expect(mocks.reverse).not.toHaveBeenCalled();
    const response = await call();
    expect(response.status).toBe(201);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(mocks.reverse).toHaveBeenCalledExactlyOnceWith({ ...command, actorUserId: "owner", customerUserId: "customer-1" });
  });
  it("returns confirmed replays and safe financial holds", async () => {
    mocks.reverse.mockResolvedValueOnce({ status: "REPLAYED" });
    expect((await call()).status).toBe(200);
    mocks.reverse.mockRejectedValueOnce(new AdminWalletReversalError("GRANT_NOT_FOUND", "No matching grant."));
    expect((await call()).status).toBe(404);
    mocks.reverse.mockRejectedValueOnce(new AdminWalletReversalError("GRANT_NOT_REVERSIBLE", "Financial review required."));
    expect((await call()).status).toBe(409);
    mocks.reverse.mockRejectedValueOnce(new Error("private financial details"));
    const failure = await call();
    expect(failure.status).toBe(503);
    expect(await failure.text()).not.toContain("private financial details");
  });
});
