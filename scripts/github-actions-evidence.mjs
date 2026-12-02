import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const REQUIRED_CHECKS = JSON.parse(
  readFileSync(new URL("../docs/production-closure/phase2-required-checks.json", import.meta.url), "utf8"),
);

export const CI_WORKFLOW_CONTRACT = Object.freeze({
  name: REQUIRED_CHECKS.workflows.ci.name,
  path: REQUIRED_CHECKS.workflows.ci.path,
  jobs: Object.freeze([...REQUIRED_CHECKS.workflows.ci.requiredJobs]),
  artifacts: Object.freeze([...REQUIRED_CHECKS.workflows.ci.requiredArtifacts]),
});

export const CERTIFICATION_WORKFLOW_CONTRACT = Object.freeze({
  name: REQUIRED_CHECKS.workflows.certification.name,
  path: REQUIRED_CHECKS.workflows.certification.path,
  jobs: Object.freeze([...REQUIRED_CHECKS.workflows.certification.requiredJobs]),
  artifacts: Object.freeze([...REQUIRED_CHECKS.workflows.certification.workflowContractArtifacts]),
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
  if (expected.contract.path && run?.path !== undefined) {
    requireCondition(run.path === expected.contract.path, "workflow path does not match the reviewed workflow contract");
  }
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

export function fetchPaginatedWorkflowList(baseEndpoint, listKey, api = ghApi) {
  const items = [];
  let totalCount = null;
  for (let page = 1; page <= 20; page += 1) {
    const response = api(`${baseEndpoint}?per_page=100&page=${page}`);
    requireCondition(
      response && Number.isSafeInteger(response.total_count) && Array.isArray(response[listKey]),
      `workflow ${listKey} inventory is missing`,
    );
    if (totalCount === null) {
      totalCount = response.total_count;
    } else {
      requireCondition(response.total_count === totalCount, `workflow ${listKey} total_count shifted during pagination`);
    }
    const pageItems = response[listKey];
    items.push(...pageItems);
    if (items.length >= totalCount || pageItems.length === 0) {
      break;
    }
  }
  requireCondition(totalCount !== null && items.length === totalCount, `workflow ${listKey} list is incomplete or truncated across pages`);
  return { total_count: totalCount, items };
}

export function getGitHubWorkflowEvidence({ runId, runAttempt, expectedSha, contract, repository = "analyticsmath/KT-Courier", api = ghApi }) {
  const encodedRepository = repository.split("/").map(encodeURIComponent).join("/");
  const run = api(`repos/${encodedRepository}/actions/runs/${runId}`);
  const { items: jobs } = fetchPaginatedWorkflowList(
    `repos/${encodedRepository}/actions/runs/${runId}/jobs`,
    "jobs",
    api,
  );
  const { total_count: artifactTotalCount, items: artifacts } = fetchPaginatedWorkflowList(
    `repos/${encodedRepository}/actions/runs/${runId}/artifacts`,
    "artifacts",
    api,
  );
  return validateGitHubWorkflowEvidence(
    { run, jobs, artifacts: { total_count: artifactTotalCount, artifacts } },
    { runId, runAttempt, expectedSha, contract },
  );
}
