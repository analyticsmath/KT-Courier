import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import yaml from "js-yaml";
import { evaluateCiAggregate, REQUIRED_CI_UPSTREAM_JOBS } from "./ci-aggregate-gate.mjs";

const sha = "a".repeat(40);
const passingUpstream = Object.fromEntries(
  REQUIRED_CI_UPSTREAM_JOBS.map((entry) => [entry.id, { result: "success" }]),
);

test("exact-SHA all-passing 26 upstream CI jobs pass the fail-closed aggregator", () => {
  const result = evaluateCiAggregate({
    expectedSha: sha,
    observedSha: sha,
    upstreamResults: passingUpstream,
  });
  assert.equal(result.status, "PASS");
  assert.equal(result.overallResult, "PASS");
  assert.equal(result.requiredJobCount, 26);
  assert.equal(result.passedJobCount, 26);
  assert.deepEqual(result.blockingJobs, []);
  assert.deepEqual(result.missingJobs, []);
  assert.deepEqual(result.unexpectedJobs, []);
});

test("fail-closed CI aggregator blocks failed, skipped, cancelled, missing, unexpected jobs, and SHA mismatches", () => {
  for (const [conclusion, expectedOverall] of [
    ["failure", "FAIL"],
    ["cancelled", "CANCELLED"],
    ["skipped", "SKIPPED"],
    ["", "NOT_RUN"],
  ]) {
    const altered = { ...passingUpstream, "qa-operational-e2e": { result: conclusion } };
    const result = evaluateCiAggregate({ expectedSha: sha, observedSha: sha, upstreamResults: altered });
    assert.equal(result.status, "FAIL");
    assert.equal(result.overallResult, expectedOverall);
    assert.equal(result.blockingJobs.length, 1);
    assert.equal(result.blockingJobs[0].id, "qa-operational-e2e");
  }

  const missingResult = { ...passingUpstream };
  delete missingResult["e2e-chromium"];
  const missingEval = evaluateCiAggregate({ expectedSha: sha, observedSha: sha, upstreamResults: missingResult });
  assert.equal(missingEval.status, "FAIL");
  assert.equal(missingEval.overallResult, "NOT_RUN");
  assert.deepEqual(missingEval.missingJobs, ["e2e-chromium"]);

  const unexpectedEval = evaluateCiAggregate({
    expectedSha: sha,
    observedSha: sha,
    upstreamResults: { ...passingUpstream, "unexpected-job": { result: "success" } },
  });
  assert.equal(unexpectedEval.status, "FAIL");
  assert.equal(unexpectedEval.overallResult, "UNEXPECTED_JOBS");
  assert.deepEqual(unexpectedEval.unexpectedJobs, ["unexpected-job"]);

  const wrongShaEval = evaluateCiAggregate({
    expectedSha: sha,
    observedSha: "b".repeat(40),
    upstreamResults: passingUpstream,
  });
  assert.equal(wrongShaEval.status, "FAIL");
  assert.equal(wrongShaEval.overallResult, "SHA_MISMATCH");
  assert.equal(wrongShaEval.shaMatch, false);
});

test("CI workflow wires fail-closed ci-gate across all 26 upstream jobs with if: always() and status upload", () => {
  const ci = yaml.load(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
  const gate = ci.jobs["ci-gate"];
  assert.ok(gate, "ci-gate job must exist");
  assert.equal(gate.if, "always()");
  assert.deepEqual(gate.needs, REQUIRED_CI_UPSTREAM_JOBS.map((entry) => entry.id));
  assert.equal(gate.env.KT_CI_NEEDS_JSON, "${{ toJSON(needs) }}");
  assert.ok(gate.steps.some((step) => String(step.run ?? "").includes("scripts/ci-aggregate-gate.mjs")));
  assert.ok(
    gate.steps.some(
      (step) =>
        step.if === "always()" &&
        String(step.with?.name ?? "") === "ci-aggregate-status" &&
        String(step.with?.path ?? "").includes("output/production-closure/ci-aggregate-status.json"),
    ),
  );
});

test("CI aggregate CLI writes ci-aggregate-status.json even when upstream jobs failed or skipped", async () => {
  const { main } = await import("./ci-aggregate-gate.mjs");
  const { execFileSync } = await import("node:child_process");
  const headSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const statusPath = path.resolve("output", "production-closure", "ci-aggregate-status.json");
  mkdirSync(path.dirname(statusPath), { recursive: true });
  rmSync(statusPath, { force: true });

  const blockedNeeds = { ...passingUpstream, "qa-operational-e2e": { result: "skipped" } };
  assert.throws(
    () =>
      main({
        KT_CERTIFICATION_HEAD_SHA: headSha,
        KT_CI_NEEDS_JSON: JSON.stringify(blockedNeeds),
      }),
    /CI_AGGREGATE_BLOCKED \(SKIPPED\)/,
  );
  assert.equal(existsSync(statusPath), true, "failure status artifact must still be written");
  const written = JSON.parse(readFileSync(statusPath, "utf8"));
  assert.equal(written.status, "FAIL");
  assert.equal(written.overallResult, "SKIPPED");
  assert.equal(written.blockingJobs[0].id, "qa-operational-e2e");
});
