import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import yaml from "js-yaml";
import { cleanupSupersededMain } from "./cleanup-superseded-main.mjs";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const UNRELATED = "c".repeat(40);
const env = { GITHUB_REPOSITORY: "analyticsmath/KT-Courier", GITHUB_REF: "refs/heads/main", GITHUB_SHA: HEAD, GITHUB_EVENT_NAME: "push", KT_ACTIONS_CLEANUP_TOKEN: "disposable-test-only" };
const run = (id, fields = {}) => ({ id, event: "push", head_branch: "main", head_sha: OLD, status: "queued", run_attempt: 1, path: ".github/workflows/ci.yml", ...fields });

function fakeGithub({ records = [], heads = [HEAD], conflict = false } = {}) {
  const calls = [];
  let refReads = 0;
  const fetchImpl = async (url, opts) => {
    const u = new URL(url);
    assert.equal(u.origin, "https://api.github.com");
    assert.equal(opts.redirect, "error");
    calls.push({ path: u.pathname, method: opts.method, page: u.searchParams.get("page") });
    const json = data => new Response(JSON.stringify(data), { status: 200 });
    if (u.pathname.endsWith("/git/ref/heads/main")) return json({ object: { sha: heads[Math.min(refReads++, heads.length - 1)] } });
    if (u.pathname.includes("/actions/workflows/")) {
      const workflow = u.pathname.split("/").at(-2);
      const selected = records.filter(item => item.status === u.searchParams.get("status") && item.path === `.github/workflows/${workflow}`);
      const offset = (Number(u.searchParams.get("page")) - 1) * 100;
      return json({ workflow_runs: selected.slice(offset, offset + 100) });
    }
    if (u.pathname.includes("/compare/")) {
      return json(u.pathname.includes(OLD) ? { status: "ahead", merge_base_commit: { sha: OLD } } : { status: "diverged", merge_base_commit: { sha: UNRELATED } });
    }
    if (u.pathname.endsWith("/cancel")) return new Response(null, { status: conflict ? 409 : 202 });
    throw new Error("Unexpected call");
  };
  return { calls, fetchImpl };
}
test("only ancestor automatic runs can be cancelled; exact head and explicit work remain untouched", async () => {
  const { calls, fetchImpl } = fakeGithub({ records: [
    run(1), run(2, { path: ".github/workflows/production-certification.yml", status: "in_progress" }),
    run(3, { head_sha: HEAD }), run(4, { event: "workflow_dispatch" }), run(5, { event: "pull_request" }),
    run(6, { head_branch: "release-v1" }), run(7, { run_attempt: 2 }), run(8, { head_sha: UNRELATED }),
    run(9, { status: "completed" }), run(10, { path: ".github/workflows/production-release-authorization.yml" }),
  ] });
  const result = await cleanupSupersededMain({ env, fetchImpl, log() {} });
  assert.deepEqual(result, { cancelled: 2, superseded: false });
  assert.deepEqual(calls.filter(x => x.method === "POST").map(x => x.path.split("/").at(-2)).sort(), ["1", "2"]);
});
test("a newer main push prevents stale cleanup from touching any runs", async () => {
  const { calls, fetchImpl } = fakeGithub({ records: [run(1)], heads: [HEAD, UNRELATED] });
  assert.deepEqual(await cleanupSupersededMain({ env, fetchImpl, log() {} }), { cancelled: 0, superseded: true });
  assert.equal(calls.some(x => x.method === "POST"), false);
});
test("ref already superseded is a no-op, and unauthorized inputs are rejected before any request", async () => {
  const { calls, fetchImpl } = fakeGithub({ heads: [UNRELATED] });
  assert.deepEqual(await cleanupSupersededMain({ env, fetchImpl, log() {} }), { cancelled: 0, superseded: true });
  assert.equal(calls.length, 1);
  for (const patch of [{ GITHUB_REF: "refs/heads/other" }, { GITHUB_REPOSITORY: "other/repo" }, { GITHUB_EVENT_NAME: "pull_request" }, { KT_ACTIONS_CLEANUP_TOKEN: "" }]) {
    await assert.rejects(cleanupSupersededMain({ env: { ...env, ...patch }, fetchImpl }), /authorized main workflow identity/);
  }
  assert.equal(calls.length, 1);
});
test("cancellation completion race does not report a false cancellation", async () => {
  const { fetchImpl } = fakeGithub({ records: [run(1)], conflict: true });
  assert.deepEqual(await cleanupSupersededMain({ env, fetchImpl, log() {} }), { cancelled: 0, superseded: false });
});
test("inventories all pages before altering a queue", async () => {
  const records = Array.from({ length: 101 }, (_, index) => run(index + 1));
  const { calls, fetchImpl } = fakeGithub({ records });
  const result = await cleanupSupersededMain({ env, fetchImpl, log() {} });
  assert.equal(result.cancelled, 101);
  assert.ok(calls.findIndex(x => x.page === "2") < calls.findIndex(x => x.method === "POST"));
  assert.equal(calls.filter(x => x.path.includes("/compare/")).length, 1);
});
test("cleanup workflow has isolated, main-only authority without changing either certification gate", () => {
  const w = yaml.load(readFileSync(new URL("../.github/workflows/superseded-main-cleanup.yml", import.meta.url), "utf8"));
  assert.deepEqual(w.on.push.branches, ["main"]);
  assert.equal("pull_request" in w.on, false);
  assert.deepEqual(w.permissions, { contents: "read", actions: "write" });
  assert.equal(w.jobs.cleanup.if, "github.ref == 'refs/heads/main'");
  assert.equal(w.jobs.cleanup.steps[0].with["persist-credentials"], false);
  assert.equal(w.jobs.cleanup.steps[1].run, "node scripts/cleanup-superseded-main.mjs");
  assert.equal(w.concurrency["cancel-in-progress"], true);
});
