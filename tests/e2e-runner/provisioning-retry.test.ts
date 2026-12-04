import { describe, expect, it } from "vitest";
import { isTransientE2EProvisioningFailure } from "../../scripts/e2e-runner-policy.mjs";

describe("disposable E2E dependency transport retry classification", () => {
  it.each([
    "npm error code ECONNRESET",
    "npm error network read ECONNRESET",
    'db Error Head "https://registry-1.docker.io/v2/library/postgres/manifests/16-alpine": received unexpected HTTP status: 502 Bad Gateway',
    "failed to resolve source metadata: 503 Service Unavailable",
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
  ])("fails closed for deterministic failure: %s", output => {
    expect(isTransientE2EProvisioningFailure(output)).toBe(false);
  });
});
