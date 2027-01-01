import type { PrismaClient } from "@prisma/client";

export type DisposableAuditSuite = "store_policy" | "cash_proof" | "courier_tariffs" | "qa_lane" | "marketing_revenue";

export function disposableAuditDatabaseIdentity(suite: DisposableAuditSuite, env: NodeJS.ProcessEnv = process.env) {
  if (env.NODE_ENV !== "test" || env.KT_ALLOW_ISOLATED_POSTGRES_TESTS !== "1" || env.KT_NETWORK_DISABLED !== "true") return null;
  try {
    const url = new URL(env.DATABASE_URL ?? "");
    if (!["postgres:", "postgresql:"].includes(url.protocol) || !["localhost", "127.0.0.1"].includes(url.hostname)) return null;
    const database = url.pathname.slice(1);
    const role = decodeURIComponent(url.username);
    if (!role || !database) return null;
    if (suite !== "store_policy" && suite !== "marketing_revenue" && database === "kt_launch_test") return { database, role };
    if (database !== `kt_audit_${suite}_test` || env.KT_AUDIT_REGRESSION_SUITE !== suite || role !== "kt_closure_test" || env.POSTGRES_DB !== database) return null;
    return { database, role };
  } catch { return null; }
}

/** Explicitly bind the audit-specific runner name to the real PostgreSQL
 * connection before any mutation; never accept a generic test-looking name. */
export async function requireDisposableAuditDatabase(db: Pick<PrismaClient, "$queryRaw">, suite: DisposableAuditSuite) {
  const expected = disposableAuditDatabaseIdentity(suite);
  if (!expected) throw new Error("Exact disposable PostgreSQL audit database required; never run against customer money.");
  const rows = await db.$queryRaw<Array<{ database: string; role: string }>>`SELECT current_database() AS database, current_user AS role`;
  if (rows[0]?.database !== expected.database || rows[0]?.role !== expected.role) throw new Error("Disposable audit database identity did not match the configured connection.");
}
