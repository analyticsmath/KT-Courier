// GitHub's service containers are pulled before the job can run recovery logic.
// Provision only the fixed disposable profiles here, before any migration.
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { acquireDisposableOfficialImage } from "./docker-provisioning-policy.mjs";

const profiles = Object.freeze({
  quality: [16, 5432, "kt_courier_test", "test_password", "kt_courier_test"],
  "release-critical": [16, 5432, "kt_courier_test", "test_password", "kt_launch_test"],
  storefront16: [16, 5432, "disposable", "disposable_only", "kt_launch_test"],
  storefront18: [18, 5433, "disposable", "disposable_only", "kt_launch_test_pg18"],
});

export function startCiPostgres(profile, env, docker, pause, report) {
  if (env.GITHUB_ACTIONS !== "true" || !Object.hasOwn(profiles, profile)) {
    throw new Error("PostgreSQL provisioning requires a fixed disposable GitHub Actions profile.");
  }
  const [major, port, user, password, db] = profiles[profile];
  const image = `public.ecr.aws/docker/library/postgres:${major}-alpine`;
  if (env.POSTGRES_IMAGE !== image) throw new Error("Unexpected disposable PostgreSQL image.");
  const acquired = acquireDisposableOfficialImage(image, docker, pause,
    attempt => report(`Official image temporarily unavailable; retry ${attempt}/2.`));
  if (acquired.status !== 0) throw new Error(`Failed to acquire ${image}: ${acquired.stderr || acquired.error || acquired.status}`);

  const name = `kt-ci-postgres-${major}-${port}`;
  const run = docker(["run", "--pull=never", "--rm", "-d", "--name", name,
    "-p", `127.0.0.1:${port}:5432`, "-e", `POSTGRES_USER=${user}`,
    "-e", `POSTGRES_PASSWORD=${password}`, "-e", `POSTGRES_DB=${db}`, image]);
  if (run.status !== 0) throw new Error(`Failed to start isolated PostgreSQL: ${run.stderr || run.error || run.status}`);

  try {
    for (let attempt = 0; attempt < 30; attempt++) {
      // TCP, rather than a Unix socket, excludes the temporary initdb server.
      if (docker(["exec", name, "pg_isready", "-h", "127.0.0.1", "-U", user, "-d", db]).status === 0) {
        const version = docker(["exec", "-e", `PGPASSWORD=${password}`, name, "psql",
          "-h", "127.0.0.1", "-U", user, "-d", db, "-Atc", "SHOW server_version_num"]);
        if (version.status !== 0 || !/^\d+$/.test(String(version.stdout || "").trim()) ||
          Math.floor(Number(version.stdout) / 10000) !== major) {
          throw new Error(`Could not verify required PostgreSQL ${major} database.`);
        }
        report(`Isolated PostgreSQL ${major} ready on localhost:${port}/${db}.`);
        return;
      }
      pause(2000);
    }
    throw new Error("Isolated PostgreSQL did not become ready within the startup window.");
  } catch (error) {
    docker(["rm", "-f", name]);
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    startCiPostgres(process.argv[2], process.env,
      args => spawnSync("docker", args, { encoding: "utf8", timeout: 120_000 }),
      ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
      message => console.log(message));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
