import { describe, expect, it, vi } from "vitest";
import { acquireDisposableOfficialImage, isDisposableImageAcquisition, isTransientDockerProvisioningFailure, officialImageMirror } from "../../scripts/docker-provisioning-policy.mjs";

const image = "public.ecr.aws/docker/library/postgres:16-alpine";
const mirror = "mirror.gcr.io/library/postgres:16-alpine";
const missing = { status: 1, stderr: "No such image" };
const throttled = { status: 1, stderr: "toomanyrequests: Rate exceeded" };
const ok = { status: 0 };
describe("isolated CI official-image acquisition", () => {
  it("recognizes the actual ECR failure and includes the earning-runner project IDs", () => {
    expect(isTransientDockerProvisioningFailure(throttled.stderr)).toBe(true);
    expect(isTransientDockerProvisioningFailure("Error response from daemon: toomanyrequests: Data limit exceeded")).toBe(true);
    for (const project of ["kt-couriers-store-earning-abc", "kt-couriers-driver-earning-abc", "kt-couriers-ci-phase75-dispatch-abc"]) {
      expect(isDisposableImageAcquisition(["pull", "db"], project)).toBe(true);
      expect(isDisposableImageAcquisition(["up", "-d", "db"], project)).toBe(false);
    }
    expect(isDisposableImageAcquisition(["pull"], "kt-couriers")).toBe(false);
  });
  it("uses the second official image cache only after a transient failure and retags exact version", () => {
    const docker = vi.fn().mockReturnValueOnce(missing).mockReturnValueOnce(throttled).mockReturnValueOnce(ok).mockReturnValueOnce(ok);
    expect(acquireDisposableOfficialImage(image, docker, vi.fn(), vi.fn()).status).toBe(0);
    expect(docker.mock.calls.map(args => args[0])).toEqual([["image", "inspect", image], ["pull", image], ["pull", mirror], ["image", "tag", mirror, image]]);
  });
  it("does not substitute on unauthorized or custom images; fails closed if neither registry responds", () => {
    expect(officialImageMirror("untrusted.example/postgres:16-alpine")).toBeNull();
    const docker = vi.fn().mockReturnValueOnce(missing).mockReturnValueOnce({ status: 1, stderr: "unauthorized" });
    expect(acquireDisposableOfficialImage(image, docker, vi.fn(), vi.fn()).status).toBe(1);
    expect(docker).toHaveBeenCalledTimes(2);
    const down = vi.fn().mockReturnValueOnce(missing).mockReturnValue(throttled);
    expect(acquireDisposableOfficialImage(image, down, vi.fn(), vi.fn()).status).toBe(1);
    expect(down).toHaveBeenCalledTimes(7);
  });
});
