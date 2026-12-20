// Disposable image acquisition only. Never replay database or financial mutations.
export function isTransientDockerProvisioningFailure(output) {
  const value = String(output ?? "");
  if (/error TS\d+|failed to compile|EINTEGRITY|ERESOLVE|EUSAGE|lockfile.*(?:invalid|out of sync)|certificate.*(?:invalid|expired)|unauthorized|authentication required|denied:|no space left|out of memory|oomkill|exit code: 137|AssertionError|migration.*(?:failed|error)|P30\d{2}/i.test(value)) return false;
  return /\btoomanyrequests:\s*(?:rate exceeded|data limit exceeded|too many requests|you have reached)|\b429 Too Many Requests\b|npm (?:ERR!|error) (?:code|network read) (?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED)|registry-1\.docker\.io[^\n]*?(?:502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout)|(?:failed to (?:resolve source metadata|fetch|copy)|error response from daemon)[^\n]*(?:502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout|connection reset by peer|i\/o timeout)|failed to receive status:\s*rpc error:\s*code = Unavailable desc = error reading from server:\s*EOF\b/i.test(value);
}

export function isDisposableImageAcquisition(args, projectName) {
  return typeof projectName === "string" && /^kt-couriers-(?:baseline-smoke|gate4|ci-[a-z0-9-]+|e2e-[a-z0-9-]+|phaseb-runtime|phase8-disposable-[a-z0-9-]+|(?:store|driver)-earning-[a-z0-9-]+|recovery-[a-z0-9-]+)(?:-[a-z0-9-]+)?$/.test(projectName) &&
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

// Both registries distribute Docker Official Images. A fallback is restricted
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
    if (primary.status === 0 || !mirror || !isTransientDockerProvisioningFailure(`${primary.stdout || ""}\n${primary.stderr || ""}`)) return primary;
    const cached = docker(["pull", mirror]);
    if (cached.status === 0) return docker(["image", "tag", mirror, image]);
    // Preserve the original classified failure, allowing bounded primary
    // retries when the alternate registry doesn't cache this particular tag.
    return primary;
  }, pause, report);
}
