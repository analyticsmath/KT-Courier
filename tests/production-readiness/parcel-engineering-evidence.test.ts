import { describe, expect, it, vi } from "vitest";
import { collectParcelEngineeringEvidence, evaluateParcelEngineeringJobs, hasCompleteEngineeringCertification, projectWorkflowEngineeringReadiness, type EngineeringWorkflowEvidence } from "@/lib/production-readiness/parcel-engineering-evidence";

import requiredChecks from "../../docs/production-closure/phase2-required-checks.json";
import { capability } from "@/lib/production-readiness/contracts";

const sha = "a".repeat(40);
const passed = (name: string) => ({ name, status: "completed", conclusion: "success", head_sha: sha, run_id: 42, run_attempt: 1 });
const cert = (jobs: ReturnType<typeof passed>[], status = "in_progress"): EngineeringWorkflowEvidence => ({ runId: 42, attempt: 1, status, jobs });
const names = ["quality", "postgres (test:integration:auth)", "postgres (test:integration:permissions)", "postgres (test:integration:driver-operations)"];

describe("parcel engineering workflow evidence", () => {
  it("requires every named job, including browser coverage, before passing", () => {
    const evidence = { certification: cert(names.map(passed)), ci: cert([]) };
    expect(evaluateParcelEngineeringJobs(evidence)[0].status).toBe("PENDING");
    expect(evaluateParcelEngineeringJobs({ ...evidence, ci: cert([passed("e2e-chromium")]) })[0]).toMatchObject({ status: "TESTS_PASSED", passed: 5, total: 5 });
  });
  it("fails on skipped jobs, duplicates or missing completed jobs", () => {
    const ci = cert([passed("e2e-chromium")]);
    const all = names.map(passed);
    expect(evaluateParcelEngineeringJobs({ ci, certification: cert(all.slice(1), "completed") })[0].status).toBe("FAILED");
    expect(evaluateParcelEngineeringJobs({ ci, certification: cert([...all, passed("quality")]) })[0].status).toBe("FAILED");
    expect(evaluateParcelEngineeringJobs({ ci, certification: cert([{ ...all[0], conclusion: "skipped" }, ...all.slice(1)]) })[0].status).toBe("FAILED");
    expect(evaluateParcelEngineeringJobs({})[0].status).toBe("UNAVAILABLE");
  });
  it("does not accept old-SHA, foreign-repository or mismatched attempt results", async () => {
    const fixture = { id: 42, run_number: 1, run_attempt: 1, repository: { full_name: "analyticsmath/KT-Courier" }, head_sha: sha, head_branch: "main", path: ".github/workflows/production-certification.yml", event: "push", status: "completed" };
    const fetcher = vi.fn<typeof fetch>(async url => new Response(JSON.stringify(String(url).includes("/attempts/") ? { total_count: 1, jobs: [{ ...passed("quality"), run_attempt: 2 }] } : { workflow_runs: [fixture, { ...fixture, id: 43, path: ".github/workflows/ci.yml", head_sha: "b".repeat(40) }, { ...fixture, id: 44, path: ".github/workflows/ci.yml", repository: { full_name: "other/repo" } }] }), { status: 200 }));
    const result = await collectParcelEngineeringEvidence(sha, {}, fetcher);
    expect(result.workflows).toEqual({ ci: null, certification: null });
    expect(result.checks.every(c => c.status === "UNAVAILABLE")).toBe(true);
  });
});


describe("workflow engineering readiness policy", () => {
  const complete = {
    ci: { ...cert(requiredChecks.workflows.ci.requiredJobs.map(passed), "completed"), conclusion: "success" },
    certification: { ...cert(requiredChecks.workflows.certification.requiredJobs.map(passed), "completed"), conclusion: "success" },
  };
  const keys = ["driver_onboarding_acceptance", "driver_gps_acceptance", "pod_otp_acceptance", "settlement_acceptance", "refund_acceptance", "payout_acceptance"];
  const entries = keys.map(key => capability(key, "BLOCKED_LIVE_ACCEPTANCE", "RELEASE_BOUND_EVIDENCE_REQUIRED", "No live observation", "OPERATIONS"));
  const report = { releaseSha: sha, certifiedSha: sha, observedAt: "2026-12-04T00:00:00.000Z", workflows: { ci: 42, certification: 43 }, checks: evaluateParcelEngineeringJobs(complete) };
  it("requires complete successful workflows and every manifest job", () => {
    expect(hasCompleteEngineeringCertification(complete)).toBe(true);
    expect(hasCompleteEngineeringCertification({ ...complete, certification: { ...complete.certification, status: "in_progress" } })).toBe(false);
    expect(hasCompleteEngineeringCertification({ ...complete, ci: { ...complete.ci, jobs: complete.ci.jobs.slice(1) } })).toBe(false);
    expect(hasCompleteEngineeringCertification({ ...complete, ci: { ...complete.ci, conclusion: "failure" } })).toBe(false);
  });
  it("uses the payment and ledger suite without requiring a real charge or rewriting observations", () => {
    const other = capability("payment_integration_acceptance", "BLOCKED_LIVE_ACCEPTANCE", "EVIDENCE_RELEASE_SHA_MISMATCH", "Provider proof needed", "FINANCE");
    const out = projectWorkflowEngineeringReadiness([...entries, other], report, sha);
    expect(out.capabilities.filter(x => x.status === "READY")).toHaveLength(7);
    expect(out.capabilities[6]).toMatchObject({ key: "payment_integration_workflow_engineering", status: "READY" });
    expect(out.liveAcceptanceChecks).toEqual([...entries, other]);
    expect(out.capabilities.every(x => x.reasonCode === "EXACT_SHA_WORKFLOW_ENGINEERING_VERIFIED" && x.evidence?.liveAcceptanceInferred === false)).toBe(true);
  });
  it("fails closed for mismatched SHA, incomplete certification, failed group or revoked live evidence", () => {
    expect(projectWorkflowEngineeringReadiness(entries, report, "b".repeat(40)).capabilities.every(x => x.status !== "READY")).toBe(true);
    expect(projectWorkflowEngineeringReadiness(entries, { ...report, certifiedSha: null }, sha).capabilities.every(x => x.status !== "READY")).toBe(true);
    const revoked = [{ ...entries[0], reasonCode: "EVIDENCE_REVOKED" }, ...entries.slice(1)];
    expect(projectWorkflowEngineeringReadiness(revoked, report, sha).capabilities[0].status).toBe("BLOCKED_HUMAN_APPROVAL");
    const failed = { ...report, checks: report.checks.map(check => check.key === "refund" ? { ...check, status: "FAILED" as const } : check) };
    expect(projectWorkflowEngineeringReadiness(entries, failed, sha).capabilities.find(x => x.key === "refund_workflow_engineering")?.status).not.toBe("READY");
  });
});

describe("automatic CI and vendor workflow readiness", () => {
  const workflows = {
    ci: { ...cert(requiredChecks.workflows.ci.requiredJobs.map(passed), "completed"), conclusion: "success" },
    certification: { ...cert(requiredChecks.workflows.certification.requiredJobs.map(passed), "completed"), conclusion: "success" },
  };
  const report = { releaseSha: sha, certifiedSha: sha, observedAt: "2026-12-04T00:00:00.000Z", workflows: { ci: 42, certification: 43 }, checks: evaluateParcelEngineeringJobs(workflows) };
  const ciEntry = capability("current_ci_certification", "BLOCKED_CONFIGURATION", "EVIDENCE_RELEASE_SHA_MISMATCH", "Old manual record", "ENGINEERING");
  const vendor = capability("vendor_onboarding_acceptance", "BLOCKED_LIVE_ACCEPTANCE", "RELEASE_BOUND_EVIDENCE_REQUIRED", "No demonstration vendor", "OPERATIONS");
  it("uses genuine exact-SHA job evidence without manufacturing a manual or vendor approval", () => {
    const out = projectWorkflowEngineeringReadiness([ciEntry, vendor], report, sha);
    expect(out.capabilities).toMatchObject([{ key: "current_ci_certification", status: "READY", reasonCode: "EXACT_SHA_AUTOMATED_CI_CERTIFIED" }, { key: "vendor_onboarding_workflow_engineering", status: "READY" }]);
    expect(out.liveAcceptanceChecks).toEqual([vendor]);
    expect(out.capabilities[0].evidence?.releaseAuthorizationInferred).toBe(false);
  });
  it("does not override revocation or missing exact release evidence", () => {
    expect(projectWorkflowEngineeringReadiness([ciEntry, vendor], { ...report, certifiedSha: null }, sha).capabilities.every(row => row.status !== "READY")).toBe(true);
    expect(projectWorkflowEngineeringReadiness([{ ...ciEntry, reasonCode: "EVIDENCE_REVOKED" }], report, sha).capabilities[0].status).not.toBe("READY");
  });
});
