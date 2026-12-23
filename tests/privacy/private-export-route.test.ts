import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";
const mocks = vi.hoisted(() => ({ user: vi.fn(), request: vi.fn(), export: vi.fn(), audit: vi.fn() }));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: mocks.user }));
vi.mock("@/lib/db/prisma", () => ({ prisma: { adminActivityLog: { create: mocks.audit } } }));
vi.mock("@/lib/services/privacy-requests.service", () => {
  class PrivacyRequestError extends Error { constructor(public code: string) { super(code); } }
  return { PrivacyRequestError, getPrivacyRequest: mocks.request, buildPrivacyExport: mocks.export };
});
import { GET } from "@/app/api/privacy/requests/[reference]/export/route";
import { PRIVACY_EXPORT_CATEGORIES } from "@/lib/privacy/request-workflow";
import { PrivacyRequestError } from "@/lib/services/privacy-requests.service";
const reference = "DSAR-VERIFIED";
const invoke = () => GET(new Request("https://example.test/api/privacy") as NextRequest, { params: Promise.resolve({ reference }) });
beforeEach(() => {
  vi.resetAllMocks();
  mocks.user.mockResolvedValue({ id: "owned-user" });
  mocks.request.mockResolvedValue({ requestType: "ACCESS", status: "COMPLETED", identityVerificationStatus: "VERIFIED", decision: "APPROVED", completedAt: new Date(Date.now() - 60_000) });
  mocks.export.mockResolvedValue({ profile: { name: "Owner only" } });
  mocks.audit.mockResolvedValue({});
});
describe("customer privacy download", () => {
  it("requires authentication, ownership and a fresh authorisation", async () => {
    mocks.user.mockResolvedValueOnce(null);
    expect((await invoke()).status).toBe(401);
    mocks.request.mockRejectedValueOnce(new PrivacyRequestError("PRIVACY_REQUEST_NOT_OWNER"));
    expect((await invoke()).status).toBe(404);
    mocks.request.mockResolvedValueOnce({ requestType: "ACCESS", status: "COMPLETED", identityVerificationStatus: "VERIFIED", decision: "APPROVED", completedAt: new Date(0) });
    expect((await invoke()).status).toBe(400);
    expect(mocks.export).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });
  it("returns an own-account attachment and stores a redacted access audit before delivery", async () => {
    const response = await invoke();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(response.headers.get("Content-Disposition")).toContain("attachment");
    expect(await response.json()).toEqual({ data: { profile: { name: "Owner only" } } });
    expect(mocks.request).toHaveBeenCalledWith(reference, "owned-user");
    expect(mocks.export).toHaveBeenCalledWith("owned-user", [...PRIVACY_EXPORT_CATEGORIES]);
    expect(mocks.audit).toHaveBeenCalledWith({ data: { actorUserId: "owned-user", action: "VIEW", entityType: "PrivacyRequest", message: "Downloaded own verified privacy export.", metadata: { publicReference: reference } } });
  });
  it("downloads only reviewed categories from a partially approved request", async () => {
    mocks.request.mockResolvedValueOnce({ requestType: "ACCESS", status: "COMPLETED", identityVerificationStatus: "VERIFIED", decision: "PARTIALLY_APPROVED", completedAt: new Date(Date.now() - 60_000), scope: ["marketplacePurchases", "wallet"], exportReview: { categories: ["marketplacePurchases"] } });
    expect((await invoke()).status).toBe(200);
    expect(mocks.export).toHaveBeenCalledWith("owned-user", ["marketplacePurchases"]);
  });
  it("rejects a legacy free-text scope rather than disclosing unrelated categories", async () => {
    mocks.request.mockResolvedValueOnce({ requestType: "ACCESS", status: "COMPLETED", identityVerificationStatus: "VERIFIED", decision: "APPROVED", completedAt: new Date(Date.now() - 60_000), scope: ["specific private records"] });
    expect((await invoke()).status).toBe(400);
    expect(mocks.export).not.toHaveBeenCalled();
  });
  it("does not deliver a sensitive payload when its access audit fails", async () => {
    mocks.audit.mockRejectedValueOnce(new Error("audit unavailable"));
    const response = await invoke();
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("Owner only");
  });
});
