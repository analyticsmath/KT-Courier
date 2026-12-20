import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import process from "node:process";
import Redis from "ioredis";
import { findAvailableLoopbackPort, isHostPortBindingConflict } from "./docker-common.mjs";
import { acquireDisposableOfficialImage } from "./docker-provisioning-policy.mjs";

const REDIS_IMAGE = "public.ecr.aws/docker/library/redis:7-alpine";
const log = (message) => console.log(`[STRICT_REDIS_RUNNER] ${message}`);
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const docker = (args) => spawnSync("docker", args, { stdio: "pipe", encoding: "utf8", timeout: 120_000 });
const output = (result) => [result?.stderr, result?.stdout, result?.error?.message, result?.signal].filter(Boolean).join("\n");

function stopContainer(runDocker, name) {
  try { runDocker(["stop", name]); } catch {}
}

async function waitForRedis(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let client;
    try {
      client = new Redis(url, {
        lazyConnect: true,
        connectTimeout: 1000,
        commandTimeout: 1000,
        maxRetriesPerRequest: 0,
        retryStrategy: () => null,
      });
      client.on("error", () => {});
      await client.connect();
      if (await client.ping() === "PONG") return true;
    } catch {
      // A healthy instance must answer the real Redis protocol, not merely
      // open the bound TCP port.
    } finally {
      client?.disconnect();
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

/** Provision only the disposable test container. Registry retries happen before
 * the container or any integration tests start, and never replay a test run. */
export async function startRedisWithPortRetry({
  runDocker = docker,
  wait = waitForRedis,
  allocatePort = findAvailableLoopbackPort,
  sleep = pause,
  report = log,
  requestedPort = process.env.KT_STRICT_REDIS_PORT,
  maxAttempts = 3,
} = {}) {
  const fixedPort = requestedPort ? Number(requestedPort) : null;
  if (fixedPort !== null && (!Number.isInteger(fixedPort) || fixedPort < 1 || fixedPort > 65535)) {
    throw new Error("KT_STRICT_REDIS_PORT must be a valid TCP port.");
  }

  // Reuse the repository's allowlisted official-image acquisition policy:
  // local cache, public ECR, official GCR cache and exact Docker Hub upstream
  // on transient failures, bounded retries. `docker run --pull=never` cannot perform an unprotected second pull.
  const acquired = acquireDisposableOfficialImage(REDIS_IMAGE, runDocker, sleep,
    (attempt) => report(`Transient Redis image acquisition failure on attempt ${attempt}/3; retrying provisioning only.`));
  if (acquired.status !== 0) throw new Error(`Unable to acquire disposable Redis image: ${output(acquired)}`);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const port = fixedPort ?? await allocatePort();
    const containerName = `kt-redis-strict-acceptance-${Date.now()}-${process.pid}-${attempt}`;
    const redisUrl = `redis://127.0.0.1:${port}`;
    report(`Starting disposable Redis container '${containerName}' on port ${port}...`);
    const launch = runDocker(["run", "--pull=never", "--rm", "-d", "--name", containerName, "-p", `127.0.0.1:${port}:6379`, REDIS_IMAGE]);
    if (launch.status === 0) {
      try {
        if (await wait(redisUrl, 20000)) return { port, containerName, redisUrl };
      } catch (error) {
        stopContainer(runDocker, containerName);
        throw error;
      }
      stopContainer(runDocker, containerName);
      throw new Error("Redis container did not respond to PONG within timeout.");
    }
    const detail = output(launch);
    stopContainer(runDocker, containerName);
    if (isHostPortBindingConflict(detail) && fixedPort === null && attempt < maxAttempts) {
      report(`Port ${port} collision on attempt ${attempt}/${maxAttempts}. Retrying with fresh loopback port...`);
      continue;
    }
    throw new Error(`Failed to start Docker Redis container on attempt ${attempt}: ${detail}`);
  }
  throw new Error(`Failed to start Redis after ${maxAttempts} attempts.`);
}

async function main() {
  const { redisUrl, containerName } = await startRedisWithPortRetry();
  log(`Disposable Redis is healthy at ${redisUrl}. Running strict test suite...`);
  try {
    const testResult = spawnSync(process.execPath,
      ["node_modules/vitest/vitest.mjs", "run", "--config", "vitest.redis-integration.config.ts"], {
        env: { ...process.env, REDIS_URL: redisUrl, STRICT_REDIS_INTEGRATION: "1", KT_ALLOW_REDIS_INTEGRATION_TESTS: "1" },
        stdio: "inherit", encoding: "utf8",
      });
    if (testResult.status !== 0) {
      console.error("[STRICT_REDIS_RUNNER] Strict Redis integration test suite failed.");
      process.exitCode = testResult.status ?? 1;
      return;
    }
    log("Strict Redis rate limiting proof suite PASSED.");
  } finally {
    stopContainer(docker, containerName);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error("[STRICT_REDIS_RUNNER] Unhandled error:", error);
    process.exitCode = 1;
  });
}
