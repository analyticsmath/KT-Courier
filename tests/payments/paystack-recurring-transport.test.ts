import { afterEach, describe, expect, it, vi } from "vitest";
import { PaystackClient } from "@/lib/payments/providers/paystack/paystack-client";

describe("Paystack recurring authorization transport", () => {
  const client = new PaystackClient({ secretKey: "sk_test_fixture" });
  const input = { authorizationCode: "AUTH_fixture", email: "payer@example.test", amountCents: 50_000, reference: "kt-payment-fixture-attempt-1", expectedEnvironment: "SANDBOX" as const };
  const response = (overrides: Record<string, unknown> = {}) => new Response(JSON.stringify({ status: true, data: { reference: input.reference, amount: input.amountCents, currency: "ZAR", domain: "test", status: "success", customer: { email: input.email }, authorization: { authorization_code: "AUTH_fixture" }, ...overrides } }), { status: 200 });
  afterEach(() => vi.unstubAllGlobals());

  it("uses exact cents and a single provider request, returning pending verification only", async () => {
    const fetch = vi.fn().mockResolvedValue(response());
    vi.stubGlobal("fetch", fetch);
    const result = await client.chargeReusableAuthorization(input);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith("https://api.paystack.co/transaction/charge_authorization", expect.objectContaining({ method: "POST", body: JSON.stringify({ authorization_code: input.authorizationCode, email: input.email, amount: input.amountCents, currency: "ZAR", reference: input.reference, queue: true }) }));
    expect(result.status).toBe("PENDING");
    expect(JSON.stringify(result)).not.toContain(input.authorizationCode);
    expect(JSON.stringify(result)).not.toContain(input.email);
  });

  it("reconciles mismatch and transport failure without a second charge", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(response({ currency: "USD" })).mockRejectedValueOnce(new Error("provider transport"));
    vi.stubGlobal("fetch", fetch);
    expect((await client.chargeReusableAuthorization(input)).status).toBe("UNKNOWN");
    expect((await client.chargeReusableAuthorization(input)).status).toBe("UNKNOWN");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("rejects live/sandbox mismatches before provider I/O", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(client.chargeReusableAuthorization({ ...input, expectedEnvironment: "PRODUCTION" })).rejects.toThrow("environment");
    expect(fetch).not.toHaveBeenCalled();
  });
});
