import { test } from "node:test";
import assert from "node:assert/strict";
import { startCiPostgres } from "./start-ci-postgres.mjs";

const ok = { status: 0 };
const env = major => ({ GITHUB_ACTIONS: "true", POSTGRES_IMAGE: `public.ecr.aws/docker/library/postgres:${major}-alpine` });
const noop = () => {};
test("all original CI profiles start the expected official image, isolated port and database", () => {
  for (const [profile, major, port, user, password, db] of [
    ["quality", 16, 5432, "kt_courier_test", "test_password", "kt_courier_test"],
    ["release-critical", 16, 5432, "kt_courier_test", "test_password", "kt_launch_test"],
    ["storefront16", 16, 5432, "disposable", "disposable_only", "kt_launch_test"],
    ["storefront18", 18, 5433, "disposable", "disposable_only", "kt_launch_test_pg18"],
  ]) {
    const calls = [];
    startCiPostgres(profile, env(major), args => {
      calls.push(args);
      return args.includes("psql") ? { ...ok, stdout: String(major * 10000 + 1) } : ok;
    }, noop, noop);
    const name = `kt-ci-postgres-${major}-${port}`;
    assert.deepEqual(calls[1], ["run", "--pull=never", "--rm", "-d", "--name", name, "-p",
      `127.0.0.1:${port}:5432`, "-e", `POSTGRES_USER=${user}`, "-e",
      `POSTGRES_PASSWORD=${password}`, "-e", `POSTGRES_DB=${db}`, env(major).POSTGRES_IMAGE]);
    assert.deepEqual(calls[2], ["exec", name, "pg_isready", "-h", "127.0.0.1", "-U", user, "-d", db]);
  }
});

test("the observed ECR data limit failure falls back to the restricted official cache", () => {
  const calls = [];
  startCiPostgres("quality", env(16), args => {
    calls.push(args);
    if (args[0] === "image" && args[1] === "inspect") return { status: 1 };
    if (args[0] === "pull" && args[1].startsWith("public.ecr")) {
      return { status: 1, stderr: "Error response from daemon: toomanyrequests: Data limit exceeded" };
    }
    return args.includes("psql") ? { ...ok, stdout: "160011" } : ok;
  }, noop, noop);
  assert.deepEqual(calls.slice(1, 4), [
    ["pull", env(16).POSTGRES_IMAGE],
    ["pull", "mirror.gcr.io/library/postgres:16-alpine"],
    ["image", "tag", "mirror.gcr.io/library/postgres:16-alpine", env(16).POSTGRES_IMAGE],
  ]);
});

test("non-CI, arbitrary profiles, unexpected images and wrong major versions fail closed", () => {
  const never = () => assert.fail("No Docker call allowed");
  assert.throws(() => startCiPostgres("quality", {}, never, noop, noop));
  assert.throws(() => startCiPostgres("production", env(16), never, noop, noop));
  assert.throws(() => startCiPostgres("quality", env(18), never, noop, noop));
  const calls = [];
  assert.throws(() => startCiPostgres("quality", env(16), args => {
    calls.push(args);
    return args.includes("psql") ? { ...ok, stdout: "180001" } : ok;
  }, noop, noop), /required PostgreSQL/);
  assert.deepEqual(calls.at(-1), ["rm", "-f", "kt-ci-postgres-16-5432"]);
});

test("failed readiness is bounded and removes the disposable container without retrying its launch", () => {
  const calls = [];
  assert.throws(() => startCiPostgres("quality", env(16), args => {
    calls.push(args);
    return args.includes("pg_isready") ? { status: 1 } : ok;
  }, noop, noop), /startup window/);
  assert.equal(calls.filter(args => args.includes("pg_isready")).length, 30);
  assert.equal(calls.filter(args => args[0] === "run").length, 1);
  assert.deepEqual(calls.at(-1), ["rm", "-f", "kt-ci-postgres-16-5432"]);
});
