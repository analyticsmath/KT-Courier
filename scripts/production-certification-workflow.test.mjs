import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import yaml from "js-yaml";

const source = readFileSync(new URL("../.github/workflows/production-certification.yml", import.meta.url), "utf8");
const workflow = yaml.load(source);
const ciSource = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const ciWorkflow = yaml.load(ciSource);
const vercelConfig = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));

test("every main update and PR is eligible, with dispatch and release tags preserved", () => {
  assert.deepEqual(workflow.on.pull_request.branches, ["main"]);
  for (const filter of ["paths", "paths-ignore", "branches-ignore", "types"]) assert.equal(filter in workflow.on.pull_request, false);
  assert.equal("workflow_dispatch" in workflow.on, true);
  assert.deepEqual(workflow.on.push.branches, ["main"]);
  assert.deepEqual(workflow.on.push.tags, ["release-*"]);
});

test("all certification jobs check out the same exact PR head or dispatch/tag SHA", () => {
  assert.equal(workflow.jobs.quality.steps.find(step => step.uses === "actions/checkout@v4").with["fetch-depth"], 0);
  assert.equal(ciWorkflow.jobs.quality.steps.find(step => step.uses === "actions/checkout@v4").with["fetch-depth"], 0);
  assert.equal(workflow.env.KT_CERTIFICATION_HEAD_SHA, "${{ github.event.pull_request.head.sha || github.sha }}");
  for (const [name, job] of Object.entries(workflow.jobs)) {
    const checkout = job.steps.find(step => step.uses === "actions/checkout@v4");
    assert.equal(checkout?.with?.ref, "${{ env.KT_CERTIFICATION_HEAD_SHA }}", name);
  }
});

test("separate observable disposable jobs, strict browser plan and final manifest gates remain", () => {
  assert.equal(workflow.jobs.certified, undefined, "automatic engineering must not run the live launch veto");
  assert.deepEqual(workflow.jobs["release-status"].needs, ["phase2-automated"]);
  assert.deepEqual(workflow.jobs["phase2-automated"].needs, ["quality", "postgres", "redis-and-recovery", "recovery", "browser"]);
  assert.equal(workflow.jobs.postgres.services.postgres.env.POSTGRES_DB, "kt_launch_test");
  assert.equal(workflow.env.KT_NETWORK_DISABLED, "true");
  assert.equal(workflow.env.PAYSTACK_ACTIVE, "false");
  assert.match(source, /certification-command\.mjs test:e2e -- --project=chromium --phase1-catalog/);
  assert.doesNotMatch(source, /run: node scripts\/check-closure-engineering-gates\.mjs/);
  assert.doesNotMatch(source, /secrets\.|continue-on-error/);
  assert.equal(workflow.jobs.postgres.strategy["fail-fast"], false);
  assert.equal(workflow.jobs.postgres.strategy.matrix.command.length, 20);
});

test("finance targets use a separate disposable invocation before the unchanged full browser plan", () => {
  const steps = workflow.jobs.browser.steps;
  const focused = steps.findIndex(step => step.name?.startsWith("Isolated withdrawal finance acceptance"));
  const full = steps.findIndex(step => step.run?.includes("test:e2e -- --project=chromium --phase1-catalog"));
  assert.ok(focused >= 0 && full > focused);
  assert.match(steps[focused].run, /certification-command\.mjs test:e2e -- tests\/e2e\/withdrawal-finance-admin\.spec\.ts --project=chromium --retries=0 --workers=1/);
  for (const guard of ["result.commitSha!==process.env.KT_CERTIFICATION_HEAD_SHA", "result.status!=='PASS'", "result.testsPassed!==3", "result.testsFailed!==0", "result.testsSkipped!==0", "result.testsFlaky!==0"]) assert.ok(steps[focused].run.includes(guard), guard);
  assert.match(steps[focused].run, /test-e2e-finance-focused\.json/);
  const planSource = readFileSync(new URL("./phase1-browser-plan.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(planSource, /withdrawal-finance-admin\.spec\.ts/);
});

test("CI and certification cancel superseded PRs only, never main push audits", () => {
  assert.equal(ciWorkflow.concurrency.group, "kt-ci-${{ github.event.pull_request.number || github.ref }}");
  assert.equal(ciWorkflow.concurrency["cancel-in-progress"], "${{ github.event_name == 'pull_request' }}");
  assert.equal(workflow.concurrency.group, "production-certification-${{ github.ref }}");
  assert.equal(workflow.concurrency["cancel-in-progress"], "${{ github.event_name == 'pull_request' }}");
});

test("CI tests the pull request head with read-only credentials and offline providers", () => {
  assert.equal(ciWorkflow.env.KT_CERTIFICATION_HEAD_SHA, "${{ github.event.pull_request.head.sha || github.sha }}");
  assert.deepEqual(ciWorkflow.on.pull_request.branches, ["main"]);
  const checkoutSteps = Object.entries(ciWorkflow.jobs).flatMap(([jobName, job]) =>
    job.steps
      .filter(step => step.uses === "actions/checkout@v4")
      .map(step => ({ jobName, step })),
  );
  assert.equal(checkoutSteps.length, 24);
  for (const { jobName, step } of checkoutSteps) {
    assert.equal(step.with?.ref, "${{ env.KT_CERTIFICATION_HEAD_SHA }}", jobName);
  }
  assert.deepEqual(ciWorkflow.permissions, { contents: "read" });
  assert.equal(ciWorkflow.env.KT_NETWORK_DISABLED, "true");
  assert.equal(ciWorkflow.env.EMAIL_PROVIDER, "console");
  assert.equal(ciWorkflow.env.PAYSTACK_ACTIVE, "false");
  assert.doesNotMatch(ciSource, /secrets\./);
  // PayFast is a retired provider; no legacy positive-path workflow jobs or toggles may return.
  assert.doesNotMatch(ciSource, /payfast/i);
  assert.doesNotMatch(source, /payfast/i);
});

test("five-product journey has a dedicated exact-count receipt and retains full acceptance", () => {
  const steps = workflow.jobs.browser.steps;
  assert.equal(workflow.jobs.browser.env.KT_E2E_USE_HOST_STANDALONE, undefined, "Linux certification must retain Next traced module aliases from its own Docker build");
  const vendor = steps.findIndex(step => step.name?.startsWith("New vendor five-product"));
  const full = steps.findIndex(step => step.run?.includes("test:e2e -- --project=chromium --phase1-catalog"));
  assert.ok(vendor >= 0 && full > vendor);
  for (const guard of ["result.commitSha!==process.env.KT_CERTIFICATION_HEAD_SHA", "result.status!=='PASS'", "result.testsPassed!==1", "result.testsExpected!==1", "result.testsFailed!==0", "result.testsSkipped!==0", "result.testsFlaky!==0"]) assert.ok(steps[vendor].run.includes(guard), guard);
  assert.match(steps[vendor].run, /--retries=0 --workers=1/);
  assert.match(steps[vendor].run, /test-e2e-vendor-five-products\.json/);
});

test("Vercel source enables production main but quarantines the unapproved integration branch", () => {
  const branch = "integration/codex-phase1-phase2-2026-10-11";
  assert.deepEqual(vercelConfig.git?.deploymentEnabled, { [branch]: false, main: true });
  assert.equal(vercelConfig.rewrites, undefined, "static platform routes cannot inherit production");
  assert.equal(vercelConfig.alias, undefined, "staging config cannot assign customer domains");
  const nextConfig = readFileSync(new URL("../next.config.ts", import.meta.url), "utf8");
  assert.match(nextConfig, /resolveEdgeOrigin\(process\.env\)/);
  assert.match(nextConfig, /return edgeRewrites\(edgeOrigin\)/);
});
test("manual production authorization is separate, protected and cannot be inferred from engineering", () => {
  const release = yaml.load(readFileSync(".github/workflows/production-release-authorization.yml", "utf8"));
  assert.deepEqual(Object.keys(release.on), ["workflow_dispatch"]);
  assert.deepEqual(release.permissions, { contents: "read" });
  assert.equal(release.jobs.authorize.environment, "production-release");
  assert.match(release.jobs.authorize.if, /github\.ref == 'refs\/heads\/main'/);
  assert.match(JSON.stringify(release.jobs.authorize.steps), /verify-release-authorization\.mjs/);
  assert.doesNotMatch(JSON.stringify(release.jobs.authorize), /continue-on-error/);
  assert.match(JSON.stringify(workflow.jobs["release-status"]), /RELEASE_NOT_AUTHORIZED/);
  const attempt = spawnSync(process.execPath, ["scripts/verify-release-authorization.mjs"], { encoding: "utf8", env: { ...process.env, RELEASE_SHA: "a".repeat(40), EVIDENCE_REFERENCE: "fixture" } });
  assert.equal(attempt.status, 1);
  assert.match(attempt.stderr, /RELEASE_NOT_AUTHORIZED/);
});
