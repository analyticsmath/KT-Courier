import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import yaml from "js-yaml";
import {
  dispositionForScope,
  scanCurrentDeferralInventory,
  validatePostgresCommandReceipt,
  validateVitestExecutionProfile,
  validateVitestFileResult,
  verifyCriticalSkipCrosswalk,
} from "./verify-critical-skip-closure.mjs";
import {
  CERTIFICATION_WORKFLOW_CONTRACT,
  CI_WORKFLOW_CONTRACT,
  fetchPaginatedWorkflowList,
  getGitHubWorkflowEvidence,
  validateGitHubWorkflowEvidence,
} from "./github-actions-evidence.mjs";

const manifest = JSON.parse(readFileSync(new URL("../docs/production-closure/critical-skip-crosswalk.json", import.meta.url), "utf8"));
const keyboardFile = "tests/e2e/keyboard-navigation.spec.ts";

test("release-critical crosswalk covers the current source marker inventory exactly", () => {
  const rows = scanCurrentDeferralInventory();
  // Compare exact paths first, so an unexpected change names the affected file.
  assert.doesNotThrow(() => verifyCriticalSkipCrosswalk(rows));
  const removed = manifest.releaseCriticalTests.filter((row) => row.sourceDeferralRemoved);
  const expectedCriticalMarkers = manifest.releaseCriticalTests.length + manifest.supportingHelpers.length - removed.length;
  const expectedScopeMarkers = manifest.scopeRules.reduce((count, rule) => count + rule.files.length, 0);
  assert.equal(rows.length, expectedCriticalMarkers + expectedScopeMarkers);
  assert.equal(rows.some((row) => row.file === "tests/e2e/payfast-checkout.spec.ts"), false);
  assert.equal(rows.filter((row) => row.classification === "RELEASE_CRITICAL").length, expectedCriticalMarkers);
  assert.deepEqual(removed.map((row) => row.file), [keyboardFile]);
  assert.equal(manifest.releaseCriticalTests.length, 23);
  assert.equal(manifest.supportingHelpers.length, 1);
  assert.equal(rows.some((row) => row.file === keyboardFile), false);
  assert.ok(rows.some((row) => row.file === "tests/integration/reviewed-client-initialization.integration.test.ts" && row.classification === "RELEASE_CRITICAL"));

  const missingCritical = rows.filter((row) => row.file !== "tests/integration/reviewed-client-initialization.integration.test.ts");
  assert.throws(() => verifyCriticalSkipCrosswalk(missingCritical), /cover the current release-critical marker inventory exactly/);

  // Removing a deferral is not permission to drop the test from the required
  // execution manifest, nor to reintroduce its skip on a later release.
  const withoutKeyboard = structuredClone(manifest);
  withoutKeyboard.releaseCriticalTests = withoutKeyboard.releaseCriticalTests.filter((row) => row.file !== keyboardFile);
  assert.throws(() => verifyCriticalSkipCrosswalk(rows, withoutKeyboard), /reviewed critical test\/helper inventory changed/);

  const reintroduced = [...rows, { file: keyboardFile, classification: "RELEASE_CRITICAL" }];
  assert.throws(() => verifyCriticalSkipCrosswalk(reintroduced), /resolved release-critical marker has reappeared/);

  const wrongTitle = structuredClone(manifest);
  wrongTitle.releaseCriticalTests.find((row) => row.file === keyboardFile).expectedTitles = ["unreviewed replacement"];
  assert.throws(() => verifyCriticalSkipCrosswalk(rows, wrongTitle), /browser test baseline differs/);

  const undeclaredRemoval = structuredClone(manifest);
  delete undeclaredRemoval.releaseCriticalTests.find((row) => row.file === keyboardFile).sourceDeferralRemoved;
  assert.throws(() => verifyCriticalSkipCrosswalk(rows, undeclaredRemoval), /cover the current release-critical marker inventory exactly/);

  const unexpected = [...rows, { file: "tests/e2e/unreviewed-skip.spec.ts", classification: "RELEASE_CRITICAL" }];
  assert.throws(() => verifyCriticalSkipCrosswalk(unexpected), /unexpected: tests\/e2e\/unreviewed-skip.spec.ts/);
});

test("scope decisions remain explicit exclusions, never test passes", () => {
  assert.equal(dispositionForScope({ file: "tests/e2e/admin-promoters.spec.ts", classification: "DEFERRED_OPTIONAL_INACTIVE" }).disposition, "NOT_APPLICABLE_APPROVED_SCOPE");
  assert.equal(dispositionForScope({ file: "tests/e2e/store-subscription.spec.ts", classification: "DEFERRED_OPTIONAL_INACTIVE" }).disposition, "NOT_APPLICABLE_APPROVED_SCOPE");
  assert.equal(dispositionForScope({ file: "tests/e2e/payfast-checkout.spec.ts", classification: "LEGACY_COMPATIBILITY" }).disposition, "BLOCKED_EXTERNAL_AUTHORIZATION");
  assert.equal(dispositionForScope({ file: "tests/phase26/e2e/careers-browse.e2e.spec.ts", classification: "DEFERRED_OPTIONAL_INACTIVE" }).disposition, "NOT_APPLICABLE_APPROVED_SCOPE");
  assert.equal(dispositionForScope({ file: "tests/e2e/home-cinematic-regression.spec.ts", classification: "DEFERRED_OPTIONAL_INACTIVE" }).disposition, "NOT_APPLICABLE_APPROVED_SCOPE");
  assert.equal(dispositionForScope({ file: "tests/e2e/admin-promoters-experimental.spec.ts", classification: "DEFERRED_OPTIONAL_INACTIVE" }).disposition, "BLOCKED_EXTERNAL_AUTHORIZATION");
});

test("per-file Vitest evidence requires execution and passed assertions", () => {
  const valid = {
    numTotalTests: 2,
    numPassedTests: 2,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: [{
      name: "D:/runner/KT-Courier/tests/integration/reviewed-client-initialization.integration.test.ts",
      status: "passed",
      assertionResults: [
        { fullName: "initializes approved policy once", status: "passed" },
        { fullName: "replay does not create duplicate state", status: "passed" },
      ],
    }],
  };
  assert.deepEqual(validateVitestFileResult(valid, "tests/integration/reviewed-client-initialization.integration.test.ts"), {
    file: "tests/integration/reviewed-client-initialization.integration.test.ts",
    testsExpected: 2,
    testsPassed: 2,
    testsFailed: 0,
    testsSkipped: 0,
    titles: ["initializes approved policy once", "replay does not create duplicate state"],
    status: "FIXED_AND_VERIFIED",
  });
  assert.doesNotThrow(() => validateVitestFileResult(valid, "tests/integration/reviewed-client-initialization.integration.test.ts", {
    expectedTests: 2,
    expectedTitles: ["initializes approved policy once", "replay does not create duplicate state"],
  }));
  assert.throws(() => validateVitestFileResult(valid, "tests/integration/reviewed-client-initialization.integration.test.ts", {
    expectedTests: 2,
    expectedTitles: ["initializes approved policy once", "unreviewed baseline"],
  }), /title inventory differs from reviewed baseline/);
  const skipped = structuredClone(valid);
  skipped.testResults[0].assertionResults[1].status = "skipped";
  skipped.numPassedTests = 1;
  skipped.numPendingTests = 1;
  assert.throws(() => validateVitestFileResult(skipped, "tests/integration/reviewed-client-initialization.integration.test.ts"), /skipped, pending, or todo/);
  assert.throws(() => validateVitestFileResult(valid, "tests/integration/not-selected.integration.test.ts"), /did not execute exactly one result file/);
});

test("reviewed client initialization evidence binds its dedicated migrated loopback database", () => {
  const target = "tests/integration/reviewed-client-initialization.integration.test.ts";
  const profile = {
    databaseName: "kt_launch_client_initialization_test",
    databaseHostClass: "loopback",
    runtimeEnvironment: "e2e",
    networkDisabled: true,
    isolatedPostgresTestsAllowed: true,
    migrationsDeployed: true,
  };
  const report = { evidenceProfiles: { [target]: structuredClone(profile) } };
  assert.deepEqual(validateVitestExecutionProfile(report, target, profile), profile);
  const wrongDatabase = structuredClone(report);
  wrongDatabase.evidenceProfiles[target].databaseName = "kt_launch_test";
  assert.throws(() => validateVitestExecutionProfile(wrongDatabase, target, profile), /databaseName differs/);
  const missingProfile = structuredClone(report);
  delete missingProfile.evidenceProfiles[target];
  assert.throws(() => validateVitestExecutionProfile(missingProfile, target, profile), /lacks an execution profile/);
});

test("PostgreSQL run receipts reject stale source, dirty checkout and skipped inventory", () => {
  const expectedSha = "a".repeat(40);
  const expectedTree = "b".repeat(40);
  const expected = { command: "test:integration:closure", expectedSha, expectedTree, runId: 123, runAttempt: 2 };
  const receipt = {
    command: expected.command,
    arguments: [],
    commitSha: expectedSha,
    sourceTreeSha: expectedTree,
    sourceBinding: "EXACT_COMMIT",
    initialWorkingTreeClean: true,
    endingWorkingTreeClean: true,
    workflowRunId: 123,
    workflowRunAttempt: 2,
    process: { exitCode: 0 },
    environment: { runtimeEnvironment: "e2e", networkDisabled: true, databaseHostClass: "loopback", isolatedPostgresTestsAllowed: true },
    testsExpected: 5,
    testsExecuted: 5,
    testsPassed: 5,
    testsFailed: 0,
    testsSkipped: 0,
    testsFlaky: 0,
    vitestJsonReportPath: "output/production-closure/critical-postgres-18.json",
    vitestJsonReportSha256: "c".repeat(64),
    status: "PASS",
  };
  assert.equal(validatePostgresCommandReceipt(receipt, expected), true);
  for (const change of [
    (candidate) => { candidate.commitSha = "d".repeat(40); },
    (candidate) => { candidate.endingWorkingTreeClean = false; },
    (candidate) => { candidate.testsSkipped = 1; },
    (candidate) => { candidate.workflowRunAttempt = 1; },
  ]) {
    const candidate = structuredClone(receipt);
    change(candidate);
    assert.throws(() => validatePostgresCommandReceipt(candidate, expected));
  }
});

test("authenticated GitHub evidence binds exact workflow, job, attempt and artifact inventories", () => {
  for (const contract of [CI_WORKFLOW_CONTRACT, CERTIFICATION_WORKFLOW_CONTRACT]) {
    const runId = contract === CI_WORKFLOW_CONTRACT ? 123 : 456;
    const expectedSha = "a".repeat(40);
    const artifacts = contract.artifacts.map((name, index) => ({
      id: index + 1,
      name: name.replace("{runId}", String(runId)),
      digest: "sha256:" + String(index + 1).padStart(64, "0"),
      size_in_bytes: 512 + index,
      expired: false,
    }));
    const evidence = {
      run: {
        id: runId,
        run_attempt: 2,
        name: contract.name,
        path: contract.path,
        event: "push",
        head_branch: "main",
        head_sha: expectedSha,
        status: "completed",
        conclusion: "success",
        html_url: `https://github.com/analyticsmath/KT-Courier/actions/runs/${runId}`,
      },
      jobs: contract.jobs.map((name) => ({ name, status: "completed", conclusion: "success" })),
      artifacts: { total_count: artifacts.length, artifacts },
    };
    const result = validateGitHubWorkflowEvidence(evidence, { runId, runAttempt: 2, expectedSha, contract });
    assert.equal(result.jobCount, contract.jobs.length);
    assert.equal(result.artifacts.length, contract.artifacts.length);
    assert.ok(result.artifacts.every((artifact) => /^sha256:[a-f0-9]{64}$/.test(artifact.digest)));

    const wrongSource = structuredClone(evidence);
    wrongSource.run.head_sha = "b".repeat(40);
    assert.throws(() => validateGitHubWorkflowEvidence(wrongSource, { runId, runAttempt: 2, expectedSha, contract }), /another source SHA/i);
    const skippedJob = structuredClone(evidence);
    skippedJob.jobs[0].conclusion = "skipped";
    assert.throws(() => validateGitHubWorkflowEvidence(skippedJob, { runId, runAttempt: 2, expectedSha, contract }), /failed, skipped/i);
    const missingJob = structuredClone(evidence);
    missingJob.jobs.pop();
    assert.throws(() => validateGitHubWorkflowEvidence(missingJob, { runId, runAttempt: 2, expectedSha, contract }), /job inventory count/i);
    const wrongAttempt = structuredClone(evidence);
    wrongAttempt.run.run_attempt = 1;
    assert.throws(() => validateGitHubWorkflowEvidence(wrongAttempt, { runId, runAttempt: 2, expectedSha, contract }), /attempt/i);
    const staleArtifact = structuredClone(evidence);
    staleArtifact.artifacts.artifacts[0].expired = true;
    assert.throws(() => validateGitHubWorkflowEvidence(staleArtifact, { runId, runAttempt: 2, expectedSha, contract }), /expired/i);
    const missingDigest = structuredClone(evidence);
    missingDigest.artifacts.artifacts[0].digest = null;
    assert.throws(() => validateGitHubWorkflowEvidence(missingDigest, { runId, runAttempt: 2, expectedSha, contract }), /digest/i);
    const wrongPath = structuredClone(evidence);
    wrongPath.run.path = ".github/workflows/unreviewed.yml";
    assert.throws(() => validateGitHubWorkflowEvidence(wrongPath, { runId, runAttempt: 2, expectedSha, contract }), /workflow path/i);
  }
});

test("GitHub Actions evidence paginates >100 jobs and >100 artifacts without silent truncation", () => {
  const expectedSha = "c".repeat(40);
  const runId = 999888;
  const paddedArtifacts = [
    ...CI_WORKFLOW_CONTRACT.artifacts.map((name, index) => ({
      id: index + 1,
      name,
      digest: "sha256:" + String(index + 1).padStart(64, "0"),
      size_in_bytes: 1024 + index,
      expired: false,
    })),
    ...Array.from({ length: 120 }, (_, i) => ({
      id: 1000 + i,
      name: `extra-diagnostic-${i}`,
      digest: "sha256:" + String(1000 + i).padStart(64, "0"),
      size_in_bytes: 512,
      expired: false,
    })),
  ];

  const api = (endpoint) => {
    if (endpoint === `repos/analyticsmath/KT-Courier/actions/runs/${runId}`) {
      return {
        id: runId,
        run_attempt: 1,
        name: CI_WORKFLOW_CONTRACT.name,
        path: CI_WORKFLOW_CONTRACT.path,
        event: "push",
        head_branch: "main",
        head_sha: expectedSha,
        status: "completed",
        conclusion: "success",
        html_url: `https://github.com/analyticsmath/KT-Courier/actions/runs/${runId}`,
      };
    }
    if (endpoint.includes("/jobs?per_page=100&page=1")) {
      return {
        total_count: CI_WORKFLOW_CONTRACT.jobs.length,
        jobs: CI_WORKFLOW_CONTRACT.jobs.map((name) => ({ name, status: "completed", conclusion: "success" })),
      };
    }
    if (endpoint.includes("/artifacts?per_page=100&page=1")) {
      return { total_count: paddedArtifacts.length, artifacts: paddedArtifacts.slice(0, 100) };
    }
    if (endpoint.includes("/artifacts?per_page=100&page=2")) {
      return { total_count: paddedArtifacts.length, artifacts: paddedArtifacts.slice(100) };
    }
    throw new Error(`Unexpected endpoint: ${endpoint}`);
  };

  const evidence = getGitHubWorkflowEvidence({ runId, runAttempt: 1, expectedSha, contract: CI_WORKFLOW_CONTRACT, api });
  assert.equal(evidence.jobCount, CI_WORKFLOW_CONTRACT.jobs.length);
  assert.equal(evidence.artifactCount, paddedArtifacts.length);

  assert.throws(
    () =>
      fetchPaginatedWorkflowList("repos/analyticsmath/KT-Courier/actions/runs/1/artifacts", "artifacts", (ep) =>
        ep.includes("page=1")
          ? { total_count: 105, artifacts: paddedArtifacts.slice(0, 100) }
          : { total_count: 105, artifacts: [] },
      ),
    /incomplete or truncated/i,
  );
});

test("phase2-required-checks.json stays synchronized with workflow YAML definitions and runtime pins", () => {
  const manifest = JSON.parse(readFileSync(new URL("../docs/production-closure/phase2-required-checks.json", import.meta.url), "utf8"));
  const ci = yaml.load(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
  const cert = yaml.load(readFileSync(new URL("../.github/workflows/production-certification.yml", import.meta.url), "utf8"));
  const releaseAuth = yaml.load(readFileSync(new URL("../.github/workflows/production-release-authorization.yml", import.meta.url), "utf8"));
  const emailWorkflow = yaml.load(readFileSync(new URL("../.github/workflows/email-focused-verification.yml", import.meta.url), "utf8"));

  const actualCiJobs = Object.entries(ci.jobs).map(([id, job]) => job.name ?? id).sort();
  assert.deepEqual(actualCiJobs, [...manifest.workflows.ci.requiredJobs].sort());
  const actualCertJobs = [
    ...cert.jobs.postgres.strategy.matrix.command.map((cmd) => `postgres (${cmd})`),
    ...Object.entries(cert.jobs).filter(([id]) => id !== "postgres").map(([id, job]) => job.name ?? id),
  ].sort();
  assert.deepEqual(actualCertJobs, [...manifest.workflows.certification.requiredJobs].sort());

  const allowedPins = new Set(Object.values(manifest.actions).map((entry) => entry.uses));
  for (const wf of [ci, cert, releaseAuth, emailWorkflow]) {
    for (const [jobName, job] of Object.entries(wf.jobs)) {
      assert.equal(job["runs-on"], manifest.runtime.runnerImage, `${wf.name}.${jobName} runnerImage`);
      for (const step of job.steps ?? []) {
        if (step.uses) {
          assert.ok(allowedPins.has(step.uses), `Unpinned or mismatched action in ${wf.name}.${jobName}: ${step.uses}`);
          if (step.uses === manifest.actions.checkout.uses) {
            assert.equal(step.with?.["persist-credentials"], false, `${wf.name}.${jobName} checkout must disable persist-credentials`);
          }
          if (step.uses === manifest.actions.setupNode.uses) {
            assert.equal(step.with?.["node-version"], manifest.runtime.nodeVersion, `${wf.name}.${jobName} setup-node version`);
          }
        }
      }
    }
  }
});
