import { createHash } from "node:crypto";
import { classifyRuntimeEnvironment } from "@/lib/runtime/deployment-classification";
import { resolvePaystackConfiguration, PAYSTACK_API_BASE_URL } from "@/lib/payments/providers/paystack/paystack-config";

type Environment = Readonly<Record<string, string | undefined>>;
type ConnectivityStatus = "AUTHENTICATED" | "UNAUTHORIZED" | "UNAVAILABLE" | "NOT_CONFIGURED" | "NOT_APPLICABLE";
type ConnectivityReport = Readonly<{ status: ConnectivityStatus; observedAt: string }>;
const result = (status: ConnectivityStatus): ConnectivityReport => ({ status, observedAt: new Date().toISOString() });

/** Authenticated provider connectivity only. Never creates or verifies a charge,
 * reports a balance, exposes customer data, or grants payment acceptance. */
export async function probeLivePaystackConnectivity(env: Environment = process.env, fetchImpl: typeof fetch = fetch): Promise<ConnectivityReport> {
  if (env.NODE_ENV !== "production" || env.KT_NETWORK_DISABLED === "true") return result("NOT_APPLICABLE");
  const classification = classifyRuntimeEnvironment(env);
  const runtime = resolvePaystackConfiguration(env).runtime;
  if (!classification.isValid || classification.runtime !== "production" || runtime?.environment !== "production" || runtime.mode !== "live") return result("NOT_CONFIGURED");
  try {
    const response = await fetchImpl(PAYSTACK_API_BASE_URL + "/transaction?perPage=1", {
      method: "GET", headers: { Authorization: "Bearer " + runtime.secretKey, Accept: "application/json" },
      redirect: "error", cache: "no-store", signal: AbortSignal.timeout(4000),
    });
    if (response.status === 401 || response.status === 403) { await response.body?.cancel().catch(() => undefined); return result("UNAUTHORIZED"); }
    if (!response.ok) { await response.body?.cancel().catch(() => undefined); return result("UNAVAILABLE"); }
    const body = await response.json() as { status?: unknown; data?: unknown };
    return result(body.status === true && Array.isArray(body.data) ? "AUTHENTICATED" : "UNAVAILABLE");
  } catch { return result("UNAVAILABLE"); }
}

let cache: { key: string; expires: number; promise: Promise<ConnectivityReport> } | undefined;
export function readLivePaystackConnectivity(): Promise<ConnectivityReport> {
  const env = process.env;
  if (env.NODE_ENV !== "production" || env.KT_NETWORK_DISABLED === "true") return Promise.resolve(result("NOT_APPLICABLE"));
  // Credential fingerprint exists only in process memory; never exposed or persisted.
  const key = createHash("sha256").update(JSON.stringify([env.RAILWAY_GIT_COMMIT_SHA, env.VERCEL_GIT_COMMIT_SHA, env.PAYSTACK_SECRET_KEY, env.PAYSTACK_MODE, env.PAYMENT_APP_ORIGIN, env.PAYSTACK_TEMPORARY_SANDBOX_ENABLED, env.PAYSTACK_TEMPORARY_SANDBOX_UNTIL])).digest("hex");
  if (cache?.key === key && cache.expires > Date.now()) return cache.promise;
  const promise = probeLivePaystackConnectivity(env);
  cache = { key, expires: Date.now() + 120_000, promise };
  return promise;
}
