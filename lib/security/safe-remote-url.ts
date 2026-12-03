import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { PlatformError } from "@/lib/client-platform/contracts";

/**
 * SSRF-safe remote URL admission shared by release verification and runtime
 * commercial authorization. Deliberately dependency-light: it must never pull
 * evidence or release-manifest modules into customer payment code paths.
 */
function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized === "::1" || normalized === "::" || normalized.startsWith("::ffff:")) {
    if (normalized.startsWith("::ffff:")) {
      return isPrivateOrReservedIp(normalized.slice(7));
    }
    return true;
  }
  if (normalized.startsWith("fe80:") || normalized.startsWith("fc") || normalized.startsWith("fd")) {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(normalized);
  if (!v4) return isIP(ip) !== 0 ? false : true;
  const [a, b] = [Number(v4[1]), Number(v4[2])];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a >= 224) return true;
  return false;
}

export async function assertSafeRemoteUrl(
  rawUrl: string,
  options: Readonly<{
    allowedHosts?: ReadonlySet<string>;
    allowLoopbackForTest?: boolean;
    resolveDns?: (hostname: string, options: { all: true }) => Promise<Array<{ address: string; family: number }>>;
  }> = {},
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new PlatformError("UNSAFE_VERIFIER_URL", "Configured verifier URL is invalid.", 409);
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new PlatformError("UNSAFE_VERIFIER_URL", "Configured verifier URL contains forbidden credentials or fragment.", 409);
  }
  const hostname = parsed.hostname.toLowerCase();
  const isLoopbackHost = hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
  if (options.allowLoopbackForTest && isLoopbackHost) {
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new PlatformError("UNSAFE_VERIFIER_URL", "Verifier URL protocol must be HTTP or HTTPS.", 409);
    }
    return parsed;
  }
  if (parsed.protocol !== "https:") {
    throw new PlatformError("UNSAFE_VERIFIER_URL", "Verifier endpoint must use HTTPS.", 409);
  }
  if (options.allowedHosts && options.allowedHosts.size > 0 && !options.allowedHosts.has(hostname)) {
    throw new PlatformError("UNSAFE_VERIFIER_URL", "Verifier host is not in the configured allowlist.", 409);
  }
  if (isIP(hostname) !== 0) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new PlatformError("UNSAFE_VERIFIER_URL", "Private or reserved verifier IP is forbidden.", 409);
    }
    return parsed;
  }
  const dnsLookup = options.resolveDns ?? lookup;
  const rawResolved = await dnsLookup(hostname, { all: true }).catch(() => {
    throw new PlatformError("PARITY_VERIFICATION_UNAVAILABLE", "Unable to resolve verifier endpoint host.", 409);
  });
  const resolved = Array.isArray(rawResolved) ? rawResolved : [rawResolved];
  if (!resolved.length || resolved.some((record) => isPrivateOrReservedIp(record.address))) {
    throw new PlatformError("UNSAFE_VERIFIER_URL", "Verifier endpoint resolved to a private or reserved address.", 409);
  }
  return parsed;
}
