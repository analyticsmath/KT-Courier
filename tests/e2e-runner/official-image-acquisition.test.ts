import { describe, expect, it, vi } from "vitest";
import { acquireDisposableOfficialImage, isDisposableImageAcquisition, isTransientDockerProvisioningFailure, officialImageMirror, prepareDisposableComposeStart } from "../../scripts/docker-provisioning-policy.mjs";

const image = "public.ecr.aws/docker/library/postgres:16-alpine";
const mirror = "mirror.gcr.io/library/postgres:16-alpine";
const missing = { status: 1, stderr: "No such image" };
const throttled = { status: 1, stderr: "toomanyrequests: Rate exceeded" };
const ok = { status: 0 };
describe("isolated CI official-image acquisition", () => {
  it("recognizes the actual ECR failure and includes every isolated database runner identity", () => {
    expect(isTransientDockerProvisioningFailure(throttled.stderr)).toBe(true);
    expect(isTransientDockerProvisioningFailure("Error response from daemon: toomanyrequests: Data limit exceeded")).toBe(true);
    for (const project of [
      "kt-couriers-phase10-payment-disposable-1797741692605-2308",
      "kt-couriers-phase9-disposable-123-456", "kt-couriers-phase8-disposable-123-456",
      "kt-couriers-refund-123-456", "kt-couriers-closure-123-456",
      "kt-couriers-closure-host-123-456", "kt-couriers-new-phase1-123-456",
      "kt-couriers-migration-upgrade-123-456", "kt-couriers-phaseb-runtime",
      "kt-couriers-recovery-123-456", "kt-couriers-baseline-smoke", "kt-couriers-gate4",
      "kt-couriers-e2e-abc", "kt-couriers-store-earning-abc", "kt-couriers-driver-earning-abc",
      "kt-couriers-ci-phase75-dispatch-abc",
    ]) {
      expect(isDisposableImageAcquisition(["pull", "db"], project)).toBe(true);
      expect(isDisposableImageAcquisition(["up", "-d", "db"], project)).toBe(false);
    }
    for (const project of ["kt-couriers", "production", "kt-couriers-production", "kt-couriers-phase10-payment"]) {
      expect(isDisposableImageAcquisition(["pull"], project)).toBe(false);
    }
  });
  it("uses the second official image cache only after a transient failure and retags exact version", () => {
    const docker = vi.fn().mockReturnValueOnce(missing).mockReturnValueOnce(throttled).mockReturnValueOnce(ok).mockReturnValueOnce(ok);
    expect(acquireDisposableOfficialImage(image, docker, vi.fn(), vi.fn()).status).toBe(0);
    expect(docker.mock.calls.map(args => args[0])).toEqual([["image", "inspect", image], ["pull", image], ["pull", mirror], ["image", "tag", mirror, image]]);
  });
  it("does not substitute on unauthorized or custom images; fails closed if all registries fail", () => {
    expect(officialImageMirror("untrusted.example/postgres:16-alpine")).toBeNull();
    const docker = vi.fn().mockReturnValueOnce(missing).mockReturnValueOnce({ status: 1, stderr: "unauthorized" });
    expect(acquireDisposableOfficialImage(image, docker, vi.fn(), vi.fn()).status).toBe(1);
    expect(docker).toHaveBeenCalledTimes(2);
    const down = vi.fn().mockReturnValueOnce(missing).mockReturnValue(throttled);
    expect(acquireDisposableOfficialImage(image, down, vi.fn(), vi.fn()).status).toBe(1);
    expect(down).toHaveBeenCalledTimes(10);
  });
  it("uses only the exact Docker Official Image when GCR does not cache PostgreSQL 18", () => {
    const primary = "public.ecr.aws/docker/library/postgres:18-alpine";
    const upstream = "docker.io/library/postgres:18-alpine";
    const docker = vi.fn().mockReturnValueOnce(missing).mockReturnValueOnce(throttled)
      .mockReturnValueOnce({ status: 1, stderr: "manifest unknown" }).mockReturnValueOnce(ok).mockReturnValueOnce(ok);
    expect(acquireDisposableOfficialImage(primary, docker, vi.fn(), vi.fn()).status).toBe(0);
    expect(docker.mock.calls.map(args => args[0])).toEqual([
      ["image", "inspect", primary], ["pull", primary], ["pull", "mirror.gcr.io/library/postgres:18-alpine"],
      ["pull", upstream], ["image", "tag", upstream, primary],
    ]);
  });
  it.each(["unauthorized", "unauthorized: manifest unknown", "certificate expired: manifest unknown", "EINTEGRITY: name unknown"])("does not bypass alternate registry security error %s", (stderr) => {
    const forbidden = { status: 1, stderr };
    const docker = vi.fn().mockReturnValueOnce(missing).mockReturnValueOnce(throttled).mockReturnValueOnce(forbidden);
    expect(acquireDisposableOfficialImage(image, docker, vi.fn(), vi.fn())).toEqual(forbidden);
    expect(docker).toHaveBeenCalledTimes(3);
  });
  it.each([16, 18])("prepares the actual payment-foundation Compose startup for PostgreSQL %i", major => {
    const primary = `public.ecr.aws/docker/library/postgres:${major}-alpine`;
    const cache = `mirror.gcr.io/library/postgres:${major}-alpine`;
    const docker = vi.fn().mockReturnValueOnce(missing).mockReturnValueOnce(throttled).mockReturnValueOnce(ok).mockReturnValueOnce(ok);
    const result = prepareDisposableComposeStart(["up", "-d", "db"], "kt-couriers-phase10-payment-disposable-1797741692605-2308",
      { db: primary, redis: "public.ecr.aws/docker/library/redis:7-alpine" }, docker, vi.fn(), vi.fn());
    expect(result).toEqual({ args: ["up", "--pull", "never", "-d", "db"] });
    expect(docker.mock.calls.map(args => args[0])).toEqual([
      ["image", "inspect", primary], ["pull", primary], ["pull", cache], ["image", "tag", cache, primary],
    ]);
  });
  it("does not start Compose after an acquisition failure, and does not prepare unrelated operations", () => {
    const args = ["up", "-d", "db"];
    const docker = vi.fn().mockReturnValueOnce(missing).mockReturnValue({ status: 1, stderr: "unauthorized" });
    const result = prepareDisposableComposeStart(args, "kt-couriers-phase10-payment-disposable-123-456", { db: image }, docker, vi.fn(), vi.fn());
    expect(result.failure).toEqual({ status: 1, stderr: "unauthorized" });
    docker.mockClear();
    expect(prepareDisposableComposeStart(args, "kt-couriers", { db: image }, docker, vi.fn(), vi.fn())).toEqual({ args });
    for (const command of [["run", "--rm", "migrate"], ["run", "--rm", "seed"], ["down", "-v"]]) {
      expect(prepareDisposableComposeStart(command, "kt-couriers-phase10-payment-disposable-123-456", { db: image }, docker, vi.fn(), vi.fn())).toEqual({ args: command });
    }
    expect(docker).not.toHaveBeenCalled();
  });
});
