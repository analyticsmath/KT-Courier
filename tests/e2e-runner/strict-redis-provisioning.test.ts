import { describe, expect, it, vi } from "vitest";
import { startRedisWithPortRetry } from "../../scripts/run-strict-redis-integration.mjs";

const image = "public.ecr.aws/docker/library/redis:7-alpine";
const mirror = "mirror.gcr.io/library/redis:7-alpine";
const upstream = "docker.io/library/redis:7-alpine";
const ok = { status: 0 };
const missing = { status: 1, stderr: "No such image" };
const throttled = { status: 1, stderr: "docker: toomanyrequests: Rate exceeded" };
const collision = { status: 1, stderr: "Bind for 127.0.0.1:33301 failed: port is already allocated" };
const getArgs = (docker: ReturnType<typeof vi.fn>) => docker.mock.calls.map(([args]) => args as string[]);

function fixture() {
  return { runDocker: vi.fn(), wait: vi.fn().mockResolvedValue(true), allocatePort: vi.fn().mockResolvedValue(33301), sleep: vi.fn(), report: vi.fn(), requestedPort: "" };
}

describe("strict Redis certification provisioning", () => {
  it("recovers from the observed ECR throttle using the allowlisted mirror before starting a real Redis container", async () => {
    const f = fixture();
    f.runDocker.mockReturnValueOnce(missing).mockReturnValueOnce(throttled).mockReturnValueOnce(ok).mockReturnValueOnce(ok).mockReturnValueOnce(ok);
    const result = await startRedisWithPortRetry(f);
    expect(getArgs(f.runDocker).slice(0, 4)).toEqual([["image", "inspect", image], ["pull", image], ["pull", mirror], ["image", "tag", mirror, image]]);
    expect(getArgs(f.runDocker)[4]).toEqual(["run", "--pull=never", "--rm", "-d", "--name", result.containerName, "-p", "127.0.0.1:33301:6379", image]);
    expect(f.wait).toHaveBeenCalledWith("redis://127.0.0.1:33301", 20000);
    expect(f.sleep).not.toHaveBeenCalled();
  });
  it("uses a local official image without a registry request and retries only an ephemeral port collision", async () => {
    const f = fixture();
    f.allocatePort.mockReset().mockResolvedValueOnce(33301).mockResolvedValueOnce(33302);
    f.runDocker.mockReturnValueOnce(ok).mockReturnValueOnce(collision).mockReturnValueOnce(ok).mockReturnValueOnce(ok);
    const result = await startRedisWithPortRetry(f);
    expect(result.port).toBe(33302);
    expect(getArgs(f.runDocker).map(args => args[0])).toEqual(["image", "run", "stop", "run"]);
    expect(f.wait).toHaveBeenCalledTimes(1);
  });
  it("fails closed when all three official registries remain throttled after bounded acquisition retries", async () => {
    const f = fixture();
    f.runDocker.mockReturnValueOnce(missing).mockReturnValue(throttled);
    await expect(startRedisWithPortRetry(f)).rejects.toThrow("Unable to acquire disposable Redis image");
    expect(getArgs(f.runDocker)).toEqual([
      ["image", "inspect", image],
      ...Array.from({ length: 3 }, () => [["pull", image], ["pull", mirror], ["pull", upstream]]).flat(),
    ]);
    expect(f.sleep.mock.calls.map(([ms]) => ms)).toEqual([5000, 10000]);
    expect(f.wait).not.toHaveBeenCalled();
    expect(getArgs(f.runDocker).some(args => args[0] === "run")).toBe(false);
  });
  it("uses the exact upstream Docker Official Image when both caches are unavailable", async () => {
    const f = fixture();
    f.runDocker.mockReturnValueOnce(missing).mockReturnValueOnce(throttled)
      .mockReturnValueOnce({ status: 1, stderr: "manifest unknown" })
      .mockReturnValueOnce(ok).mockReturnValueOnce(ok).mockReturnValueOnce(ok);
    const result = await startRedisWithPortRetry(f);
    expect(getArgs(f.runDocker)).toEqual([
      ["image", "inspect", image], ["pull", image], ["pull", mirror], ["pull", upstream],
      ["image", "tag", upstream, image],
      ["run", "--pull=never", "--rm", "-d", "--name", result.containerName, "-p", "127.0.0.1:33301:6379", image],
    ]);
    expect(f.wait).toHaveBeenCalledWith("redis://127.0.0.1:33301", 20000);
    expect(f.sleep).not.toHaveBeenCalled();
  });
  it("does not fall back for authentication errors", async () => {
    const f = fixture();
    f.runDocker.mockReturnValueOnce(missing).mockReturnValueOnce({ status: 1, stderr: "unauthorized" });
    await expect(startRedisWithPortRetry(f)).rejects.toThrow("unauthorized");
    expect(f.runDocker).toHaveBeenCalledTimes(2);
    expect(f.wait).not.toHaveBeenCalled();
  });
  it("cleans up and fails when a container cannot provide a true Redis PONG", async () => {
    const f = fixture();
    f.runDocker.mockReturnValue(ok);
    f.wait.mockResolvedValue(false);
    await expect(startRedisWithPortRetry(f)).rejects.toThrow("did not respond to PONG");
    expect(getArgs(f.runDocker).map(args => args[0])).toEqual(["image", "run", "stop"]);
  });
  it("does not silently change an explicitly requested port", async () => {
    const f = fixture();
    f.runDocker.mockReturnValueOnce(ok).mockReturnValueOnce(collision).mockReturnValueOnce(ok);
    await expect(startRedisWithPortRetry({ ...f, requestedPort: "33301" })).rejects.toThrow("port is already allocated");
    expect(f.allocatePort).not.toHaveBeenCalled();
    expect(getArgs(f.runDocker).map(args => args[0])).toEqual(["image", "run", "stop"]);
  });
});
