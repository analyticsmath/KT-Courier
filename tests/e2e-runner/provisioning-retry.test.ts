import { describe, expect, it } from "vitest";
import { isTransientE2EProvisioningFailure } from "../../scripts/e2e-runner-policy.mjs";

describe("disposable E2E dependency transport retry classification", () => {
  it.each([
    "npm error code ECONNRESET",
    "npm error network read ECONNRESET",
    'db Error Head "https://registry-1.docker.io/v2/library/postgres/manifests/16-alpine": received unexpected HTTP status: 502 Bad Gateway',
    "failed to resolve source metadata: 503 Service Unavailable",
    'Error response from daemon: Head "https://public.ecr.aws/v2/docker/library/postgres/manifests/16-alpine": Get "https://public.ecr.aws/token/?scope=repository%3Adocker%2Flibrary%2Fpostgres%3Apull&service=public.ecr.aws": net/http: request canceled while waiting for connection (Client.Timeout exceeded while awaiting headers)',
    'failed to resolve source metadata: Head "https://mirror.gcr.io/v2/library/node/manifests/24-bookworm-slim": net/http: TLS handshake timeout',
  ])("retries known pre-test transport error: %s", output => {
    expect(isTransientE2EProvisioningFailure(output)).toBe(true);
  });
  it.each([
    "lib/readiness.ts(208,11): error TS2345",
    "npm error code EINTEGRITY\nnpm error code ECONNRESET",
    "npm error code EUSAGE",
    "AssertionError: expected 200 to equal 201",
    "Error response from daemon: unauthorized",
    "Error response from daemon: no space left on device",
    "request to internal application: Client.Timeout exceeded while awaiting headers",
    "https://public.ecr.aws/token: certificate expired; Client.Timeout exceeded",
  ])("fails closed for deterministic failure: %s", output => {
    expect(isTransientE2EProvisioningFailure(output)).toBe(false);
  });
});
