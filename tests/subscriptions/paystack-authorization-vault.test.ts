import { describe, expect, it } from "vitest";
import type { PaystackVerifyData } from "@/lib/payments/providers/paystack/paystack-client";
import { openSubscriptionAuthorization, sealSubscriptionAuthorization, subscriptionAuthorizationFingerprint, subscriptionAuthorizationVaultConfigured, verifiedSubscriptionAuthorization } from "@/lib/subscriptions/providers/paystack-authorization-vault";

const env = { NOTIFICATION_SECURITY_PAYLOAD_ENCRYPTION_KEY: Buffer.alloc(32, 17).toString("base64") };
const pending = { kind: "PENDING", email: "billing@example.test", environment: "SANDBOX" } as const;
const transaction = { reference: "sub-reference", domain: "test", amount: 12000, currency: "ZAR", status: "success", channel: "card", customer: { email: "billing@example.test" }, authorization: { authorization_code: "AUTH_abcdef1", reusable: true, signature: "SIG_abc123", channel: "card" } } as PaystackVerifyData;
const verify = (value: Partial<PaystackVerifyData> = {}) => verifiedSubscriptionAuthorization({ reference: "sub-reference", amountCents: 12000, expected: pending, transaction: { ...transaction, ...value } });
describe("Paystack recurring authorization", () => {
  it("seals reusable authority for only its original contract and key", () => {
    expect(subscriptionAuthorizationVaultConfigured(env)).toBe(true);
    expect(subscriptionAuthorizationVaultConfigured({})).toBe(false);
    const credential = verify();
    const value = sealSubscriptionAuthorization("authority-a", credential, env);
    expect(value).not.toContain(credential.authorizationCode);
    expect(value).not.toContain(credential.email);
    expect(openSubscriptionAuthorization("authority-a", value, env)).toEqual(credential);
    expect(sealSubscriptionAuthorization("authority-a", credential, env)).not.toBe(value);
    expect(() => openSubscriptionAuthorization("authority-b", value, env)).toThrow();
    expect(() => openSubscriptionAuthorization("authority-a", value, { NOTIFICATION_SECURITY_PAYLOAD_ENCRYPTION_KEY: Buffer.alloc(32, 18).toString("base64") })).toThrow();
    const parts = value.split("."); parts[2] = Buffer.alloc(16, 1).toString("base64url");
    expect(() => openSubscriptionAuthorization("authority-a", parts.join("."), env)).toThrow();
    expect(subscriptionAuthorizationFingerprint("authority-a", credential)).not.toBe(subscriptionAuthorizationFingerprint("authority-b", credential));
  });
  it.each([{ status: "pending" }, { domain: "live" }, { amount: 12001 }, { currency: "USD" }, { reference: "different" }, { channel: "bank" }, { customer: { email: "another@example.test", id: 1 } }, { authorization: { ...transaction.authorization, reusable: false } }])("rejects unrelated or unverifiable transactions: %j", (value) => {
    expect(() => verify(value as Partial<PaystackVerifyData>)).toThrow();
  });
  it("refuses an unexpected card on subsequent verified debits", () => {
    const credential = verify();
    expect(() => verifiedSubscriptionAuthorization({ reference: transaction.reference, amountCents: 12000, expected: credential, transaction: { ...transaction, authorization: { ...transaction.authorization, signature: "SIG_another" } } })).toThrow();
  });
});
