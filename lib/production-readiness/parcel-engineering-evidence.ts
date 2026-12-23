import { capability, type Capability } from "./contracts";
import requiredChecks from "../../docs/production-closure/phase2-required-checks.json";
import { buildGithubApiHeaders, resolveGithubReadAuthorization } from "./github-auth";
import { resolveExpectedServerReleaseSha } from "@/lib/runtime/commercial-release-authority";

const REPOSITORY = "analyticsmath/KT-Courier";
const API = `https://api.github.com/repos/${REPOSITORY}/actions`;
const WORKFLOWS = { ci: ".github/workflows/ci.yml", certification: ".github/workflows/production-certification.yml" } as const;
type Workflow = keyof typeof WORKFLOWS;
type Job = { name?: string; status?: string; conclusion?: string | null; head_sha?: string; run_id?: number; run_attempt?: number };
type Run = { id?: number; run_attempt?: number; run_number?: number; repository?: { full_name?: string }; head_sha?: string; head_branch?: string; path?: string; event?: string; status?: string; conclusion?: string | null };
export type EngineeringWorkflowEvidence = Readonly<{ runId: number; attempt: number; status: string; conclusion?: string | null; jobs: readonly Job[] }>;
export type EngineeringEvidenceStatus = "TESTS_PASSED" | "PENDING" | "FAILED" | "UNAVAILABLE";
const groups = [
  { key: "driver_onboarding", label: "Driver onboarding", certification: ["quality", "postgres (test:integration:auth)", "postgres (test:integration:permissions)", "postgres (test:integration:driver-operations)"], ci: ["e2e-chromium"] },
  { key: "driver_gps", label: "GPS tracking", certification: ["quality", "postgres (test:integration:dispatch)", "postgres (test:integration:driver-operations)", "browser", "qa-operational"], ci: ["qa-operational-e2e"] },
  { key: "pickup_pod", label: "Pickup OTP and proof of delivery", certification: ["quality", "postgres (test:integration:orders)", "postgres (test:integration:driver-operations)", "browser", "qa-operational"], ci: ["qa-operational-e2e"] },
  { key: "payment_ledger", label: "Payment and ledger lifecycle", certification: ["quality", "postgres (test:integration:payment-foundation)", "postgres (test:integration:ledger)", "postgres (test:integration:driver-earnings)", "postgres (test:integration:refunds)", "postgres (test:integration:withdrawals)", "postgres (docker:gate4)", "browser", "qa-operational"], ci: ["ledger-integration", "payment-foundation-integration", "payment-foundation-e2e", "refund-integration", "refund-e2e", "driver-earning-integration", "driver-earning-e2e", "withdrawal-integration", "withdrawal-e2e", "Phase 1 PostgreSQL Webhook Concurrency Integration"] },
  { key: "settlement", label: "Settlement and earnings", certification: ["quality", "postgres (test:integration:ledger)", "postgres (test:integration:driver-earnings)", "postgres (test:integration:store-earnings)", "postgres (test:integration:closure)", "postgres (docker:gate4)", "browser", "qa-operational"], ci: ["ledger-integration", "driver-earning-integration", "driver-earning-e2e", "store-earning-integration", "store-earning-e2e", "cross-module-integration", "qa-operational-e2e"] },
  { key: "refund", label: "Refund workflow", certification: ["quality", "postgres (test:integration:refunds)", "postgres (test:integration:ledger)", "browser", "qa-operational"], ci: ["refund-integration", "refund-e2e", "ledger-integration", "qa-operational-e2e"] },
  { key: "payout", label: "Driver and vendor payout workflow", certification: ["quality", "postgres (test:integration:withdrawals)", "postgres (test:integration:driver-earnings)", "postgres (test:integration:store-earnings)", "postgres (test:integration:ledger)", "browser"], ci: ["withdrawal-integration", "withdrawal-e2e", "driver-earning-integration", "store-earning-integration", "ledger-integration"] },
  { key: "vendor_onboarding", label: "Vendor onboarding and store checkout certification", certification: ["quality", "postgres (test:integration:auth)", "postgres (test:integration:permissions)", "postgres (test:integration:marketplace-checkout)", "postgres (test:integration:store-orders)", "postgres (test:integration:storefront)", "postgres (test:integration:closure)", "browser", "qa-operational"], ci: ["storefront-integration", "storefront-e2e", "storefront-accessibility", "qa-operational-e2e"] },
] as const;

/** A workflow group may pass early; launch-register engineering gates require both
 * complete exact-SHA workflows and every mandatory job in the versioned manifest. */
export function hasCompleteEngineeringCertification(evidence: Partial<Record<Workflow, EngineeringWorkflowEvidence>>): boolean {
  return (Object.keys(WORKFLOWS) as Workflow[]).every(workflow => {
    const run = evidence[workflow];
    if (!run || run.status !== "completed" || run.conclusion !== "success") return false;
    return requiredChecks.workflows[workflow].requiredJobs.every(name => {
      const jobs = run.jobs.filter(job => job.name === name);
      return jobs.length === 1 && jobs[0].status === "completed" && jobs[0].conclusion === "success";
    });
  });
}

export function evaluateParcelEngineeringJobs(evidence: Partial<Record<Workflow, EngineeringWorkflowEvidence>>) {
  return groups.map(group => {
    const required = (Object.keys(WORKFLOWS) as Workflow[]).flatMap(workflow => group[workflow].map(name => ({ workflow, name })));
    const checks = required.map(({workflow, name}) => {
      const run = evidence[workflow];
      const matches = run?.jobs.filter(job => job.name === name) ?? [];
      const job = matches.length === 1 ? matches[0] : undefined;
      const status: EngineeringEvidenceStatus = !run ? "UNAVAILABLE"
        : matches.length > 1 ? "FAILED"
        : !job ? (run.status === "completed" ? "FAILED" : "PENDING")
        : job.status !== "completed" ? "PENDING"
        : job.conclusion === "success" ? "TESTS_PASSED" : "FAILED";
      return { workflow, name, status };
    });
    const status: EngineeringEvidenceStatus = checks.some(c => c.status === "FAILED") ? "FAILED"
      : checks.some(c => c.status === "UNAVAILABLE") ? "UNAVAILABLE"
      : checks.some(c => c.status === "PENDING") ? "PENDING" : "TESTS_PASSED";
    return { key: group.key, label: group.label, status, passed: checks.filter(c => c.status === "TESTS_PASSED").length, total: checks.length, checks };
  });
}

async function getJson(url: string, headers: Record<string, string>, fetchImpl: typeof fetch): Promise<unknown> {
  const res = await fetchImpl(url, { headers, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(4000) });
  if (!res.ok) throw new Error("GITHUB_ENGINEERING_EVIDENCE_UNAVAILABLE");
  return res.json();
}

async function collectWorkflow(workflow: Workflow, sha: string, runs: Run[], headers: Record<string, string>, fetchImpl: typeof fetch): Promise<EngineeringWorkflowEvidence | undefined> {
  const candidates = runs.filter(r => r.repository?.full_name === REPOSITORY && r.head_sha === sha && r.head_branch === "main" && r.path === WORKFLOWS[workflow] && (r.event === "push" || r.event === "workflow_dispatch") && Number.isSafeInteger(r.id) && (r.id ?? 0) > 0 && Number.isSafeInteger(r.run_attempt) && (r.run_attempt ?? 0) > 0 && Number.isSafeInteger(r.run_number));
  candidates.sort((a, b) => (b.run_number ?? 0) - (a.run_number ?? 0) || (b.run_attempt ?? 0) - (a.run_attempt ?? 0));
  const run = candidates[0];
  if (!run?.id || !run.run_attempt || !run.status) return undefined;
  const result = await getJson(`${API}/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100`, headers, fetchImpl) as { total_count?: number; jobs?: Job[] };
  if (!Array.isArray(result.jobs) || result.total_count !== result.jobs.length || result.jobs.length > 100 ||
      result.jobs.some(j => j.head_sha !== sha || j.run_id !== run.id || j.run_attempt !== run.run_attempt)) return undefined;
  return { runId: run.id, attempt: run.run_attempt, status: run.status, conclusion: run.conclusion, jobs: result.jobs };
}

export async function collectParcelEngineeringEvidence(sha: string | null, env: Record<string, string | undefined> = process.env, fetchImpl: typeof fetch = fetch) {
  const evidence: Partial<Record<Workflow, EngineeringWorkflowEvidence>> = {};
  if (sha && /^[a-f0-9]{40}$/.test(sha)) {
    try {
      const auth = await resolveGithubReadAuthorization(env, fetchImpl);
      const headers = buildGithubApiHeaders(auth.token);
      const result = await getJson(`${API}/runs?head_sha=${sha}&branch=main&per_page=100`, headers, fetchImpl) as { workflow_runs?: Run[] };
      if (Array.isArray(result.workflow_runs)) {
        const workflows = Object.keys(WORKFLOWS) as Workflow[];
        await Promise.all(workflows.map(async workflow => {
          try { evidence[workflow] = await collectWorkflow(workflow, sha, result.workflow_runs!, headers, fetchImpl); } catch { /* never promote unavailable evidence */ }
        }));
      }
    } catch { /* fail closed, including rate limit and unavailable credentials */ }
  }
  return { releaseSha: sha, certifiedSha: sha && hasCompleteEngineeringCertification(evidence) ? sha : null, observedAt: new Date().toISOString(), workflows: { ci: evidence.ci?.runId ?? null, certification: evidence.certification?.runId ?? null }, checks: evaluateParcelEngineeringJobs(evidence) };
}

export type ParcelEngineeringReport = Awaited<ReturnType<typeof collectParcelEngineeringEvidence>>;
type Report = ParcelEngineeringReport;

// Revised readiness policy: a first live delivery or money movement is not a
// prerequisite to verify software capability. Keep genuine acceptance records
// and production operating authorization separate; never write an APPROVED
// commercial acceptance record from engineering evidence.
const workflowGates = {
  payment_integration_acceptance: "payment_ledger",
  driver_onboarding_acceptance: "driver_onboarding",
  driver_gps_acceptance: "driver_gps",
  pod_otp_acceptance: "pickup_pod",
  settlement_acceptance: "settlement",
  refund_acceptance: "refund",
  payout_acceptance: "payout",
  vendor_onboarding_acceptance: "vendor_onboarding",
} as const;
type WorkflowAcceptanceKey = keyof typeof workflowGates;
function isWorkflowAcceptanceKey(key: string): key is WorkflowAcceptanceKey {
  return Object.hasOwn(workflowGates, key);
}

export function projectWorkflowEngineeringReadiness(
  commercialEntries: readonly Capability[],
  report: ParcelEngineeringReport,
  servingSha: string | null,
) {
  const liveAcceptanceChecks = commercialEntries.filter(entry => isWorkflowAcceptanceKey(entry.key));
  const exact = !!servingSha && /^[a-f0-9]{40}$/.test(servingSha) &&
    report.releaseSha === servingSha && report.certifiedSha === servingSha;
  const capabilities = commercialEntries.map(entry => {
    if (entry.key === "current_ci_certification") {
      const objection = ["EVIDENCE_REVOKED", "ACCEPTANCE_PROVENANCE_INVALID", "ACCEPTANCE_PROVENANCE_MISSING", "ACCEPTANCE_SERVER_VERIFICATION_REQUIRED", "READINESS_PROBE_FAILED"].includes(entry.reasonCode);
      const verified = exact && !objection;
      return capability("current_ci_certification",
        verified ? "READY" : objection ? entry.status : "BLOCKED_CONFIGURATION",
        verified ? "EXACT_SHA_AUTOMATED_CI_CERTIFIED" : objection ? entry.reasonCode : "EXACT_SHA_WORKFLOW_CERTIFICATION_REQUIRED",
        verified ? "Both complete exact-serving-SHA GitHub workflows passed every mandatory job. Engineering certification is automatic; protected production release authorization and its independent evidence remain separate."
          : objection ? entry.safeSummary : "The current serving SHA must pass both complete GitHub workflows. No manual test assertion can substitute for this evidence.",
        "ENGINEERING", { releaseSha: servingSha, certifiedSha: report.certifiedSha, ciRunId: report.workflows.ci, certificationRunId: report.workflows.certification, observedAt: report.observedAt, independentApprovalStatus: entry.status, independentApprovalReason: entry.reasonCode, releaseAuthorizationInferred: false });
    }
    if (!isWorkflowAcceptanceKey(entry.key)) return entry;
    const groupKey = workflowGates[entry.key];
    const check = report.checks.find(item => item.key === groupKey);
    // An explicit revocation or invalid stored provenance is not a missing demo.
    // Do not allow green tests to hide a genuine safety/authorization objection.
    const objection = ["EVIDENCE_REVOKED", "ACCEPTANCE_PROVENANCE_INVALID",
      "ACCEPTANCE_PROVENANCE_MISSING", "ACCEPTANCE_SERVER_VERIFICATION_REQUIRED",
      "FINANCIAL_AUTHORIZATION_REQUIRED", "READINESS_PROBE_FAILED"].includes(entry.reasonCode);
    const verified = exact && check?.status === "TESTS_PASSED" && !objection;
    const evidence = {
      readinessBasis: "EXACT_SHA_AUTOMATED_ENGINEERING",
      releaseSha: servingSha,
      certifiedSha: report.certifiedSha,
      ciRunId: report.workflows.ci,
      certificationRunId: report.workflows.certification,
      requiredJobsPassed: check?.passed ?? 0,
      requiredJobsTotal: check?.total ?? 0,
      observedAt: report.observedAt,
      commercialAcceptanceKey: entry.key,
      commercialAcceptanceStatus: entry.status,
      commercialAcceptanceReason: entry.reasonCode,
      liveAcceptanceInferred: false,
    };
    return capability(entry.key.replace(/_acceptance$/, "_workflow_engineering"),
      verified ? "READY" : objection ? "BLOCKED_HUMAN_APPROVAL" : "BLOCKED_CONFIGURATION",
      verified ? "EXACT_SHA_WORKFLOW_ENGINEERING_VERIFIED"
        : objection ? entry.reasonCode
          : check?.status === "FAILED" ? "WORKFLOW_ENGINEERING_FAILED"
            : "EXACT_SHA_WORKFLOW_CERTIFICATION_REQUIRED",
      verified
        ? "Exact-serving-SHA automated workflow and full engineering certification passed. No real transaction or physical rehearsal is required for this software gate; individual operational checks and release authorization remain enforced."
        : objection ? entry.safeSummary
          : "Await successful exact-serving-SHA CI and engineering certification, including the required workflow jobs. Do not substitute an older release or manually assert success.",
      "ENGINEERING", evidence);
  });
  return { capabilities, liveAcceptanceChecks };
}
let cached: { sha: string; expires: number; promise: Promise<Report> } | undefined;
export function readParcelEngineeringEvidence(): Promise<Report> {
  const sha = resolveExpectedServerReleaseSha();
  if (!sha || process.env.KT_NETWORK_DISABLED === "true" || process.env.NODE_ENV !== "production") return collectParcelEngineeringEvidence(null);
  if (cached?.sha === sha && cached.expires > Date.now()) return cached.promise;
  const promise = collectParcelEngineeringEvidence(sha);
  cached = { sha, expires: Date.now() + 120_000, promise };
  return promise;
}
