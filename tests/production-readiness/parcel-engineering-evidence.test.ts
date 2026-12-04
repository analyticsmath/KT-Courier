import { describe, expect, it, vi } from "vitest";
import { collectParcelEngineeringEvidence, evaluateParcelEngineeringJobs, type EngineeringWorkflowEvidence } from "@/lib/production-readiness/parcel-engineering-evidence";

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
