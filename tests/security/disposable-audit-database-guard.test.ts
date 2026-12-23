import { describe, expect, it } from "vitest";
import { disposableAuditDatabaseIdentity } from "@/scripts/disposable-audit-database-guard";

const env = { NODE_ENV: "test", KT_ALLOW_ISOLATED_POSTGRES_TESTS: "1", KT_NETWORK_DISABLED: "true", KT_AUDIT_REGRESSION_SUITE: "cash_proof", POSTGRES_DB: "kt_audit_cash_proof_test", DATABASE_URL: "postgresql://kt_closure_test:disposable@127.0.0.1:5432/kt_audit_cash_proof_test" } as const;
describe("disposable audit runner database identity", () => {
  it("accepts only the explicitly bound disposable supplement and legacy closure name", () => {
    expect(disposableAuditDatabaseIdentity("cash_proof", env)).toEqual({ database: "kt_audit_cash_proof_test", role: "kt_closure_test" });
    expect(disposableAuditDatabaseIdentity("cash_proof", { ...env, DATABASE_URL: "postgresql://localtest@localhost/kt_launch_test" })).toEqual({ database: "kt_launch_test", role: "localtest" });
    expect(disposableAuditDatabaseIdentity("qa_lane", { ...env, KT_AUDIT_REGRESSION_SUITE: "qa_lane", POSTGRES_DB: "kt_audit_qa_lane_test", DATABASE_URL: "postgresql://kt_closure_test@127.0.0.1/kt_audit_qa_lane_test" })).not.toBeNull();
  });
  it("admits synthetic advertising receipts only to the named isolated marketing suite", () => {
    const dedicated = { ...env, KT_AUDIT_REGRESSION_SUITE: "marketing_revenue", POSTGRES_DB: "kt_audit_marketing_revenue_test",
      DATABASE_URL: "postgresql://kt_closure_test@127.0.0.1/kt_audit_marketing_revenue_test" };
    expect(disposableAuditDatabaseIdentity("marketing_revenue", dedicated)).toEqual({ database: dedicated.POSTGRES_DB, role: "kt_closure_test" });
    for (const patch of [{ KT_NETWORK_DISABLED: "false" }, { KT_AUDIT_REGRESSION_SUITE: "cash_proof" }, { POSTGRES_DB: "kt_launch_test" },
      { DATABASE_URL: "postgresql://kt_closure_test@127.0.0.1/kt_launch_test" }, { DATABASE_URL: env.DATABASE_URL }]) {
      expect(disposableAuditDatabaseIdentity("marketing_revenue", { ...dedicated, ...patch })).toBeNull();
    }
  });
  it("rejects wrong suite, host, role, runtime, database and missing isolation switches", () => {
    expect(disposableAuditDatabaseIdentity("qa_lane", env)).toBeNull();
    const invalidEnvironments: Partial<NodeJS.ProcessEnv>[] = [
      { NODE_ENV: "production" }, { KT_NETWORK_DISABLED: "false" }, { KT_ALLOW_ISOLATED_POSTGRES_TESTS: "0" },
      { KT_AUDIT_REGRESSION_SUITE: "" }, { POSTGRES_DB: "kt_launch_test" },
      { DATABASE_URL: env.DATABASE_URL.replace("127.0.0.1", "remote.example.test") },
      { DATABASE_URL: env.DATABASE_URL.replace("kt_closure_test", "other_user") },
      { DATABASE_URL: env.DATABASE_URL.replace("kt_audit_cash_proof_test", "kt_courier") },
    ];
    for (const changes of invalidEnvironments) expect(disposableAuditDatabaseIdentity("cash_proof", { ...env, ...changes })).toBeNull();
  });
});
