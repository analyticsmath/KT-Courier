import { spawnSync } from "node:child_process";

export const CI_WORKFLOW_CONTRACT = Object.freeze({
  name: "CI",
  jobs: Object.freeze([
    "ledger-integration",
    "dispatch-integration",
    "Phase 1 Release-Critical Verification (Paystack, Invariants, Security, Processors, Refunds)",
    "quality",
    "storefront-e2e",
    "migration-smoke",
    "container-build",
    "docker-runtime",
    "cross-module-integration",
    "Phase 1 PostgreSQL Webhook Concurrency Integration",
    "pricing-integration",
    "e2e-chromium",
    "refund-integration",
    "withdrawal-integration",
    "storefront-accessibility",
    "driver-earning-integration",
    "payment-foundation-e2e",
    "store-earning-integration",
    "store-earning-e2e",
    "payment-foundation-integration",
    "storefront-integration",
    "withdrawal-e2e",
    "refund-e2e",
    "driver-earning-e2e",
  ]),
  artifacts: Object.freeze([
    "ci-full-browser-e2e-receipt",
    "ci-payment-foundation-e2e-receipt",
    "ci-driver-earning-e2e-receipt",
    "ci-storefront-accessibility-receipts",
    "ci-storefront-integration-receipt",
    "ci-postgres16-payment-foundation-receipt",
    "ci-postgres18-payment-foundation-receipt",
    "ci-postgres18-storefront-receipt",
  ]),
});

const certificationMatrixCommands = Object.freeze([
  "docker:migration-smoke",
  "test:integration:auth",
  "test:integration:permissions",
  "test:integration:orders",
  "test:integration:pricing",
  "test:integration:dispatch",
  "test:integration:cross-module",
  "test:integration:driver-operations",
  "test:integration:ledger",
  "test:integration:payment-foundation",
  "test:integration:refunds",
  "test:integration:withdrawals",
  "test:integration:store-earnings",
  "test:integration:driver-earnings",
  "test:integration:marketplace-checkout",
  "test:integration:store-orders",
  "test:integration:storefront",
  "test:integration:catalog",
  "test:integration:closure",
  "docker:gate4",
]);

export const CERTIFICATION_WORKFLOW_CONTRACT = Object.freeze({
  name: "Engineering Certification",
  jobs: Object.freeze([
    ...certificationMatrixCommands.map((command) => `postgres (${command})`),
    "redis-and-recovery",
    "recovery",
    "browser",
    "quality",
    "Phase 2 automated engineering verification (not live launch approval)",
    "Release authorization status (informational)",
  ]),
  artifacts: Object.freeze([
    "certification-quality",
    "certification-browser-reports",
    "phase2-automated-engineering",
    "release-status-{runId}",
    "postgres-9",
    "postgres-16",
    "postgres-17",
    "postgres-18",
    "postgres-19",
  ]),
});

function requireCondition(condition, message) {
  if (!condition) throw new Error(`GITHUB_WORKFLOW_EVIDENCE_INVALID: ${message}`);
}

function sorted(values) {
  return [...values].sort((left, right) => left.localeCompare(right));
}

export function validateGitHubWorkflowEvidence({ run, jobs, artifacts }, expected) {
  requireCondition(Number.isSafeInteger(expected.runId) && expected.runId > 0, "workflow run ID is invalid");
  requireCondition(Number.isSafeInteger(expected.runAttempt) && expected.runAttempt > 0, "workflow run attempt is invalid");
  requireCondition(/^[a-f0-9]{40}$/.test(expected.expectedSha ?? ""), "expected source SHA is invalid");
  requireCondition(run?.id === expected.runId, "GitHub returned a different workflow run");
  requireCondition(run?.run_attempt === expected.runAttempt, "GitHub workflow run attempt does not match the requested attempt");
  requireCondition(run?.name === expected.contract.name, "workflow name does not match the reviewed workflow contract");
  requireCondition(run?.event === "push" && run?.head_branch === "main", "workflow run was not a push to main");
  requireCondition(run?.head_sha === expected.expectedSha, "workflow run is bound to another source SHA");
  requireCondition(run?.status === "completed" && run?.conclusion === "success", "workflow run has not completed successfully");
  requireCondition(typeof run?.html_url === "string" && run.html_url === `https://github.com/analyticsmath/KT-Courier/actions/runs/${expected.runId}`, "workflow run link is missing or unexpected");
  requireCondition(Array.isArray(jobs) && jobs.length === expected.contract.jobs.length, "workflow job inventory count changed");
  const jobNames = jobs.map((job) => job.name);
  requireCondition(new Set(jobNames).size === jobNames.length, "workflow job inventory contains duplicates");
  requireCondition(JSON.stringify(sorted(jobNames)) === JSON.stringify(sorted(expected.contract.jobs)), "workflow job inventory differs from the reviewed contract");
  requireCondition(jobs.every((job) => job.status === "completed" && job.conclusion === "success"), "workflow contains a failed, skipped, cancelled, or unfinished job");
  requireCondition(artifacts && Number.isSafeInteger(artifacts.total_count) && Array.isArray(artifacts.artifacts), "workflow artifact inventory is missing");
  requireCondition(artifacts.total_count === artifacts.artifacts.length, "workflow artifact inventory is incomplete or paginated");

  const artifactNames = artifacts.artifacts.map((artifact) => artifact.name);
  requireCondition(new Set(artifactNames).size === artifactNames.length, "workflow artifact inventory contains duplicate names");
  const requiredArtifacts = expected.contract.artifacts.map((name) => name.replace("{runId}", String(expected.runId)));
  for (const name of requiredArtifacts) requireCondition(artifactNames.includes(name), `required workflow evidence artifact is missing: ${name}`);
  for (const artifact of artifacts.artifacts) {
    requireCondition(Number.isSafeInteger(artifact.id) && artifact.id > 0, `artifact identity is missing: ${artifact.name}`);
    requireCondition(artifact.expired === false, `workflow evidence artifact has expired: ${artifact.name}`);
    requireCondition(/^sha256:[a-f0-9]{64}$/.test(artifact.digest ?? ""), `artifact digest is missing or malformed: ${artifact.name}`);
  }

  return {
    runId: run.id,
    attempt: run.run_attempt,
    workflow: run.name,
    event: run.event,
    branch: run.head_branch,
    headSha: run.head_sha,
    status: run.status,
    conclusion: run.conclusion,
    url: run.html_url,
    jobCount: jobs.length,
    jobs: sorted(jobNames),
    artifactCount: artifacts.total_count,
    artifacts: artifacts.artifacts.map((artifact) => ({ name: artifact.name, id: artifact.id, digest: artifact.digest, sizeInBytes: artifact.size_in_bytes })).sort((left, right) => left.name.localeCompare(right.name)),
  };
}

function ghApi(endpoint) {
  const result = spawnSync("gh", ["api", endpoint], { encoding: "utf8", maxBuffer: 10 * 1024 * 1024 });
  requireCondition(result.status === 0, "authenticated GitHub Actions API request failed; verify the existing gh login and repository access");
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error("GITHUB_WORKFLOW_EVIDENCE_INVALID: GitHub Actions API returned invalid JSON");
  }
}

export function getGitHubWorkflowEvidence({ runId, runAttempt, expectedSha, contract, repository = "analyticsmath/KT-Courier", api = ghApi }) {
  const encodedRepository = repository.split("/").map(encodeURIComponent).join("/");
  const run = api(`repos/${encodedRepository}/actions/runs/${runId}`);
  const jobResponse = api(`repos/${encodedRepository}/actions/runs/${runId}/jobs?per_page=100`);
  const artifactResponse = api(`repos/${encodedRepository}/actions/runs/${runId}/artifacts?per_page=100`);
  requireCondition(jobResponse?.total_count === jobResponse?.jobs?.length, "workflow job list requires pagination that this closure evaluator does not accept");
  return validateGitHubWorkflowEvidence({ run, jobs: jobResponse.jobs, artifacts: artifactResponse }, { runId, runAttempt, expectedSha, contract });
}
