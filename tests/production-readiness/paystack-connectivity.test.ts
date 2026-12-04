import { describe, expect, it, vi } from "vitest";
import { probeLivePaystackConnectivity } from "@/lib/production-readiness/paystack-connectivity";

const env = { NODE_ENV: "production", KT_DATABASE_CLASSIFICATION: "production", PAYSTACK_MODE: "live", PAYSTACK_SECRET_KEY: "sk_live_test_fixture_only", PAYMENT_APP_ORIGIN: "https://ktcouriers.com", KT_COMMERCE_ENABLED: "false" };
describe("read-only Paystack credential connectivity", () => {
  it("uses only an authenticated GET and returns no provider transaction data", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ status: true, data: [{ secret: "private transaction" }] }));
    const report = await probeLivePaystackConnectivity(env, fetcher);
    expect(report.status).toBe("AUTHENTICATED");
    expect(JSON.stringify(report)).not.toContain("private transaction");
    expect(fetcher).toHaveBeenCalledWith("https://api.paystack.co/transaction?perPage=1", expect.objectContaining({ method: "GET", redirect: "error", cache: "no-store" }));
  });
  it("fails closed on rejected credentials and avoids disposable network calls", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 401 }));
    expect((await probeLivePaystackConnectivity(env, fetcher)).status).toBe("UNAUTHORIZED");
    fetcher.mockClear();
    expect((await probeLivePaystackConnectivity({ ...env, KT_NETWORK_DISABLED: "true" }, fetcher)).status).toBe("NOT_APPLICABLE");
    expect((await probeLivePaystackConnectivity({ ...env, PAYSTACK_MODE: "test" }, fetcher)).status).toBe("NOT_CONFIGURED");
    expect(fetcher).not.toHaveBeenCalled();
  });
});
