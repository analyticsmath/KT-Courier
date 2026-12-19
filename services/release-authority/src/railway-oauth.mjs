import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";

const PROVIDER = "railway-workspace-viewer";
const TOKEN_ENDPOINT = "https://backboard.railway.com/oauth/token";
const REQUIRED_SCOPES = ["openid", "email", "profile", "offline_access", "workspace:viewer"];
const REFRESH_MARGIN_MS = 120_000;

function unavailable(message) {
  return Object.assign(new Error(message), { code: "RAILWAY_OAUTH_UNAVAILABLE", status: 503 });
}

function config(env) {
  const clientId = (env.RAILWAY_OAUTH_CLIENT_ID ?? "").trim();
  const clientSecret = (env.RAILWAY_OAUTH_CLIENT_SECRET ?? "").trim();
  const version = Number(env.RAILWAY_OAUTH_BOOTSTRAP_VERSION);
  const key = (env.RELEASE_AUTHORITY_PROVIDER_CREDENTIAL_KEY ?? "").trim();
  const bootstrapToken = (env.RAILWAY_OAUTH_REFRESH_TOKEN ?? "").trim();
  const managed = Boolean(clientId || clientSecret || bootstrapToken || env.RAILWAY_OAUTH_BOOTSTRAP_VERSION);
  if (!managed) return null;
  if (!clientId || !clientSecret || !Number.isSafeInteger(version) || version < 1 || !/^[a-f0-9]{64}$/i.test(key)) {
    throw unavailable("Railway OAuth client, enrollment version and 32-byte credential encryption key are required.");
  }
  return { clientId, clientSecret, version, key: Buffer.from(key, "hex"), bootstrapToken };
}

function seal(record, key) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(PROVIDER));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(record), "utf8"), cipher.final()]);
  return [nonce, cipher.getAuthTag(), ciphertext].map((part) => part.toString("base64url")).join(".");
}

function unseal(value, key) {
  try {
    const parts = value.split(".");
    if (parts.length !== 3) throw new Error("invalid envelope");
    const [nonce, tag, ciphertext] = parts.map((part) => Buffer.from(part, "base64url"));
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(Buffer.from(PROVIDER));
    decipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8"));
  } catch {
    throw unavailable("Stored Railway credential cannot be decrypted; restore its original encryption key.");
  }
}

function validateTokenResponse(body, nowMs) {
  const scopes = new Set(typeof body?.scope === "string" ? body.scope.split(/\s+/).filter(Boolean) : []);
  if (
    typeof body?.access_token !== "string" || !body.access_token.trim() ||
    typeof body?.refresh_token !== "string" || !body.refresh_token.trim() ||
    String(body?.token_type).toLowerCase() !== "bearer" ||
    !Number.isFinite(body?.expires_in) || body.expires_in <= 0 || body.expires_in > 86400 ||
    REQUIRED_SCOPES.some((scope) => !scopes.has(scope)) ||
    [...scopes].some((scope) => !REQUIRED_SCOPES.includes(scope))
  ) throw unavailable("Railway did not return the required restricted offline viewer credential. Re-enroll with the required scopes.");
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    expiresAt: nowMs + body.expires_in * 1000,
  };
}

/**
 * The database compare-and-set claims a rotating refresh token before making a
 * provider request. A crash/unknown provider outcome requires a new enrollment
 * rather than replaying a possibly already-rotated token.
 */
export async function resolveRailwayOAuthToken({ env = process.env, store, fetchImpl = fetch, now = () => new Date() } = {}) {
  const managed = config(env);
  if (!managed) return (env.RAILWAY_OAUTH_ACCESS_TOKEN ?? "").trim();
  if (!store?.getProviderCredential || !store?.compareAndSetProviderCredential) {
    throw unavailable("Managed Railway OAuth requires the durable release-authority PostgreSQL store.");
  }
  const { clientId, clientSecret, version, key, bootstrapToken } = managed;
  const existing = await store.getProviderCredential(PROVIDER);
  const record = existing ? unseal(existing.sealed, key) : null;
  if (record && (record.version > version || (record.version === version && record.clientId !== clientId))) {
    throw unavailable("Railway OAuth enrollment has changed; use the current enrollment configuration.");
  }
  const nowMs = now().getTime();
  let refreshToken;
  if (!record || record.version < version) {
    if (!bootstrapToken) throw unavailable("Railway OAuth viewer consent is required for the new enrollment.");
    refreshToken = bootstrapToken;
  } else {
    if (record.state !== "ready") {
      throw unavailable("Railway OAuth refresh is in progress or had an uncertain outcome. If it persists, obtain fresh viewer consent with a higher enrollment version.");
    }
    if (record.expiresAt > nowMs + REFRESH_MARGIN_MS) return record.accessToken;
    refreshToken = record.refreshToken;
  }

  // No token in the pending record. Never retry an uncertain rotation.
  const pending = { version, clientId, state: "refreshing" };
  const claimedRevision = await store.compareAndSetProviderCredential(PROVIDER, existing?.revision ?? null, seal(pending, key));
  if (claimedRevision === null) {
    throw unavailable("Another release-authority request is refreshing the Railway viewer credential; retry the verification.");
  }

  let fresh;
  try {
    const response = await fetchImpl(TOKEN_ENDPOINT, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw unavailable("Railway rejected the credential refresh.");
    fresh = validateTokenResponse(await response.json(), nowMs);
  } catch {
    throw unavailable("Railway OAuth refresh did not complete safely. Obtain fresh viewer consent with a higher enrollment version.");
  }
  const saved = await store.compareAndSetProviderCredential(PROVIDER, claimedRevision, seal({
    version, clientId, state: "ready", ...fresh,
  }, key));
  if (saved === null) throw unavailable("Railway OAuth enrollment changed during refresh; retry with the current enrollment.");
  return fresh.accessToken;
}

/** Configuration-only signal; never asserts provider access or launch eligibility. */
export async function describeRailwayOAuthConfiguration({ env = process.env, store } = {}) {
  let managed;
  try { managed = config(env); } catch { return "CONFIGURATION_INCOMPLETE"; }
  if (!managed) return env.RAILWAY_OAUTH_ACCESS_TOKEN?.trim() ? "TEMPORARY_ACCESS_TOKEN" : "CONSENT_REQUIRED";
  if (!store?.getProviderCredential) return "CONFIGURATION_INCOMPLETE";
  try {
    const existing = await store.getProviderCredential(PROVIDER);
    if (!existing) return managed.bootstrapToken ? "BOOTSTRAP_CONFIGURED" : "CONSENT_REQUIRED";
    const record = unseal(existing.sealed, managed.key);
    if (record.version > managed.version || (record.version === managed.version && record.clientId !== managed.clientId)) return "CONFIGURATION_INCOMPLETE";
    if (record.version < managed.version) return managed.bootstrapToken ? "BOOTSTRAP_CONFIGURED" : "CONSENT_REQUIRED";
    return record.state === "ready" ? "DURABLE_CREDENTIAL_STORED" : "REFRESH_PENDING_OR_RECONSENT_REQUIRED";
  } catch {
    return "CONFIGURATION_INCOMPLETE";
  }
}


const ENROLLMENT = "railway-workspace-viewer-enrollment";
const CALLBACK_PATH = "/v1/release-authority/oauth/railway/callback";

function enrollmentConfiguration(env) {
  const managed = config(env);
  if (!managed) throw unavailable("Configure the confidential Railway OAuth application first.");
  let redirectUri;
  try {
    const parsed = new URL(env.RAILWAY_OAUTH_REDIRECT_URI);
    if (parsed.protocol !== "https:" || parsed.pathname !== CALLBACK_PATH || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error();
    redirectUri = parsed.toString();
  } catch {
    throw unavailable("Configure the exact HTTPS Railway OAuth callback URI.");
  }
  return { ...managed, redirectUri };
}

function sameState(a, b) {
  return typeof a === "string" && typeof b === "string" && a.length === b.length &&
    /^[A-Za-z0-9_-]{43}$/.test(a) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/** Only the independently authenticated release-operator admin endpoint may begin consent. */
export async function beginRailwayOAuthEnrollment({ env = process.env, store, now = () => new Date() }) {
  const managed = enrollmentConfiguration(env);
  if (!store?.getProviderCredential || !store?.compareAndSetProviderCredential) throw unavailable("Durable PostgreSQL credential store required.");
  const current = await store.getProviderCredential(PROVIDER);
  const active = current ? unseal(current.sealed, managed.key) : null;
  if (active && active.version >= managed.version) throw unavailable("Increase the enrollment version before replacing a previously used credential.");
  const previous = await store.getProviderCredential(ENROLLMENT);
  // Replacing an unconsumed consent link invalidates it; callback replay cannot succeed.
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const expiresAt = now().getTime() + 600_000;
  const revision = await store.compareAndSetProviderCredential(ENROLLMENT, previous?.revision ?? null, seal({
    state, verifier, expiresAt, version: managed.version, clientId: managed.clientId, redirectUri: managed.redirectUri,
  }, managed.key));
  if (revision === null) throw unavailable("Another enrollment was started; request a new consent link.");
  const url = new URL("https://backboard.railway.com/oauth/auth");
  url.search = new URLSearchParams({
    client_id: managed.clientId, response_type: "code", redirect_uri: managed.redirectUri,
    scope: REQUIRED_SCOPES.join(" "), prompt: "consent", state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
  }).toString();
  return { authorizationUrl: url.toString(), expiresAt: new Date(expiresAt).toISOString() };
}

/** Public callback accepts only a one-time, operator-created, unexpired PKCE state. */
export async function completeRailwayOAuthEnrollment({ env = process.env, store, fetchImpl = fetch, now = () => new Date(), state, code }) {
  const managed = enrollmentConfiguration(env);
  if (!store?.getProviderCredential || !store?.compareAndSetProviderCredential) throw unavailable("Durable PostgreSQL credential store required.");
  const pending = await store.getProviderCredential(ENROLLMENT);
  const record = pending ? unseal(pending.sealed, managed.key) : null;
  if (!record || record.consumed || !sameState(state, record.state) || record.expiresAt <= now().getTime() ||
      record.version !== managed.version || record.clientId !== managed.clientId || record.redirectUri !== managed.redirectUri ||
      typeof code !== "string" || !code || code.length > 4096) throw unavailable("Railway OAuth consent is invalid or expired. Start a fresh release-operator enrollment.");
  const consumed = await store.compareAndSetProviderCredential(ENROLLMENT, pending.revision, seal({ consumed: true }, managed.key));
  if (consumed === null) throw unavailable("Railway OAuth consent was already used.");
  // Reserve credential generation before contacting provider, preventing competing
  // bootstrap/consent exchanges from overwriting the current authorization.
  const current = await store.getProviderCredential(PROVIDER);
  const active = current ? unseal(current.sealed, managed.key) : null;
  if (active && active.version >= managed.version) throw unavailable("Railway OAuth enrollment version has already been used.");
  const reserved = await store.compareAndSetProviderCredential(PROVIDER, current?.revision ?? null, seal({
    version: managed.version, clientId: managed.clientId, state: "refreshing",
  }, managed.key));
  if (reserved === null) throw unavailable("Railway OAuth enrollment changed; start a fresh enrollment.");
  let fresh;
  try {
    const response = await fetchImpl(TOKEN_ENDPOINT, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(`${managed.clientId}:${managed.clientSecret}`).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded", accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code", code, redirect_uri: managed.redirectUri, code_verifier: record.verifier,
      }),
      redirect: "error", signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw unavailable("Railway rejected the consent exchange.");
    fresh = validateTokenResponse(await response.json(), now().getTime());
  } catch {
    throw unavailable("Railway consent exchange did not complete safely. Obtain fresh consent with a higher enrollment version.");
  }
  if (await store.compareAndSetProviderCredential(PROVIDER, reserved, seal({
    version: managed.version, clientId: managed.clientId, state: "ready", ...fresh,
  }, managed.key)) === null) throw unavailable("Railway OAuth enrollment changed before saving.");
  return { enrolled: true, authorizesCommercialLaunch: false };
}
