import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { projectPaystackWebhookSnapshot } from "@/lib/payments/providers/paystack/paystack-webhook-snapshot";
import { ingestPaystackWebhook } from "@/lib/services/paystack-webhook-application.service";
import { createMerchantReference } from "@/lib/payments/merchant-reference";

const db = vi.hoisted(() => ({
  paymentWebhookEvent: { findUnique: vi.fn(), upsert: vi.fn() },
}));
vi.mock("@/lib/db/prisma", () => ({ prisma: db }));

const secret = "sk_test_snapshot_fixture";
const sensitive = {
  customer: { email: "customer@example.test", first_name: "Private", last_name: "Customer" },
  authorization: { authorization_code: "AUTH_PRIVATE_VALUE", bin: "123456", last4: "1234" },
  metadata: { address: "PRIVATE_HOME", notes: "PRIVATE_NOTES" },
  rawBody: "PRIVATE_BODY",
  signature: "PRIVATE_SIGNATURE",
};

describe("Paystack durable webhook evidence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.paymentWebhookEvent.findUnique.mockResolvedValue(null);
    db.paymentWebhookEvent.upsert.mockImplementation(async ({ create }) => ({
      id: "snapshot-event", ...create,
    }));
  });

  it("verifies the original signed body and retains the canonical merchant reference for deferred processing", async () => {
    const merchantReference = createMerchantReference("pay_snapshot_fixture", 1);
    expect(merchantReference).toContain("=u");
    const data = {
      id: 73001, reference: merchantReference, amount: 17900,
      currency: "ZAR", status: "success", domain: "live", ...sensitive,
    };
    const rawBody = JSON.stringify({ event: "charge.success", data, debug: sensitive });
    await ingestPaystackWebhook({
      rawBody, environment: "SANDBOX", secretKey: secret,
      signature: createHmac("sha512", secret).update(rawBody).digest("hex"),
    });
    const saved = db.paymentWebhookEvent.upsert.mock.calls[0][0].create.safePayloadSnapshot;
    expect(saved).toEqual({
      event: "charge.success",
      data: { id: 73001, reference: merchantReference, amount: 17900,
        currency: "ZAR", status: "success", domain: "live" },
    });
    expect(JSON.stringify(saved)).not.toMatch(/customer|authorization|metadata|PRIVATE|signature|rawBody/);
    expect(data.customer.email).toBe("customer@example.test");
  });

  it("rejects an invalid signature before storing a sanitized or raw event", async () => {
    await expect(ingestPaystackWebhook({
      rawBody: JSON.stringify({ event: "charge.success", data: {
        id: 73001, reference: "merchant_snapshot_fixture", amount: 17900,
        currency: "ZAR", status: "success", ...sensitive,
      } }),
      environment: "SANDBOX", secretKey: secret, signature: "invalid",
    })).rejects.toMatchObject({ code: "PAYSTACK_SIGNATURE_INVALID" });
    expect(db.paymentWebhookEvent.upsert).not.toHaveBeenCalled();
  });

  it("retains transfer receipt and recipient-code binding without bank or account-owner data", () => {
    expect(projectPaystackWebhookSnapshot({
      event: "transfer.success",
      data: {
        id: 42, reference: "transfer_ref", transfer_code: "TRF_test", amount: 10000,
        currency: "ZAR", status: "success", domain: "live", ...sensitive,
        recipient: { recipient_code: "RCP_test", name: "PRIVATE_NAME",
          details: { account_number: "PRIVATE_BANK_ACCOUNT" } },
      },
    })).toEqual({
      event: "transfer.success",
      data: { id: 42, reference: "transfer_ref", transfer_code: "TRF_test", amount: 10000,
        currency: "ZAR", status: "success", domain: "live", recipient: { recipient_code: "RCP_test" } },
    });
  });

  it.each(["refund.processed", "refund.failed"])("keeps %s routable without free-form financial notes", event => {
    expect(projectPaystackWebhookSnapshot({
      event,
      data: { id: 81, transaction_reference: "original_payment", amount: 5000,
        currency: "ZAR", status: event.split(".")[1], domain: "live",
        merchant_note: "PRIVATE_NOTES", description: "PRIVATE_DESCRIPTION", ...sensitive },
    })).toEqual({
      event, data: { id: 81, transaction_reference: "original_payment", amount: 5000,
        currency: "ZAR", status: event.split(".")[1], domain: "live" },
    });
  });

  it("retains dispute identity, resolution and deadlines without unapproved evidence references", () => {
    expect(projectPaystackWebhookSnapshot({
      event: "charge.dispute.resolve",
      data: { id: 91, reference: "disputed_payment", amount: 17900, currency: "ZAR",
        status: "resolved", domain: "live", resolution: "merchant-accepted",
        due_at: "2026-12-20T00:00:00.000Z",
        authorizedPrivateObjectReferences: ["PRIVATE_DOCUMENT"], explanation: "PRIVATE_NOTES", ...sensitive },
    })).toEqual({
      event: "charge.dispute.resolve",
      data: { id: 91, reference: "disputed_payment", amount: 17900, currency: "ZAR",
        status: "resolved", domain: "live", resolution: "merchant-accepted", due_at: "2026-12-20T00:00:00.000Z" },
    });
  });

  it("keeps a mismatched signed environment visible to verification and never falls back to raw data", () => {
    const snapshot = projectPaystackWebhookSnapshot({
      event: "charge.success",
      data: { domain: "unexpected", status: "success", ...sensitive },
    });
    expect(snapshot).toEqual({ event: "charge.success", data: { status: "success", domain: "invalid" } });
    expect(projectPaystackWebhookSnapshot(null)).toEqual({ event: "unknown", data: {} });
  });

  it("drops sensitive values even when placed in a nominal identifier field", () => {
    expect(projectPaystackWebhookSnapshot({
      event: "charge.success",
      data: { id: "customer@example.test", reference: "sk_live_private_fixture",
        gateway_response: "Bearer PRIVATE_SECRET", channel: "card", amount: 17900 },
    })).toEqual({ event: "charge.success", data: { amount: 17900, channel: "card" } });
  });
});
