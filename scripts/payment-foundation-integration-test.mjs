import { spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { normalComposeProject, runCompose, runDocker, safeError, safeLog, startDisposableComposeWithPortRetry, waitForServiceHealth } from "./docker-common.mjs";
import { vitestJsonReporterArgs } from "./safe-postgres-runner.mjs";

const nonce = `${Date.now()}-${process.pid}`;
const projectName = `kt-couriers-phase10-payment-disposable-${nonce}`;
const database = `kt_phase10_payment_${process.pid}`;
const password = "phase10_payment_disposable_only";

function buildEnv(port) {
  return {
    ...process.env,
    KT_SMOKE_PROJECT_NAME: projectName,
    POSTGRES_DB: database,
    POSTGRES_USER: database,
    POSTGRES_PASSWORD: password,
    POSTGRES_PORT: String(port),
    DATABASE_URL: `postgresql://${database}:${password}@localhost:${port}/${database}?schema=public`,
    SHADOW_DATABASE_URL: `postgresql://${database}:${password}@localhost:${port}/${database}_shadow?schema=public`,
    KT_ALLOW_ISOLATED_POSTGRES_TESTS: "1",
    EMAIL_PROVIDER: "console",
    KT_ALLOW_DEMO_SEED: "true",
  };
}

let env = buildEnv(5432);

function assertDisposable() { if (projectName === normalComposeProject || !/^kt-couriers-phase10-payment-disposable-/.test(projectName)) throw new Error("Refusing to operate a non-disposable Compose project."); }
const compose = (args) => runCompose(args, { projectName, env });
const localNode = (args) => spawnSync(process.execPath, args, { cwd: process.cwd(), env, stdio: "inherit", shell: false });
let failed = false;
try {
  assertDisposable();
  if (runDocker(["info"]).status !== 0) throw new Error("Docker is unavailable.");
  const started = await startDisposableComposeWithPortRetry({ projectName, buildEnv });
  env = started.env;
  const databaseHealth = await waitForServiceHealth("db", { projectName, env, timeoutMs: 150_000 });
  if (databaseHealth !== "healthy") {
    const serviceStatus = compose(["ps", "--all"]);
    const databaseLogs = compose(["logs", "--no-color", "--tail=80", "db"]);
    safeError(`Disposable payment database health status: ${databaseHealth}`);
    if (serviceStatus.stdout || serviceStatus.stderr) safeError(serviceStatus.stdout + serviceStatus.stderr);
    if (databaseLogs.stdout || databaseLogs.stderr) safeError(databaseLogs.stdout + databaseLogs.stderr);
    throw new Error("Disposable database did not become healthy.");
  }
  const versionResult = compose(["exec", "-T", "db", "psql", "-U", env.POSTGRES_USER, "-d", env.POSTGRES_DB, "-Atc", "SELECT current_setting('server_version_num')"]);
  if (versionResult.status !== 0) throw new Error("Disposable payment foundation PostgreSQL version could not be verified.");
  const serverVersionNum = Number(versionResult.stdout.trim());
  if (!Number.isInteger(serverVersionNum)) throw new Error("Disposable payment foundation PostgreSQL returned an invalid version.");
  const expectedPostgresMajor = Number(env.KT_EXPECTED_POSTGRES_MAJOR ?? 0);
  if (expectedPostgresMajor && Math.floor(serverVersionNum / 10_000) !== expectedPostgresMajor) {
    throw new Error(`Disposable payment foundation database must be PostgreSQL ${expectedPostgresMajor}.`);
  }
  safeLog(`POSTGRES_SERVER_VERSION_NUM=${serverVersionNum}`);
  if (compose(["run", "--build", "--rm", "migrate"]).status !== 0) throw new Error("Migration deployment failed.");
  if (compose(["run", "--build", "--rm", "seed"]).status !== 0) throw new Error("First seed run failed.");
  if (compose(["run", "--build", "--rm", "seed"]).status !== 0) throw new Error("Second seed run failed.");
  if (localNode([path.join("scripts", "phase10-payment-preflight.mjs")]).status !== 0) throw new Error("Payment preflight failed.");
  const paymentTests = localNode([path.join("node_modules", "vitest", "vitest.mjs"), "run", "--config", "vitest.payment-foundation-integration.config.ts", ...vitestJsonReporterArgs(env)]);
  if (paymentTests.status !== 0) throw new Error("Payment integration tests failed.");
  if (localNode([path.join("scripts", "verify-payment-invariants.mjs")]).status !== 0) throw new Error("Payment invariant verification failed.");
  if (env.KT_PG18_COMPATIBILITY_APPROVED === "true") {
    const compatibility = localNode([path.join("scripts", "verify-postgres18-compatibility.mjs"), "payment-foundation"]);
    if (compatibility.status !== 0) throw new Error("PostgreSQL 18 payment compatibility verification failed.");
  }
} catch (error) { failed = true; safeError(error instanceof Error ? error.message : String(error)); }
finally { assertDisposable(); if (compose(["down", "-v", "--remove-orphans"]).status !== 0) safeError("Disposable Phase 10 cleanup failed."); }
safeLog(failed ? "Phase 10 payment integration suite failed." : "Phase 10 payment integration suite passed.");
process.exit(failed ? 1 : 0);

