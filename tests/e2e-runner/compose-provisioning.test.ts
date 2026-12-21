import { beforeEach, describe, expect, it, vi } from "vitest";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawnSync: spawn }));
import { runCompose } from "../../scripts/docker-common.mjs";

const projectName = "kt-couriers-e2e-123-456";
const env = {};
const postgres = "public.ecr.aws/docker/library/postgres:16-alpine";
const redis = "public.ecr.aws/docker/library/redis:7-alpine";
const mirror = "mirror.gcr.io/library/postgres:16-alpine";
const ok = { status: 0, stdout: "", stderr: "" };
const missing = { status: 1, stderr: "No such image" };
const timeout = { status: 1, stderr: 'Error response from daemon: Head "https://public.ecr.aws/v2/docker/library/postgres/manifests/16-alpine": Get "https://public.ecr.aws/token/?scope=repository%3Adocker%2Flibrary%2Fpostgres%3Apull&service=public.ecr.aws": net/http: request canceled while waiting for connection (Client.Timeout exceeded while awaiting headers)' };
const throttled = { status: 1, stderr: "failed to solve: public.ecr.aws/docker/library/node:24-bookworm-slim: failed to resolve source metadata for public.ecr.aws/docker/library/node:24-bookworm-slim: failed to copy: 429 Too Many Requests - Server message: toomanyrequests: Data limit exceeded" };
const commands = () => spawn.mock.calls.map(([, args]) => args as string[]);

describe("actual disposable E2E Compose dispatch", () => {
  beforeEach(() => spawn.mockReset());

  it("uses the shared official Node fallback after the observed migration-image build throttle", () => {
    spawn.mockReturnValueOnce(throttled).mockReturnValueOnce(ok);
    expect(runCompose(["build", "migrate"], { projectName, env, extraComposeFiles: ["compose.e2e.yml"] })).toEqual(ok);
    expect(commands()).toHaveLength(2);
    expect(commands()[0].slice(-2)).toEqual(["build", "migrate"]);
    expect(commands()[1].slice(-4)).toEqual(["build", "--build-arg", "KT_NODE_BASE_IMAGE=mirror.gcr.io/library/node:24-bookworm-slim", "migrate"]);
  });

  it("acquires the exact database tag through the official mirror after the observed registry token timeout", () => {
    spawn.mockReturnValueOnce(missing).mockReturnValueOnce(timeout).mockReturnValueOnce(ok).mockReturnValueOnce(ok).mockReturnValueOnce(ok);
    const result = runCompose(["up", "-d", "--no-build", "db"], { projectName, env });
    expect(result).toEqual(ok);
    expect(commands().slice(0, 4)).toEqual([
      ["image", "inspect", postgres], ["pull", postgres], ["pull", mirror], ["image", "tag", mirror, postgres],
    ]);
    expect(commands()[4].slice(-6)).toEqual(["up", "--pull", "never", "-d", "--no-build", "db"]);
  });

  it("acquires both dependencies before ingress, but never rebuilds, pulls again or retries a failed service startup", () => {
    const failed = { status: 1, stderr: timeout.stderr };
    spawn.mockReturnValueOnce(ok).mockReturnValueOnce(ok).mockReturnValueOnce(failed);
    const args = ["up", "-d", "--no-build", "--pull=never", "e2e-ingress"];
    expect(runCompose(args, { projectName, env })).toEqual(failed);
    expect(commands().slice(0, 2)).toEqual([["image", "inspect", postgres], ["image", "inspect", redis]]);
    expect(commands()[2].slice(-args.length)).toEqual(args);
    expect(commands()).toHaveLength(3);
  });

  it("never retries a migration command or allows a fallback for the normal Compose project", () => {
    spawn.mockReturnValue(throttled);
    expect(runCompose(["run", "--rm", "migrate"], { projectName, env })).toEqual(throttled);
    expect(runCompose(["build", "migrate"], { projectName: "kt-couriers", env })).toEqual(throttled);
    expect(commands()).toHaveLength(2);
  });
});
