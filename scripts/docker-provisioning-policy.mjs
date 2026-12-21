// Disposable image acquisition only. Never replay database or financial mutations.
function isPermanentDockerProvisioningFailure(output) {
  return /error TS\d+|failed to compile|EINTEGRITY|ERESOLVE|EUSAGE|lockfile.*(?:invalid|out of sync)|certificate.*(?:invalid|expired)|unauthorized|authentication required|denied:|no space left|out of memory|oomkill|exit code: 137|AssertionError|migration.*(?:failed|error)|P30\d{2}/i.test(String(output ?? ""));
}

export function isTransientDockerProvisioningFailure(output) {
  const value = String(output ?? "");
  if (isPermanentDockerProvisioningFailure(value)) return false;
  // Docker's Go HTTP client can report a token lookup timeout without the
  // literal `i/o timeout`. Scope it to official registry traffic, not a failed
  // browser assertion, migration or arbitrary application network response.
  const registryTimeout = /(?:public\.ecr\.aws|mirror\.gcr\.io|registry-1\.docker\.io|auth\.docker\.io|docker\.io\/library\/)[^\n]*(?:Client\.Timeout exceeded|context deadline exceeded|TLS handshake timeout|request canceled while waiting for connection)/i.test(value);
  return registryTimeout || /\btoomanyrequests:\s*(?:rate exceeded|data limit exceeded|too many requests|you have reached)|\b429 Too Many Requests\b|npm (?:ERR!|error) (?:code|network read) (?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED)|registry-1\.docker\.io[^\n]*?(?:502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout)|(?:failed to (?:resolve source metadata|fetch|copy)|error response from daemon)[^\n]*(?:502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout|connection reset by peer|i\/o timeout)|failed to receive status:\s*rpc error:\s*code = Unavailable desc = error reading from server:\s*EOF\b/i.test(value);
}

export function isDisposableImageAcquisition(args, projectName) {
  // Keep this inventory in step with the actual isolated runner identities.
  // The phase10 payment runner overrides KT_SMOKE_PROJECT_NAME; matching only
  // the workflow-level CI project name leaves its Docker pull unprotected.
  return typeof projectName === "string" && /^kt-couriers-(?:baseline-smoke|gate4|ci-[a-z0-9-]+|e2e-[a-z0-9-]+|phaseb-runtime|phase[89]-disposable-[a-z0-9-]+|phase10-payment-disposable-[a-z0-9-]+|(?:store|driver)-earning-[a-z0-9-]+|refund-[a-z0-9-]+|closure(?:-host)?-[a-z0-9-]+|migration-upgrade-[a-z0-9-]+|new-phase1-[a-z0-9-]+|recovery-[a-z0-9-]+)(?:-[a-z0-9-]+)?$/.test(projectName) &&
    Array.isArray(args) && (args[0] === "build" || args[0] === "pull");
}

export function runBoundedImageAcquisition(execute, pause, report) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const result = execute();
    if (result.status === 0 || attempt === 3 || result.signal || result.error) return result;
    const output = `${result.stdout || ""}\n${result.stderr || ""}`;
    if (!isTransientDockerProvisioningFailure(output)) return result;
    report(attempt);
    pause(attempt * 5000);
  }
  throw new Error("Unreachable image provisioning retry state.");
}

// These registries distribute Docker Official Images. A fallback is restricted
// to upstream Postgres/Redis images on an isolated runner; never retag arbitrary
// images or retry a failed migration/test. No credentials are required.
export function officialImageMirror(image) {
  const match = /^public\.ecr\.aws\/docker\/library\/((?:postgres:(?:16|18)-alpine|redis:7-alpine))$/.exec(image);
  return match ? `mirror.gcr.io/library/${match[1]}` : null;
}

export function acquireDisposableOfficialImage(image, docker, pause, report) {
  if (docker(["image", "inspect", image]).status === 0) return { status: 0 };
  const mirror = officialImageMirror(image);
  return runBoundedImageAcquisition(() => {
    const primary = docker(["pull", image]);
    if (primary.status === 0 || primary.signal || primary.error || !mirror || !isTransientDockerProvisioningFailure(`${primary.stdout || ""}\n${primary.stderr || ""}`)) return primary;
    const cached = docker(["pull", mirror]);
    if (cached.status === 0) return docker(["image", "tag", mirror, image]);
    // Google only caches popular tags. Fall back to the original, explicitly
    // allowlisted Docker Official Image if the cache is unavailable or misses.
    // Do not bypass authentication, certificate or integrity errors on it.
    const cacheError = `${cached.stdout || ""}\n${cached.stderr || ""}`;
    if (cached.signal || cached.error || isPermanentDockerProvisioningFailure(cacheError)) return cached;
    if (isTransientDockerProvisioningFailure(cacheError) ||
        /manifest unknown|manifest[^\n]*not found|not found: manifest|name unknown/i.test(cacheError)) {
      const upstream = mirror.replace(/^mirror\.gcr\.io\//, "docker.io/");
      const official = docker(["pull", upstream]);
      if (official.status === 0) return docker(["image", "tag", upstream, image]);
      if (official.signal || official.error ||
          !isTransientDockerProvisioningFailure(`${official.stdout || ""}\n${official.stderr || ""}`)) return official;
    } else {
      return cached;
    }
    // Preserve the original classified failure, allowing bounded primary
    // retries when the alternate registry doesn't cache this particular tag.
    return primary;
  }, pause, report);
}

/** Provision the database/cache before Compose's first attempt to start them.
 * Only exact disposable projects use this path; migration/seed operations
 * remain single-attempt and ordinary developer/production projects unchanged.
 */
export function prepareDisposableComposeStart(args, projectName, images, docker, pause, report) {
  if (args[0] !== "up" || !isDisposableImageAcquisition(["pull"], projectName)) return { args };
  const selected = args.filter(value => !value.startsWith("-")).slice(1);
  const needsDb = selected.length === 0 || selected.some(value => value !== "redis");
  const needsRedis = selected.length === 0 || selected.some(value => value !== "db");
  for (const image of [...(needsDb && images.db ? [images.db] : []), ...(needsRedis && images.redis ? [images.redis] : [])]) {
    const acquired = acquireDisposableOfficialImage(image, docker, pause, report);
    if (acquired.status !== 0) return { args, failure: acquired };
  }
  // For DB/Redis-only starts, the exact image is now local. Do not allow
  // Compose to make an unprotected second network pull.
  const onlyPreparedServices = selected.length > 0 && selected.every(service =>
    (service === "db" && images.db) || (service === "redis" && images.redis));
  return { args: onlyPreparedServices && !args.some(value => value === "--pull" || value.startsWith("--pull="))
    ? ["up", "--pull", "never", ...args.slice(1)] : args };
}

// The migration and seed image use the same root Dockerfile as the runtime.
// BuildKit resolves FROM metadata independently of a docker image tag, so the
// Postgres/Redis pre-pull protection alone cannot protect this build.
export function buildDisposableWithOfficialNodeFallback(args, execute) {
  const primary = execute(args);
  if (primary.status === 0 || primary.signal || primary.error || args[0] !== "build") return primary;
  const failure = `${primary.stdout || ""}\n${primary.stderr || ""}`;
  const nodeRegistryFailure = failure.split("\n").some(line =>
    /public\.ecr\.aws\/(?:v2\/)?docker\/library\/node(?:[:/]|$)/i.test(line) &&
    /429|toomanyrequests|failed to resolve source metadata|failed to copy|failed to fetch/i.test(line));
  if (!nodeRegistryFailure || !isTransientDockerProvisioningFailure(failure)) return primary;
  for (const image of ["mirror.gcr.io/library/node:24-bookworm-slim", "docker.io/library/node:24-bookworm-slim"]) {
    const alternate = execute(["build", "--build-arg", `KT_NODE_BASE_IMAGE=${image}`, ...args.slice(1)]);
    if (alternate.status === 0 || alternate.signal || alternate.error) return alternate;
    const output = `${alternate.stdout || ""}\n${alternate.stderr || ""}`;
    if (isPermanentDockerProvisioningFailure(output) ||
        (!isTransientDockerProvisioningFailure(output) && !/manifest unknown|manifest[^\n]*not found|not found: manifest|name unknown/i.test(output))) {
      return alternate;
    }
  }
  return primary;
}

// Never retry the migration itself. Separate the pre-existing combined
// Compose command into an acquisition step and a single database operation.
export function splitDisposableMigratorBuild(args, projectName) {
  return isDisposableImageAcquisition(["build"], projectName) &&
    args.length === 4 && args.join(" ") === "run --build --rm migrate"
    ? { build: ["build", "migrate"], run: ["run", "--rm", "migrate"] }
    : null;
}
