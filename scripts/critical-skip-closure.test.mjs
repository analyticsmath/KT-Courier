import { test } from "node:test";
import assert from "node:assert/strict";
import {
  dispositionForScope,
  scanCurrentDeferralInventory,
  validatePostgresCommandReceipt,
  validateVitestFileResult,
  verifyCriticalSkipCrosswalk,
} from "./verify-critical-skip-closure.mjs";

test("release-critical crosswalk covers the current source marker inventory exactly", () => {
  const rows = scanCurrentDeferralInventory();
  assert.equal(rows.length, 66);
  assert.equal(rows.filter((row) => row.classification === "RELEASE_CRITICAL").length, 24);
  assert.ok(rows.some((row) => row.file === "tests/integration/reviewed-client-initialization.integration.test.ts" && row.classification === "RELEASE_CRITICAL"));
  assert.doesNotThrow(() => verifyCriticalSkipCrosswalk(rows));

  const missingCritical = rows.filter((row) => row.file !== "tests/integration/reviewed-client-initialization.integration.test.ts");
  assert.throws(() => verifyCriticalSkipCrosswalk(missingCritical), /cover the current release-critical marker inventory exactly/);
});

test("scope decisions remain explicit exclusions, never test passes", () => {
  assert.equal(dispositionForScope({ file: "tests/e2e/admin-promoters.spec.ts", classification: "DEFERRED_OPTIONAL_INACTIVE" }).disposition, "NOT_APPLICABLE_APPROVED_SCOPE");
  assert.equal(dispositionForScope({ file: "tests/e2e/store-subscription.spec.ts", classification: "DEFERRED_OPTIONAL_INACTIVE" }).disposition, "NOT_APPLICABLE_APPROVED_SCOPE");
  assert.equal(dispositionForScope({ file: "tests/e2e/payfast-checkout.spec.ts", classification: "LEGACY_COMPATIBILITY" }).disposition, "NOT_APPLICABLE_APPROVED_SCOPE");
  assert.equal(dispositionForScope({ file: "tests/phase26/e2e/careers-browse.e2e.spec.ts", classification: "DEFERRED_OPTIONAL_INACTIVE" }).disposition, "BLOCKED_EXTERNAL_AUTHORIZATION");
  assert.equal(dispositionForScope({ file: "tests/e2e/home-cinematic-regression.spec.ts", classification: "DEFERRED_OPTIONAL_INACTIVE" }).disposition, "BLOCKED_EXTERNAL_AUTHORIZATION");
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
    status: "FIXED_AND_VERIFIED",
  });
  const skipped = structuredClone(valid);
  skipped.testResults[0].assertionResults[1].status = "skipped";
  skipped.numPassedTests = 1;
  skipped.numPendingTests = 1;
  assert.throws(() => validateVitestFileResult(skipped, "tests/integration/reviewed-client-initialization.integration.test.ts"), /skipped, pending, or todo/);
  assert.throws(() => validateVitestFileResult(valid, "tests/integration/not-selected.integration.test.ts"), /did not execute exactly one result file/);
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
