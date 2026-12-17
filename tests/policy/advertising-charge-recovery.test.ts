import { beforeEach, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";
const mocks = vi.hoisted(() => ({
  permission: vi.fn(), case: vi.fn(), event: vi.fn(), update: vi.fn(), charge: vi.fn(),
}));
vi.mock("@/lib/db/prisma", () => ({ prisma: {
  userPermission: { findFirst: mocks.permission }, advertisingReconciliationCase: { findUnique: mocks.case, updateMany: mocks.update },
  advertisingMeasurementEvent: { findUnique: mocks.event },
} }));
vi.mock("@/lib/auth/admin-api", () => ({ requireAdminApiPermission: vi.fn().mockResolvedValue({ user: { id: "admin" } }) }));
vi.mock("@/lib/security/rate-limit", () => ({ checkIpRateLimit: vi.fn().mockResolvedValue({ ok: true }) }));
vi.mock("@/lib/advertising/billing.service", () => ({ AdvertisingBillingService: class { chargeValidAdvertisingClick = mocks.charge; } }));
import { POST } from "@/app/api/admin/advertising/reconciliation/[caseRef]/retry-charge/route";
const request = (body: object) => POST(new Request("https://localhost/api/retry", {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
}) as NextRequest, { params: Promise.resolve({ caseRef: "CASE-1" }) });
beforeEach(() => {
  vi.clearAllMocks();
  mocks.permission.mockResolvedValue(null);
  mocks.case.mockResolvedValue({ id: "case-id", reason: "VALID_CLICK_WITHOUT_CHARGE", measurementEventId: "event-1", campaignVersionId: "campaign-1" });
  mocks.event.mockResolvedValue({ id: "event-1", campaignVersionId: "campaign-1", sessionFingerprint: "canonical" });
  mocks.charge.mockResolvedValue({ id: "charge-1", status: "CHARGED", measurementEventId: "event-1", campaignVersionId: "campaign-1", ledgerJournalId: "journal-1" });
});
it("rejects a foreign measurement before attempting a financial mutation", async () => {
  expect((await request({ measurementEventId: "foreign" })).status).toBe(422);
  expect(mocks.charge).not.toHaveBeenCalled();
});
it("retries only the case's canonical event and closes only a ledger-backed charge", async () => {
  expect((await request({ sessionFingerprint: "forged", requestHash: "forged" })).status).toBe(200);
  expect(mocks.charge).toHaveBeenCalledWith(expect.objectContaining({ measurementEventId: "event-1", sessionFingerprint: "canonical", operationId: "ad-click:event-1" }));
  expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "case-id" }), data: expect.objectContaining({ status: "RESOLVED", ledgerJournalId: "journal-1" }) }));
});
it("does not resolve a case on a pending or unconfirmed charge", async () => {
  mocks.charge.mockResolvedValue({ status: "PENDING" });
  expect((await request({})).status).toBe(422);
  expect(mocks.update).not.toHaveBeenCalled();
});
