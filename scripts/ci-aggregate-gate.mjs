import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const REQUIRED_CHECKS_PATH = new URL("../docs/production-closure/phase2-required-checks.json", import.meta.url);
const requiredChecksManifest = JSON.parse(readFileSync(REQUIRED_CHECKS_PATH, "utf8"));

export const CI_AGGREGATOR_JOB_NAME = "CI Verification Aggregator (Fail-Closed)";

export const REQUIRED_CI_UPSTREAM_JOBS = Object.freeze([
  { id: "quality", name: "quality" },
  { id: "build-e2e-candidate", name: "build-e2e-candidate" },
  { id: "container-build", name: "container-build" },
  { id: "migration-smoke", name: "migration-smoke" },
  { id: "pricing-integration", name: "pricing-integration" },
  { id: "dispatch-integration", name: "dispatch-integration" },
  { id: "cross-module-integration", name: "cross-module-integration" },
  { id: "ledger-integration", name: "ledger-integration" },
  {
    id: "release-critical-verification",
    name: "Phase 1 Release-Critical Verification (Paystack, Invariants, Security, Processors, Refunds)",
  },
  {
    id: "phase-1-financial-concurrency-integration",
    name: "Phase 1 PostgreSQL Webhook Concurrency Integration",
  },
  { id: "payment-foundation-integration", name: "payment-foundation-integration" },
  { id: "payment-foundation-e2e", name: "payment-foundation-e2e" },
  { id: "withdrawal-integration", name: "withdrawal-integration" },
  { id: "withdrawal-e2e", name: "withdrawal-e2e" },
  { id: "refund-integration", name: "refund-integration" },
  { id: "refund-e2e", name: "refund-e2e" },
  { id: "store-earning-integration", name: "store-earning-integration" },
  { id: "store-earning-e2e", name: "store-earning-e2e" },
  { id: "driver-earning-integration", name: "driver-earning-integration" },
  { id: "driver-earning-e2e", name: "driver-earning-e2e" },
  { id: "docker-runtime", name: "docker-runtime" },
  { id: "e2e-chromium", name: "e2e-chromium" },
  { id: "storefront-integration", name: "storefront-integration" },
  { id: "storefront-e2e", name: "storefront-e2e" },
  { id: "storefront-accessibility", name: "storefront-accessibility" },
  { id: "qa-operational-e2e", name: "qa-operational-e2e" },
]);

const expectedManifestNames = requiredChecksManifest.workflows.ci.requiredJobs.filter(
  (name) => name !== CI_AGGREGATOR_JOB_NAME,
);
if (
  REQUIRED_CI_UPSTREAM_JOBS.length !== expectedManifestNames.length ||
  REQUIRED_CI_UPSTREAM_JOBS.some((entry) => !expectedManifestNames.includes(entry.name))
) {
  throw new Error("REQUIRED_CI_UPSTREAM_JOBS does not match docs/production-closure/phase2-required-checks.json");
}

function normalizeConclusion(rawValue) {
  if (rawValue && typeof rawValue === "object" && !Array.isArray(rawValue)) {
    return typeof rawValue.result === "string" && rawValue.result.trim() ? rawValue.result.trim() : "not_run";
  }
  return typeof rawValue === "string" && rawValue.trim() ? rawValue.trim() : "not_run";
}

/**
 * Evaluates all upstream CI job conclusions without optimistic defaults.
 * Any missing, skipped, cancelled, or non-success job fails closed.
 */
export function evaluateCiAggregate({ expectedSha, observedSha, upstreamResults }) {
  const validExpectedSha = /^[a-f0-9]{40}$/.test(expectedSha ?? "");
  const shaMatch = validExpectedSha && observedSha === expectedSha;
  const knownKeys = new Set(REQUIRED_CI_UPSTREAM_JOBS.map((entry) => entry.id));

  const unexpectedJobs =
    upstreamResults && typeof upstreamResults === "object" && !Array.isArray(upstreamResults)
      ? Object.keys(upstreamResults).filter((key) => !knownKeys.has(key))
      : [];

  const jobConclusions = {};
  const missingJobs = [];
  const blockingJobs = [];

  for (const entry of REQUIRED_CI_UPSTREAM_JOBS) {
    const raw =
      upstreamResults && typeof upstreamResults === "object" && !Array.isArray(upstreamResults)
        ? upstreamResults[entry.id]
        : undefined;
    const conclusion = normalizeConclusion(raw);
    jobConclusions[entry.id] = conclusion;
    if (conclusion === "not_run") {
      missingJobs.push(entry.id);
    }
    if (conclusion !== "success") {
      blockingJobs.push({ id: entry.id, name: entry.name, conclusion });
    }
  }

  const passed =
    shaMatch &&
    upstreamResults !== null &&
    typeof upstreamResults === "object" &&
    !Array.isArray(upstreamResults) &&
    unexpectedJobs.length === 0 &&
    blockingJobs.length === 0;

  let overallResult = "PASS";
  if (!shaMatch) {
    overallResult = "SHA_MISMATCH";
  } else if (unexpectedJobs.length > 0) {
    overallResult = "UNEXPECTED_JOBS";
  } else if (blockingJobs.some((item) => item.conclusion === "failure")) {
    overallResult = "FAIL";
  } else if (blockingJobs.some((item) => item.conclusion === "cancelled")) {
    overallResult = "CANCELLED";
  } else if (blockingJobs.some((item) => item.conclusion === "skipped")) {
    overallResult = "SKIPPED";
  } else if (blockingJobs.length > 0) {
    overallResult = "NOT_RUN";
  }

  return {
    schemaVersion: 2,
    workflow: requiredChecksManifest.workflows.ci.name,
    workflowPath: requiredChecksManifest.workflows.ci.path,
    expectedSha: expectedSha ?? null,
    observedSha: observedSha ?? null,
    shaMatch,
    status: passed ? "PASS" : "FAIL",
    overallResult,
    requiredJobCount: REQUIRED_CI_UPSTREAM_JOBS.length,
    passedJobCount: REQUIRED_CI_UPSTREAM_JOBS.length - blockingJobs.length,
    missingJobs,
    unexpectedJobs,
    blockingJobs,
    jobConclusions,
  };
}

export function main(env = process.env) {
  const observedSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const expectedSha = env.KT_CERTIFICATION_HEAD_SHA ?? "";
  let upstreamResults = null;
  let parseError = null;
  try {
    upstreamResults = env.KT_CI_NEEDS_JSON ? JSON.parse(env.KT_CI_NEEDS_JSON) : null;
  } catch (error) {
    parseError = error instanceof Error ? error.message : String(error);
  }

  const evaluation = evaluateCiAggregate({ expectedSha, observedSha, upstreamResults });
  const record = {
    ...evaluation,
    checkedAt: new Date().toISOString(),
    workflowRunId: /^\d+$/.test(env.GITHUB_RUN_ID ?? "") ? Number(env.GITHUB_RUN_ID) : null,
    workflowRunAttempt: /^\d+$/.test(env.GITHUB_RUN_ATTEMPT ?? "") ? Number(env.GITHUB_RUN_ATTEMPT) : null,
    parseError,
  };

  const outDir = path.resolve("output", "production-closure");
  mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, "ci-aggregate-status.json");
  writeFileSync(outPath, `${JSON.stringify(record, null, 2)}\n`);

  if (env.GITHUB_STEP_SUMMARY) {
    const blockingSummary = record.blockingJobs.length
      ? record.blockingJobs.map((item) => `- \`${item.id}\` (${item.name}): \`${item.conclusion}\``).join("\n")
      : "- None";
    appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      `### CI Verification Aggregator: ${record.status} (${record.overallResult})\n\n` +
        `Exact commit: \`${observedSha}\` (${record.passedJobCount}/${record.requiredJobCount} required upstream jobs succeeded).\n\n` +
        `#### Blocking Jobs\n${blockingSummary}\n`,
    );
  }

  if (parseError || record.status !== "PASS") {
    throw new Error(
      parseError
        ? `CI aggregate gate input is invalid JSON: ${parseError}`
        : `CI_AGGREGATE_BLOCKED (${record.overallResult}): ${record.blockingJobs.map((b) => `${b.id}=${b.conclusion}`).join(", ") || "SHA mismatch or unexpected jobs"}`,
    );
  }

  console.log(`CI_AGGREGATE_PASS SHA=${observedSha} JOBS=${record.passedJobCount}/${record.requiredJobCount}`);
  return record;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
