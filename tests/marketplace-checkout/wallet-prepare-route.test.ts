import { beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { PaymentError } from "@/lib/payments/errors";
const p = vi.hoisted(() => ({ prepare: vi.fn() }));
vi.mock("@/lib/marketplace-checkout/checkout.service", () => ({ prepareMarketplacePayment: p.prepare }));
vi.mock("@/lib/marketplace-checkout/api-policy", async original => ({ ...await original<typeof import("@/lib/marketplace-checkout/api-policy")>(), enforceMarketplaceMutation: async () => null, marketplaceOwner: async () => ({ type: "CUSTOMER", userId: "customer" }) }));
import { POST } from "@/app/api/checkout/[reference]/prepare-payment/route";
const request = (walletAmount: unknown) => new NextRequest("https://example.test/api/checkout/owned/prepare-payment", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ checkoutVersion: 2, operationId: "operation-test-123", requestHash: "hash-test-123456789", walletAmount, channel:"CARD" }) });
const params = { params: Promise.resolve({reference:"owned"}) };
beforeEach(() => vi.resetAllMocks());
it.each([12, "abc", "-1", "0.001", ""])("rejects malformed wallet contribution %s instead of silently initiating card-only payment", async value => {
  expect((await POST(request(value),params)).status).toBe(422);
  expect(p.prepare).not.toHaveBeenCalled();
});
it("passes the requested wallet amount and reports validation errors without sensitive backend details", async () => {
  p.prepare.mockRejectedValue(new PaymentError("PAYMENT_WALLET_INSUFFICIENT_FUNDS","internal details"));
  const result = await POST(request("15.50"), params);
  expect(p.prepare).toHaveBeenCalledWith(expect.objectContaining({walletAmount:"15.50", owner:{type:"CUSTOMER", userId:"customer"}}));
  expect(result.status).toBe(422);
  expect(await result.json()).toMatchObject({code:"PAYMENT_WALLET_INSUFFICIENT_FUNDS"});
});
