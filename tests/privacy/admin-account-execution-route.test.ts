import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";
import { PERMISSIONS } from "@/lib/auth/permission-keys";

const mocks = vi.hoisted(() => ({ authorize: vi.fn(), origin: vi.fn(), execute: vi.fn(), policy: vi.fn(), detail: vi.fn(), transition: vi.fn() }));
vi.mock("@/lib/auth/admin-api", () => ({ requireAdminApiPermission: mocks.authorize }));
vi.mock("@/lib/security/request-origin", () => ({ enforceSameOriginRequest: mocks.origin }));
vi.mock("@/lib/retention/privacy-retention.service", () => {
  class RetentionError extends Error { constructor(readonly code: string) { super(code); } }
  return { RetentionError, resolveRetentionPolicy: mocks.policy, anonymiseVerifiedPrivacyAccount: mocks.execute };
});
vi.mock("@/lib/services/privacy-requests.service", () => {
  class PrivacyRequestError extends Error { constructor(readonly code: string) { super(code); } }
  return { PrivacyRequestError, getPrivacyRequest: mocks.detail, transitionPrivacyRequest: mocks.transition };
});
import { GET, PATCH } from "@/app/api/admin/privacy-requests/[reference]/route";
const params = { params: Promise.resolve({ reference: "DSAR-EXAMPLE" }) };
const action = { action: "ANONYMIZE_ACCOUNT_PROFILE", policyReference: "RTP-REVIEWED", operationId: "PRIVOP-123456789012", confirmAnonymisation: true };
const patch = (body: unknown) => PATCH(new Request("https://example.test/api/admin/privacy-requests/DSAR-EXAMPLE", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) as NextRequest, params);
const get = () => GET(new Request("https://example.test/api/admin/privacy-requests/DSAR-EXAMPLE") as NextRequest, params);
beforeEach(() => {
  vi.resetAllMocks();
  mocks.authorize.mockResolvedValue({ user: { id: "reviewer" } });
  mocks.origin.mockResolvedValue(null);
  mocks.detail.mockResolvedValue({ requestType: "DELETION_OR_ANONYMISATION", status: "PROCESSING", scope: [], decision: "APPROVED" });
  mocks.policy.mockResolvedValue({ publicReference: "RTP-REVIEWED" });
  mocks.execute.mockResolvedValue({ status: "HELD", safeReasonCode: "OPEN_CLAIM" });
});
describe("admin privacy-account execution boundary", () => {
  it("rejects origin and management-only authorization before executing", async () => {
    mocks.origin.mockResolvedValueOnce(new Response(null, { status: 403 }));
    expect((await patch(action)).status).toBe(403);
    mocks.authorize.mockResolvedValueOnce({ user: { id: "manager" } }).mockResolvedValueOnce({ response: new Response(null, { status: 403 }) });
    expect((await patch(action)).status).toBe(403);
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(mocks.authorize.mock.calls[1][0]).toBe(PERMISSIONS.PRIVACY_REQUESTS_RESOLVE);
  });
  it("requires explicit confirmation and returns a held outcome without implying completion", async () => {
    expect((await patch({ ...action, confirmAnonymisation: false })).status).toBe(422);
    const response = await patch(action);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ data: { status: "HELD", reasonCode: "OPEN_CLAIM" } });
    expect(mocks.execute).toHaveBeenCalledWith({ requestReference: "DSAR-EXAMPLE", policyReference: "RTP-REVIEWED", actorUserId: "reviewer", operationId: action.operationId });
    expect(mocks.transition).not.toHaveBeenCalled();
  });
  it("never advertises automated account closure on a specific scope", async () => {
    mocks.detail.mockResolvedValueOnce({ requestType: "DELETION_OR_ANONYMISATION", status: "PROCESSING", scope: ["address"], decision: "APPROVED" });
    const specific = await (await get()).json();
    expect(specific.data.accountRetentionPolicyReference).toBeNull();
    expect(mocks.policy).not.toHaveBeenCalled();
    const general = await (await get()).json();
    expect(general.data.accountRetentionPolicyReference).toBe("RTP-REVIEWED");
  });
});
