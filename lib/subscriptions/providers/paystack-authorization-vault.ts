import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import type { PaystackVerifyData } from "@/lib/payments/providers/paystack/paystack-client";
import { SubscriptionError } from "../errors";

type Environment = "PRODUCTION" | "SANDBOX";
type Pending = { kind: "PENDING"; email: string; environment: Environment };
type Authorized = { kind: "AUTHORIZED"; email: string; environment: Environment; authorizationCode: string; signature: string };
export type SubscriptionAuthorization = Pending | Authorized;
const invalid = () => new SubscriptionError("SUBSCRIPTION_PROVIDER_PROTOCOL_INVALID", "Subscription authorization evidence is invalid or unavailable.");

function key(env: Record<string, string | undefined>) {
  const encoded = env.NOTIFICATION_SECURITY_PAYLOAD_ENCRYPTION_KEY ?? "";
  const source = Buffer.from(encoded, "base64");
  if (source.length !== 32 || source.toString("base64") !== encoded) throw invalid();
  return Buffer.from(hkdfSync("sha256", source, "kt-couriers", "subscription-authorization-v1", 32));
}
export function subscriptionAuthorizationVaultConfigured(env: Record<string, string | undefined> = process.env): boolean {
  try { key(env); return true; } catch { return false; }
}
function valid(value: SubscriptionAuthorization) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.email) && ["PRODUCTION", "SANDBOX"].includes(value.environment) &&
    (value.kind === "PENDING" || (value.kind === "AUTHORIZED" && /^AUTH_[A-Za-z0-9]+$/.test(value.authorizationCode) && /^SIG_[A-Za-z0-9]+$/.test(value.signature)));
}
export function sealSubscriptionAuthorization(reference: string, value: SubscriptionAuthorization, env: Record<string, string | undefined> = process.env): string {
  if (!valid(value)) throw invalid();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(env), iv);
  cipher.setAAD(Buffer.from("subscription:v1:" + reference));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ciphertext.toString("base64url")].join(".");
}
export function openSubscriptionAuthorization(reference: string, sealed: string, env: Record<string, string | undefined> = process.env): SubscriptionAuthorization {
  try {
    const parts = sealed.split(".");
    if (parts.length !== 4 || parts[0] !== "v1" || sealed.length > 8192) throw invalid();
    const decipher = createDecipheriv("aes-256-gcm", key(env), Buffer.from(parts[1], "base64url"));
    decipher.setAAD(Buffer.from("subscription:v1:" + reference));
    decipher.setAuthTag(Buffer.from(parts[2], "base64url"));
    const value = JSON.parse(Buffer.concat([decipher.update(Buffer.from(parts[3], "base64url")), decipher.final()]).toString("utf8")) as SubscriptionAuthorization;
    if (!valid(value)) throw invalid();
    return value;
  } catch { throw invalid(); }
}
export function verifiedSubscriptionAuthorization(input: { reference: string; amountCents: number; expected: SubscriptionAuthorization; transaction: PaystackVerifyData }): Authorized {
  const { expected, transaction: t } = input;
  const auth = t.authorization;
  if (t.reference !== input.reference || t.amount !== input.amountCents || t.currency !== "ZAR" || t.status !== "success" ||
    t.domain !== (expected.environment === "PRODUCTION" ? "live" : "test") || t.channel !== "card" ||
    !t.customer?.email || t.customer.email.trim().toLowerCase() !== expected.email.trim().toLowerCase() ||
    auth?.reusable !== true || auth.channel !== "card" || !auth.authorization_code || !auth.signature ||
    (expected.kind === "AUTHORIZED" && auth.signature !== expected.signature)) throw invalid();
  const result: Authorized = { kind: "AUTHORIZED", email: t.customer.email, environment: expected.environment, authorizationCode: auth.authorization_code, signature: auth.signature };
  if (!valid(result)) throw invalid();
  return result;
}
export function subscriptionAuthorizationFingerprint(reference: string, value: Authorized): string {
  return createHash("sha256").update(JSON.stringify([reference, value.environment, value.email.toLowerCase(), value.signature])).digest("hex");
}
