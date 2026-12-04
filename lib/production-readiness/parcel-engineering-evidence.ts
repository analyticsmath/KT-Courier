import { buildGithubApiHeaders, resolveGithubReadAuthorization } from "./github-auth";
import { resolveExpectedServerReleaseSha } from "@/lib/runtime/commercial-release-authority";

const REPOSITORY = "analyticsmath/KT-Courier";
const API = `https://api.github.com/repos/${REPOSITORY}/actions`;
const WORKFLOWS = { ci: ".github/workflows/ci.yml", certification: ".github/workflows/production-certification.yml" } as const;
type Workflow = keyof typeof WORKFLOWS;
type Job = { name?: string; status?: string; conclusion?: string | null; head_sha?: string; run_id?: number; run_attempt?: number };
type Run = { id?: number; run_attempt?: number; run_number?: number; repository?: { full_name?: string }; head_sha?: string; head_branch?: string; path?: string; event?: string; status?: string; conclusion?: string | null };
export type EngineeringWorkflowEvidence = Readonly<{ runId: number; attempt: number; status: string; jobs: readonly Job[] }>;
export type EngineeringEvidenceStatus = "TESTS_PASSED" | "PENDING" | "FAILED" | "UNAVAILABLE";
const groups = [
  { key: "driver_onboarding", label: "Driver onboarding", certification: ["quality", "postgres (test:integration:auth)", "postgres (test:integration:permissions)", "postgres (test:integration:driver-operations)"], ci: ["e2e-chromium"] },
  { key: "driver_gps", label: "GPS tracking", certification: ["quality", "postgres (test:integration:dispatch)", "postgres (test:integration:driver-operations)", "browser", "qa-operational"], ci: ["qa-operational-e2e"] },
  { key: "pickup_pod", label: "Pickup OTP and proof of delivery", certification: ["quality", "postgres (test:integration:orders)", "postgres (test:integration:driver-operations)", "browser", "qa-operational"], ci: ["qa-operational-e2e"] },
  { key: "payment_ledger", label: "Payment and ledger lifecycle", certification: ["quality", "postgres (test:integration:payment-foundation)", "postgres (test:integration:ledger)", "postgres (test:integration:driver-earnings)", "postgres (test:integration:refunds)", "postgres (test:integration:withdrawals)", "postgres (docker:gate4)", "browser", "qa-operational"], ci: ["ledger-integration", "payment-foundation-integration", "payment-foundation-e2e", "refund-integration", "refund-e2e", "driver-earning-integration", "driver-earning-e2e", "withdrawal-integration", "withdrawal-e2e", "Phase 1 PostgreSQL Webhook Concurrency Integration"] },
] as const;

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
  return { runId: run.id, attempt: run.run_attempt, status: run.status, jobs: result.jobs };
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
  return { releaseSha: sha, observedAt: new Date().toISOString(), workflows: { ci: evidence.ci?.runId ?? null, certification: evidence.certification?.runId ?? null }, checks: evaluateParcelEngineeringJobs(evidence) };
}

type Report = Awaited<ReturnType<typeof collectParcelEngineeringEvidence>>;
let cached: { sha: string; expires: number; promise: Promise<Report> } | undefined;
export function readParcelEngineeringEvidence(): Promise<Report> {
  const sha = resolveExpectedServerReleaseSha();
  if (!sha || process.env.KT_NETWORK_DISABLED === "true" || process.env.NODE_ENV !== "production") return collectParcelEngineeringEvidence(null);
  if (cached?.sha === sha && cached.expires > Date.now()) return cached.promise;
  const promise = collectParcelEngineeringEvidence(sha);
  cached = { sha, expires: Date.now() + 120_000, promise };
  return promise;
}
