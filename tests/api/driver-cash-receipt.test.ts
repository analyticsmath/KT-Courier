import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";
import { POST as collect } from "@/app/api/driver/orders/[orderId]/cod/collection/route";
import { POST as fail } from "@/app/api/driver/orders/[orderId]/cod/failure/route";

const record = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => ({ role: "DRIVER", status: "ACTIVE", id: "user" }) }));
vi.mock("@/lib/db/prisma", () => ({ prisma: { driverProfile: { findUnique: async () => ({ id: "driver", status: "ACTIVE" }) } } }));
vi.mock("@/lib/security/request-origin", () => ({ enforceSameOriginRequest: async () => null }));
vi.mock("@/lib/security/rate-limit", () => ({ RATE_LIMITS: { COD_COLLECTION: {} }, checkIpRateLimit: async () => ({ ok: true }) }));
vi.mock("@/lib/services/cash-on-delivery.service", () => ({
  recordCashCollection: record, recordCashCollectionFailure: record, CashOnDeliveryError: class extends Error {},
}));

it.each([
  { action: collect, status: "COLLECTED", input: { amount: "65.00" } },
  { action: fail, status: "COLLECTION_FAILED", input: { reasonCode: "CUSTOMER_UNAVAILABLE" } },
])("limits $status and replay responses to the same public fields", async ({ action, status, input }) => {
  const orderId = "order";
  for (const replay of [false, true]) {
    record.mockResolvedValueOnce({ orderId, status, collectionRequestHash: "private", ...(replay && { order: { recipientName: "private" } }) });
    const request = new NextRequest("https://example.test/api/driver/orders/order/cod", {
      method: "POST", body: JSON.stringify({ ...input, operationId: "receipt-001" }),
    });
    const response = await action(request, { params: Promise.resolve({ orderId }) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ orderId, status });
  }
});
