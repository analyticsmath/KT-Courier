import { assertSafeRemoteUrl } from "@/lib/security/safe-remote-url";

const GITHUB_VERCEL = ["CONFIGURED_UNVERIFIED", "AUTHENTICATION_REQUIRED"] as const;
const RAILWAY = ["CONFIGURATION_INCOMPLETE", "TEMPORARY_ACCESS_TOKEN", "CONSENT_REQUIRED", "BOOTSTRAP_CONFIGURED", "DURABLE_CREDENTIAL_STORED", "REFRESH_PENDING_OR_RECONSENT_REQUIRED"] as const;

export type ReleaseProviderConfiguration = Readonly<{
  github: typeof GITHUB_VERCEL[number];
  vercel: typeof GITHUB_VERCEL[number];
  railway: typeof RAILWAY[number];
}>;

/** Read-only configuration evidence, not provider authentication or a commercial gate. */
export async function getReleaseProviderConfiguration(
  env: Record<string, string | undefined> = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<ReleaseProviderConfiguration | null> {
  const raw = env.KT_PARITY_VERIFIER_URL?.trim();
  const token = env.KT_PARITY_VERIFIER_TOKEN?.trim();
  if (!raw || !token) return null;
  try {
    const allowedHosts = new Set((env.KT_PARITY_VERIFIER_ALLOWED_HOSTS ?? "").split(",").map(v => v.trim().toLowerCase()).filter(Boolean));
    const url = new URL(raw);
    if (!allowedHosts.has(url.hostname.toLowerCase())) return null;
    url.pathname = "/v1/release-authority/provider-configuration";
    url.search = "";
    url.hash = "";
    const safeUrl = await assertSafeRemoteUrl(url.toString(), { allowedHosts });
    const response = await fetchImpl(safeUrl, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      redirect: "error", cache: "no-store", signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) return null;
    const result = await response.json();
    if (result.authorizesCommercialLaunch !== false || !GITHUB_VERCEL.includes(result.github) || !GITHUB_VERCEL.includes(result.vercel) || !RAILWAY.includes(result.railway)) return null;
    return { github: result.github, vercel: result.vercel, railway: result.railway };
  } catch { return null; }
}
