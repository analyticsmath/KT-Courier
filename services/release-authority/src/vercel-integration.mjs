import { createHash } from "node:crypto";

const TOKEN_ENDPOINT = "https://api.vercel.com/v2/oauth/access_token";
const REQUIRED_SCOPES = Object.freeze([
  "read:deployment", "read:domain", "read:integration-configuration", "read:project",
]);
const MANAGED_KEYS = [
  "VERCEL_INTEGRATION_CLIENT_ID", "VERCEL_INTEGRATION_CLIENT_SECRET",
  "VERCEL_INTEGRATION_INSTALLATION_ID", "VERCEL_INTEGRATION_REDIRECT_URI",
];
const pinnedTeamId = "team_0IBgTAc3EsQ6Pgloay5fuKHN";
const pinnedProjectId = "prj_vlJrGktEcTIOCMZTAj6QTnrZEev2";
const cache = new Map();

function unavailable(message) {
  return Object.assign(new Error(message), { code: "VERCEL_INTEGRATION_UNAVAILABLE", status: 503 });
}

function getConfiguration(env, { requireInstallation = true } = {}) {
  const get = (key) => String(env[key] ?? "").trim();
  if (!MANAGED_KEYS.some((key) => get(key))) return null;
  const clientId = get("VERCEL_INTEGRATION_CLIENT_ID");
  const clientSecret = get("VERCEL_INTEGRATION_CLIENT_SECRET");
  const installationId = get("VERCEL_INTEGRATION_INSTALLATION_ID");
  const redirectUri = get("VERCEL_INTEGRATION_REDIRECT_URI");
  const teamId = get("VERCEL_TEAM_ID");
  const projectId = get("VERCEL_PROJECT_ID");
  if (!/^oac_[A-Za-z0-9]+$/.test(clientId) || !clientSecret || /[:\r\n]/.test(clientSecret) ||
      (requireInstallation && !/^icfg_[A-Za-z0-9]+$/.test(installationId)) ||
      (installationId && !/^icfg_[A-Za-z0-9]+$/.test(installationId)) ||
      teamId !== pinnedTeamId || projectId !== pinnedProjectId) {
    throw unavailable("Configure the Vercel private integration credentials and the pinned KT Couriers installation.");
  }
  let callback;
  try { callback = new URL(redirectUri); } catch { throw unavailable("Configure the Vercel HTTPS installation callback."); }
  if (callback.protocol !== "https:" || callback.username || callback.password ||
      callback.search || callback.hash || callback.pathname !== "/v1/release-authority/oauth/vercel/callback") {
    throw unavailable("Configure the Vercel HTTPS installation callback.");
  }
  return { clientId, clientSecret, installationId, redirectUri, teamId, projectId };
}

// Reject missing, additional or write scopes rather than accepting downscoped or broad credentials.
function exactScopes(value) {
  const scopes = typeof value === "string" ? value.trim().split(/\s+/) : value;
  return Array.isArray(scopes) && scopes.length === REQUIRED_SCOPES.length &&
    REQUIRED_SCOPES.every((scope) => scopes.includes(scope));
}

async function requestAccessToken(config, form, fetchImpl) {
  const codeExchange = form.grant_type === "authorization_code";
  const response = await fetchImpl(TOKEN_ENDPOINT, {
    method: "POST",
    headers: {
      ...(!codeExchange && { authorization: `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString("base64")}` }),
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: new URLSearchParams(codeExchange ? { ...form, client_id: config.clientId, client_secret: config.clientSecret } : form),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw unavailable("Vercel did not authorize the private integration token exchange.");
  const payload = await response.json();
  if (typeof payload.access_token !== "string" || !payload.access_token ||
      String(payload.token_type).toLowerCase() !== "bearer" ||
      !/^icfg_[A-Za-z0-9]+$/.test(payload.installation_id ?? "") ||
      payload.team_id !== config.teamId || !exactScopes(payload.scope) ||
      !Number.isInteger(payload.expires_in) || payload.expires_in <= 60 || payload.expires_in > 3600 ||
      (config.installationId && payload.installation_id !== config.installationId)) {
    throw unavailable("Vercel token identity, expiry or read-only scopes do not match the required installation.");
  }
  return payload;
}

async function verifyInstallation(config, token, fetchImpl) {
  const response = await fetchImpl(
    `https://api.vercel.com/v1/integrations/configuration/${encodeURIComponent(config.installationId)}?teamId=${encodeURIComponent(config.teamId)}`,
    {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!response.ok) throw unavailable("Vercel integration access could not be verified.");
  const grant = await response.json();
  if (grant.id !== config.installationId || grant.integrationId !== config.clientId ||
      grant.ownerId !== config.teamId || grant.teamId !== config.teamId ||
      grant.projectSelection !== "selected" || !Array.isArray(grant.projects) ||
      grant.projects.length !== 1 || grant.projects[0] !== config.projectId ||
      !exactScopes(grant.scopes) || (grant.status != null && grant.status !== "ready") ||
      grant.disabledAt != null || grant.deletedAt != null || grant.deleteRequestedAt != null ||
      grant.customerDeleteRequestedAt != null) {
    throw unavailable("Vercel integration must be active, read-only and restricted to the single KT Couriers project.");
  }
}

/** Installation code is provided only by the authenticated release operator. Never return the token. */
export async function exchangeVercelInstallationCode({ env = process.env, code, fetchImpl = fetch }) {
  const config = getConfiguration(env, { requireInstallation: false });
  if (!config || typeof code !== "string" || !code.trim() || code.length > 4096) {
    throw unavailable("Vercel integration configuration and a fresh authorization code are required.");
  }
  const payload = await requestAccessToken(config, {
    grant_type: "authorization_code", code: code.trim(), redirect_uri: config.redirectUri,
  }, fetchImpl);
  const installed = { ...config, installationId: payload.installation_id };
  // Do not retain the code-exchange token. Check the same short-lived authentication used at runtime.
  const runtime = await requestAccessToken(installed, {
    grant_type: "client_credentials", installation_id: installed.installationId,
  }, fetchImpl);
  await verifyInstallation(installed, runtime.access_token, fetchImpl);
  return { installationId: installed.installationId, projectId: config.projectId, teamId: config.teamId, verified: true };
}

export function describeVercelIntegrationConfiguration(env = process.env) {
  try {
    const config = getConfiguration(env);
    return config || (env.VERCEL_TOKEN?.trim() && env.VERCEL_TEAM_ID?.trim() && env.VERCEL_PROJECT_ID?.trim())
      ? "CONFIGURED_UNVERIFIED" : "AUTHENTICATION_REQUIRED";
  } catch {
    return "AUTHENTICATION_REQUIRED";
  }
}

export async function resolveVercelIntegrationToken({ env = process.env, fetchImpl = fetch, now = () => new Date() } = {}) {
  const config = getConfiguration(env);
  // Backwards-compatible dedicated viewer token only if managed configuration is entirely absent.
  if (!config) return String(env.VERCEL_TOKEN ?? "").trim();
  const key = createHash("sha256").update(JSON.stringify(config)).digest("hex");
  const nowMs = now().getTime();
  let entry = cache.get(key);
  if (!entry || entry.expiresAt <= nowMs + 60_000) {
    const payload = await requestAccessToken(config, {
      grant_type: "client_credentials", installation_id: config.installationId,
    }, fetchImpl);
    entry = { token: payload.access_token, expiresAt: nowMs + payload.expires_in * 1000 };
    // Only one production integration is supported; do not accumulate obsolete credentials.
    cache.clear();
    cache.set(key, entry);
  }
  try {
    // Check the installation on every evidence operation; permissions can change after token issue.
    await verifyInstallation(config, entry.token, fetchImpl);
  } catch (error) {
    cache.delete(key);
    throw error;
  }
  return entry.token;
}
