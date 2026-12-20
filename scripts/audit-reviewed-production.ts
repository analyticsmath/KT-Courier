import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "../lib/db/prisma";
import { evaluateDispatchComplianceEvidence } from "../lib/services/vehicle-compliance.service";
import {
  AUDIT_RECEIPT_SCHEMA_VERSION,
  ALLOWED_OPERATIONAL_PROCESSOR_JOBS,
  ALLOWED_SYSTEM_SETTING_RUNTIME_KEY_PATTERN,
  REQUIRED_PROTECTED_AUDIT_TABLES,
  REVIEWED_EMPTY_TABLE_MIGRATION,
  matchesReviewedEmptyTableMigration,
  computeAuditReceiptDigest,
  computeProtectedSnapshotDigest,
  evaluateAuditComparison,
  hashAuditHost,
  verifyAuditReceipt,
} from "../services/release-authority/src/audit-receipt.mjs";

export { REQUIRED_PROTECTED_AUDIT_TABLES };

const VOLATILE_OR_EXCLUDED_TABLES = new Set(["_prisma_migrations", "Session", "VerificationToken"]);
const AUDIT_CHUNK_SIZE = 500;
const TABLE_IDENT_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DEFAULT_AUDIT_TRANSACTION_TIMEOUT_MS = 180_000;
const MIN_AUDIT_TRANSACTION_TIMEOUT_MS = 60_000;
const MAX_AUDIT_TRANSACTION_TIMEOUT_MS = 900_000;

export function resolveAuditTransactionTimeout(value?: string | number): number {
  if (value === undefined) return DEFAULT_AUDIT_TRANSACTION_TIMEOUT_MS;
  const timeoutMs = typeof value === "number" ? value : Number(value);
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < MIN_AUDIT_TRANSACTION_TIMEOUT_MS ||
    timeoutMs > MAX_AUDIT_TRANSACTION_TIMEOUT_MS
  ) {
    throw new Error(
      `AUDIT_TRANSACTION_TIMEOUT_INVALID: timeout must be an integer from ${MIN_AUDIT_TRANSACTION_TIMEOUT_MS} to ${MAX_AUDIT_TRANSACTION_TIMEOUT_MS} milliseconds.`,
    );
  }
  return timeoutMs;
}

export type TableAuditSummary = Readonly<{
  count: number;
  hash: string;
}>;

type ReviewedMigrationWindow = {
  baselineMigrationCount: number;
  baselineLatestMigration: string | null;
  baselineDbObservedAt: string | null;
  candidateMigrationCount: number;
  candidateLatestMigration: string | null;
  candidateDbObservedAt: string | null;
};

/** Evidence is read from the actual applied-migration journal, not inferred
 * from the presence of a model in source. No rows or migration state are written.
 */
export async function captureReviewedEmptyTableMigration(
  query: SqlQueryFn, before: Record<string, TableAuditSummary>, after: Record<string, TableAuditSummary>,
  window: ReviewedMigrationWindow, releaseSha?: string,
) {
  const migration = REVIEWED_EMPTY_TABLE_MIGRATION;
  if (!releaseSha || Object.hasOwn(before, migration.table) || after[migration.table]?.count !== 0 ||
      window.baselineLatestMigration !== migration.previous || window.candidateLatestMigration !== migration.name ||
      window.candidateMigrationCount !== window.baselineMigrationCount + 1) return null;
  let rows: Array<{ checksum: string; finishedAt: string }>;
  try {
    rows = await query<{ checksum: string; finishedAt: string }>(
      `SELECT checksum, finished_at::timestamptz::text AS "finishedAt"
       FROM "public"."_prisma_migrations"
       WHERE migration_name = $1 AND finished_at IS NOT NULL
         AND rolled_back_at IS NULL AND applied_steps_count > 0`, [migration.name],
    );
  } catch {
    return null; // Missing permissions/journal evidence cannot authorize additions.
  }
  if (rows.length !== 1) return null;
  const proof = {
    releaseSha, table: migration.table, migrationName: migration.name,
    checksum: rows[0].checksum, finishedAt: rows[0].finishedAt,
    baselineDigest: computeProtectedSnapshotDigest(before),
    candidateDigest: computeProtectedSnapshotDigest(after),
  };
  return matchesReviewedEmptyTableMigration(proof, before, after, window, releaseSha) ? proof : null;
}

export type PrivilegeCheckInput = Readonly<{
  role: string;
  transactionReadOnly: string;
  rolsuper: boolean;
  rolbypassrls: boolean;
  writableTables: readonly string[];
  schemaCreatePrivilege?: boolean;
  missingRequiredTables?: readonly string[];
}>;

export function evaluatePostgreSqlLeastPrivilege(input: PrivilegeCheckInput): Readonly<{
  leastPrivilegeVerified: boolean;
  findings: readonly string[];
}> {
  const findings: string[] = [];
  if (input.transactionReadOnly !== "on") {
    findings.push("Transaction is not enforced read-only.");
  }
  if (input.rolsuper) {
    findings.push(`Role '${input.role}' has SUPERUSER privileges (SET TRANSACTION READ ONLY alone does not make this a least-privilege role).`);
  }
  if (input.rolbypassrls) {
    findings.push(`Role '${input.role}' has BYPASSRLS privileges.`);
  }
  if (input.schemaCreatePrivilege) {
    findings.push(`Role '${input.role}' holds CREATE privilege on schema public.`);
  }
  if (input.writableTables.length > 0) {
    findings.push(
      `Role '${input.role}' holds DML/TRUNCATE privileges on ${input.writableTables.length} audited table(s): ${input.writableTables.slice(0, 6).join(", ")}${input.writableTables.length > 6 ? "..." : ""}.`,
    );
  }
  if (input.missingRequiredTables && input.missingRequiredTables.length > 0) {
    findings.push(
      `Audited inventory is incomplete; missing ${input.missingRequiredTables.length} required table(s): ${input.missingRequiredTables.slice(0, 6).join(", ")}${input.missingRequiredTables.length > 6 ? "..." : ""}.`,
    );
  }
  return Object.freeze({
    leastPrivilegeVerified: findings.length === 0,
    findings: Object.freeze(findings),
  });
}

export function resolveDiscoverableProtectedTables(discoveredPublicTables: readonly string[]): string[] {
  const discoveredSet = new Set(discoveredPublicTables.filter((name) => TABLE_IDENT_REGEX.test(name)));
  const selected = new Set<string>();
  for (const required of REQUIRED_PROTECTED_AUDIT_TABLES) {
    if (discoveredSet.has(required)) {
      selected.add(required);
    }
  }
  for (const table of discoveredSet) {
    if (VOLATILE_OR_EXCLUDED_TABLES.has(table)) continue;
    if (
      /^(User|Store|Address|Order|Payment|Marketplace|Cash|Driver|PrivateMedia|StoreEarning|DriverEarning|Withdrawal|Commission|Ledger|Wallet|Catalog|Storefront|Retention|Legal|CompanyProfile|Delivery|Notification|Paystack|OperationalProcessorRun|SystemSetting)/.test(
        table,
      )
    ) {
      selected.add(table);
    }
  }
  return [...selected].sort();
}

export function buildAuditReceiptDigest(input: {
  at: string;
  releaseSha: string | null;
  migrationCount: number | null;
  latestMigration: string | null;
  protected: Record<string, TableAuditSummary>;
}): string {
  const orderedTables = Object.keys(input.protected)
    .sort()
    .map((key) => [key, input.protected[key].count, input.protected[key].hash]);
  return createHash("sha256")
    .update(
      JSON.stringify({
        at: input.at,
        releaseSha: input.releaseSha,
        migrationCount: input.migrationCount,
        latestMigration: input.latestMigration,
        tables: orderedTables,
      }),
    )
    .digest("hex");
}

export function sanitizeAuditOutputForConsole<T extends Record<string, unknown>>(report: T): Record<string, unknown> {
  const clone: Record<string, unknown> = { ...report };
  delete clone.storesRestricted;
  delete clone.stores;
  delete clone.storeCollectionReadiness;
  return clone;
}

export type AuditDiffSnapshot = Readonly<{
  releaseSha?: string | null;
  migrationCount?: number | null;
  latestMigration?: string | null;
  protected: Record<string, TableAuditSummary>;
}>;

export function compareProtectedRowAudits(
  before: AuditDiffSnapshot | null | undefined,
  after: AuditDiffSnapshot,
): Readonly<{
  unchanged: boolean;
  changedTables: readonly string[];
  addedTables: readonly string[];
  removedTables: readonly string[];
  commerceActivityDetected: boolean;
  limitations: readonly string[];
}> {
  const evaluation = evaluateAuditComparison(before?.protected ?? null, after.protected);
  return Object.freeze({
    unchanged: evaluation.unchanged,
    changedTables: Object.freeze([...evaluation.changedTables]),
    addedTables: Object.freeze([...evaluation.addedTables]),
    removedTables: Object.freeze([...evaluation.removedTables]),
    commerceActivityDetected: evaluation.commerceActivityDetected,
    limitations: Object.freeze([...evaluation.limitations]),
  });
}

type SqlQueryFn = <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<T[]>;

export async function computeDeterministicBoundedTableHashWithQuery(
  query: SqlQueryFn,
  tableName: string,
  hasIdColumn: boolean,
  createdBefore?: string,
): Promise<TableAuditSummary> {
  const quotedTable = `"public"."${tableName.replace(/"/g, "\"\"")}"`;
  const hasher = createHash("sha256");
  let firstRow = true;
  let count = 0;

  if (createdBefore !== undefined && !hasIdColumn) throw new Error("AUDIT_PARTITION_REQUIRES_ID");
  if (hasIdColumn) {
    let lastId: string | null = null;
    while (true) {
      const batch: Array<{ id: string; row_json: string }> =
        lastId === null
          ? createdBefore !== undefined
            ? await query<{ id: string; row_json: string }>(
                `SELECT "id"::text AS id, to_jsonb(t)::text AS row_json FROM ${quotedTable} t WHERE "createdAt" < ($1::timestamptz AT TIME ZONE 'UTC') ORDER BY "id" ASC LIMIT $2`,
                [createdBefore, AUDIT_CHUNK_SIZE],
              )
            : await query<{ id: string; row_json: string }>(
              `SELECT "id"::text AS id, to_jsonb(t)::text AS row_json FROM ${quotedTable} t ORDER BY "id" ASC LIMIT $1`,
              [AUDIT_CHUNK_SIZE],
            )
          : createdBefore !== undefined
            ? await query<{ id: string; row_json: string }>(
                `SELECT "id"::text AS id, to_jsonb(t)::text AS row_json FROM ${quotedTable} t WHERE "createdAt" < ($1::timestamptz AT TIME ZONE 'UTC') AND "id"::text > $2 ORDER BY "id" ASC LIMIT $3`,
                [createdBefore, lastId, AUDIT_CHUNK_SIZE],
              )
            : await query<{ id: string; row_json: string }>(
              `SELECT "id"::text AS id, to_jsonb(t)::text AS row_json FROM ${quotedTable} t WHERE "id"::text > $1 ORDER BY "id" ASC LIMIT $2`,
              [lastId, AUDIT_CHUNK_SIZE],
            );
      if (batch.length === 0) break;
      count += batch.length;
      for (const row of batch) {
        if (!firstRow) hasher.update("\n");
        hasher.update(row.row_json, "utf8");
        firstRow = false;
        lastId = row.id;
      }
      if (batch.length < AUDIT_CHUNK_SIZE) break;
    }
  } else {
    let offset = 0;
    while (true) {
      const batch: Array<{ row_json: string }> = await query<{ row_json: string }>(
        `SELECT to_jsonb(t)::text AS row_json FROM ${quotedTable} t ORDER BY to_jsonb(t)::text ASC LIMIT $1 OFFSET $2`,
        [AUDIT_CHUNK_SIZE, offset],
      );
      if (batch.length === 0) break;
      count += batch.length;
      for (const row of batch) {
        if (!firstRow) hasher.update("\n");
        hasher.update(row.row_json, "utf8");
        firstRow = false;
      }
      offset += batch.length;
      if (batch.length < AUDIT_CHUNK_SIZE) break;
    }
  }

  return {
    count,
    hash: hasher.digest("hex"),
  };
}

export type ReadOnlySqlExecutor = Readonly<{
  query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
}>;

export type ProtectedAuditReceipt = ReturnType<typeof verifyAuditReceipt>;

const ALLOWED_PROCESSOR_JOB_SET = new Set<string>(ALLOWED_OPERATIONAL_PROCESSOR_JOBS);

async function tableHasColumns(query: SqlQueryFn, tableName: string, requiredColumns: readonly string[]): Promise<boolean> {
  const rows = await query<{ column_name: string }>(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1`,
    [tableName],
  );
  const existing = new Set(rows.map((r) => r.column_name));
  return requiredColumns.every((col) => existing.has(col));
}

async function tableExistsInPublic(query: SqlQueryFn, tableName: string): Promise<boolean> {
  const rows = await query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = $1
     ) AS exists`,
    [tableName],
  );
  return rows[0]?.exists === true;
}

// Run in the same repeatable-read snapshot as the table hashes. Only counts,
// hashes and the target SHA are retained. No payment or user identifiers leave it.
async function captureIsolatedAcceptanceEvidence(
  query: SqlQueryFn,
  before: Record<string, TableAuditSummary>,
  after: Record<string, TableAuditSummary>,
  since: string,
  releaseSha: string,
  includeCart: boolean,
) {
  const history: Record<string, TableAuditSummary> = {};
  const appendOnly = ["LedgerJournal", "LedgerEntry", "PaymentReleaseProvenance", "PaystackSandboxVerification"];
  if (includeCart) appendOnly.push("MarketplaceCart");
  for (const name of appendOnly) {
    const partition = await computeDeterministicBoundedTableHashWithQuery(query, name, true, since);
    if (partition.count !== before[name].count || partition.hash !== before[name].hash) return null;
    history[name] = partition;
  }
  const journals = after.LedgerJournal.count - before.LedgerJournal.count;
  if (journals < 1 || journals > 100) return null;
  const accounts = await query<{ valid: boolean }>(`
    SELECT (count(*) = 2 AND count(DISTINCT a.code) = 2 AND bool_and(
      w."ownerType" = 'PLATFORM' AND w."ownerId" = 'platform-sandbox-acceptance'
      AND w.currency = 'ZAR' AND a.currency = 'ZAR' AND a.status = 'ACTIVE'
      AND a."currentBalance" = totals.amount AND
      ((a.code = 'PLATFORM-SANDBOX-ACCEPTANCE-CASH-CLEARING-ZAR' AND a.purpose = 'CASH_CLEARING'
        AND a.category = 'ASSET' AND a."debitTotal" = totals.amount AND a."creditTotal" = 0)
       OR (a.code = 'PLATFORM-SANDBOX-ACCEPTANCE-FUNDS-HELD-ZAR' AND a.purpose = 'HELD'
        AND a.category = 'LIABILITY' AND a."creditTotal" = totals.amount AND a."debitTotal" = 0))
    )) AS valid
    FROM "LedgerAccount" a JOIN "Wallet" w ON w.id = a."walletId"
    CROSS JOIN (SELECT sum(amount) AS amount FROM "PaymentReleaseProvenance"
      WHERE "providerEnvironment" = 'SANDBOX' AND "subjectNamespace" = 'platform-sandbox-acceptance') totals
    WHERE a."updatedAt" >= ($1::timestamptz AT TIME ZONE 'UTC')`,
    [since]);
  if (accounts[0]?.valid !== true) return null;

  const rows = await query<{
    paymentReference: string; attemptReference: string; ledgerJournalId: string;
    providerReference: string; paymentCreatedAt: Date; providerConfirmedAt: Date;
    releaseSha: string; deploymentId: string | null; resultDigest: string;
    draft: boolean; observedAt: string | null; draftDigest: string | null;
  }>(`
    SELECT s.reference AS "paymentReference", s."attemptReference", s."ledgerJournalId",
      s."providerReference", (s."createdAt" AT TIME ZONE 'UTC') AS "paymentCreatedAt", (s."verifiedAt" AT TIME ZONE 'UTC') AS "providerConfirmedAt",
      s."releaseSha", s."deploymentId", p."resultDigest",
      d.value->'evidence'->>'observedAt' AS "observedAt", d.value->>'provenanceDigest' AS "draftDigest",
      (d.value->>'verificationMode' = 'SERVER_VERIFIED' AND d.value->>'status' = 'DRAFT'
        AND d.value->>'authorId' = s."actorUserId" AND d.value->>'approverId' IS NULL
        AND d.value->>'approvedAt' IS NULL AND d.value->'evidence'->>'kind' = 'SANDBOX'
        AND d.value->'evidence'->>'key' = 'payment_integration_acceptance'
        AND d.value->'evidence'->>'provider' = 'PAYSTACK' AND d.value->'evidence'->>'amount' = '10.00'
        AND d.value->'evidence'->>'currency' = 'ZAR' AND d.value->'evidence'->>'releaseSha' = s."releaseSha"
        AND d."updatedAt" >= ($1::timestamptz AT TIME ZONE 'UTC')) AS draft
    FROM "PaystackSandboxVerification" s
    JOIN "LedgerJournal" j ON j.id = s."ledgerJournalId"
    JOIN "PaymentReleaseProvenance" p ON p."sandboxVerificationId" = s.id AND p."ledgerJournalId" = j.id
    LEFT JOIN "SystemSetting" d ON d.key = 'production_acceptance_live_paid_order_acceptance'
      AND d.value->'evidence'->>'paymentReference' = s.reference
    WHERE s."createdAt" >= ($1::timestamptz AT TIME ZONE 'UTC')
      AND j."createdAt" >= ($1::timestamptz AT TIME ZONE 'UTC')
      AND p."createdAt" >= ($1::timestamptz AT TIME ZONE 'UTC')
      AND s.status = 'SUCCEEDED' AND s."providerDomain" = 'test' AND s."verifiedAt" IS NOT NULL
      AND s."amountCents" = 1000 AND s.currency = 'ZAR' AND s."failureCode" IS NULL
      AND p."paymentReference" = s.reference AND p."attemptId" = s."attemptReference"
      AND p."providerReference" = s."providerReference" AND p."paymentId" IS NULL
      AND p."releaseSha" = s."releaseSha" AND p."deploymentId" IS NOT DISTINCT FROM s."deploymentId"
      AND p."paymentCreatedAt" = s."createdAt" AND p."providerConfirmedAt" = s."verifiedAt"
      AND p."subjectType" = 'SANDBOX_ACCEPTANCE' AND p."subjectNamespace" = 'platform-sandbox-acceptance'
      AND p.provider = 'PAYSTACK' AND p."providerEnvironment" = 'SANDBOX' AND p.amount = 10 AND p.currency = 'ZAR'
      AND j.type = 'EXTERNAL_PAYMENT_RECEIPT' AND j."reversalOfJournalId" IS NULL
      AND j."totalDebits" = 10 AND j."totalCredits" = 10 AND j.currency = 'ZAR'
      AND j.metadata->>'sandboxAcceptance' = 'true' AND j.metadata->>'providerDomain' = 'test'
      AND j.metadata->>'paymentReference' = s.reference AND j.metadata->>'releaseSha' = s."releaseSha"
      AND (SELECT count(*) = 2 AND count(DISTINCT e.direction) = 2 AND bool_and(
        e.amount = 10 AND e."createdAt" >= ($1::timestamptz AT TIME ZONE 'UTC')
        AND a."updatedAt" >= ($1::timestamptz AT TIME ZONE 'UTC') AND
        ((e.direction = 'DEBIT' AND a.code = 'PLATFORM-SANDBOX-ACCEPTANCE-CASH-CLEARING-ZAR'
           AND e."lineCode" = 'SANDBOX_PAYSTACK_CASH_CLEARING')
        OR (e.direction = 'CREDIT' AND a.code = 'PLATFORM-SANDBOX-ACCEPTANCE-FUNDS-HELD-ZAR'
           AND e."lineCode" = 'SANDBOX_PAYSTACK_FUNDS_HELD')))
        FROM "LedgerEntry" e JOIN "LedgerAccount" a ON a.id = e."accountId" WHERE e."journalId" = j.id)
    LIMIT 101`, [since]);
  if (rows.length !== journals) return null;
  const { computeSandboxProvenanceDigest } = await import("../lib/payments/sandbox-acceptance.service");
  let matchingDrafts = 0;
  for (const row of rows) {
    if (computeSandboxProvenanceDigest({
      ...row, provider: "PAYSTACK", providerEnvironment: "SANDBOX", subjectType: "SANDBOX_ACCEPTANCE",
      subjectNamespace: "platform-sandbox-acceptance", amount: "10.00", currency: "ZAR",
    }) !== row.resultDigest) return null;
    if (row.draft && row.releaseSha === releaseSha && row.observedAt === new Date(row.providerConfirmedAt).toISOString()
      && row.draftDigest === createHash("sha256").update(`${releaseSha}:${row.paymentReference}:${row.observedAt}`).digest("hex")) {
      matchingDrafts++;
    }
  }
  if (matchingDrafts !== 1) return null;
  return { mode: "VERIFIED_SANDBOX_DRAFT", releaseSha, history, verifiedJournals: journals,
    baselineDigest: computeProtectedSnapshotDigest(before), candidateDigest: computeProtectedSnapshotDigest(after) };
}

export async function captureBoundedOperationalEvidence(
  query: SqlQueryFn,
  changedTables: readonly string[],
  baselineProtected: Record<string, TableAuditSummary>,
  candidateProtected: Record<string, TableAuditSummary>,
  sinceIso: string,
  releaseSha?: string,
): Promise<Record<string, unknown> | null> {
  const targets = ["OperationalProcessorRun", "SystemSetting", "PaymentReconciliationCase", "NotificationEventIntent", "NotificationInboxItem", "MarketplaceCart"];
  const changedTargets = targets.filter((t) => changedTables.includes(t));
  if (changedTargets.length === 0) return null;

  const evidence: Record<string, unknown> = {};

  for (const table of changedTargets) {
    const beforeCount = baselineProtected[table]?.count ?? 0;
    const afterCount = candidateProtected[table]?.count ?? 0;
    const delta = afterCount - beforeCount;

    if (table === "OperationalProcessorRun") {
      if (!(await tableHasColumns(query, table, ["id", "jobName", "status", "startedAt", "updatedAt", "createdAt"]))) {
        evidence[table] = { schemaAvailable: false };
        continue;
      }
      const rows = await query<{ jobName: string }>(
        `SELECT DISTINCT "jobName"
         FROM (
           (SELECT "id", "jobName" FROM "public"."OperationalProcessorRun" ORDER BY "createdAt" DESC, "id" DESC LIMIT $1)
           UNION
           (SELECT "id", "jobName" FROM "public"."OperationalProcessorRun" WHERE "startedAt" >= $2::timestamptz OR "updatedAt" >= $2::timestamptz)
         ) s
         ORDER BY "jobName" ASC`,
        [Math.max(delta, 1), sinceIso],
      );
      const observedJobs = rows.map((r) => r.jobName);
      const disallowedJobs = observedJobs.filter((j) => !ALLOWED_PROCESSOR_JOB_SET.has(j));
      evidence[table] = {
        schemaAvailable: true,
        countDelta: delta,
        observedJobs,
        disallowedJobs,
      };
    } else if (table === "SystemSetting") {
      if (!(await tableHasColumns(query, table, ["id", "key", "updatedAt"]))) {
        evidence[table] = { schemaAvailable: false };
        continue;
      }
      let rows = await query<{ key: string }>(
        `SELECT "key" FROM "public"."SystemSetting" WHERE "updatedAt" >= $1::timestamptz ORDER BY "key" ASC`,
        [sinceIso],
      );
      if (rows.length === 0) {
        rows = await query<{ key: string }>(
          `SELECT "key" FROM "public"."SystemSetting" WHERE "updatedAt" >= ($1::timestamptz - interval '2 seconds') ORDER BY "key" ASC`,
          [sinceIso],
        );
      }
      const keys = rows.map((r) => r.key);
      const touchedKeys = keys.filter((k) => ALLOWED_SYSTEM_SETTING_RUNTIME_KEY_PATTERN.test(k));
      const disallowedKeys = keys.filter((k) => !ALLOWED_SYSTEM_SETTING_RUNTIME_KEY_PATTERN.test(k));
      evidence[table] = {
        schemaAvailable: true,
        countDelta: delta,
        touchedKeys,
        disallowedKeys,
      };
    } else if (table === "PaymentReconciliationCase") {
      if (!(await tableHasColumns(query, table, ["id", "status", "reason", "observationCount", "resolvedAt", "resolutionCode", "updatedAt", "createdAt"]))) {
        evidence[table] = { schemaAvailable: false };
        continue;
      }
      const rows = await query<{
        touched_count: number;
        disallowed_count: number;
        all_open: boolean;
        all_obs_bumps: boolean;
      }>(
        `SELECT
           count(*)::int AS touched_count,
           count(*) FILTER (
             WHERE status::text <> 'OPEN'
                OR "resolvedAt" IS NOT NULL
                OR "resolutionCode" IS NOT NULL
                OR "observationCount" <= 1
                OR reason::text <> 'STALE_PROCESSING_ATTEMPT'
           )::int AS disallowed_count,
           COALESCE(bool_and(status::text = 'OPEN' AND "resolvedAt" IS NULL AND "resolutionCode" IS NULL), false) AS all_open,
           COALESCE(bool_and("observationCount" > 1 AND reason::text = 'STALE_PROCESSING_ATTEMPT'), false) AS all_obs_bumps
         FROM "public"."PaymentReconciliationCase"
         WHERE "updatedAt" >= ($1::timestamptz - interval '2 seconds') OR "createdAt" >= ($1::timestamptz - interval '2 seconds')`,
        [sinceIso],
      );
      const row = rows[0];
      evidence[table] = {
        schemaAvailable: true,
        mode: "OPEN_CASE_REOBSERVATION_ONLY",
        countDelta: delta,
        touchedCount: row?.touched_count ?? 0,
        disallowedCount: row?.disallowed_count ?? 0,
        allRemainOpen: Boolean(row?.all_open),
        allObservationBumpsOnly: Boolean(row?.all_obs_bumps),
      };
    } else if (table === "NotificationEventIntent") {
      if (!(await tableHasColumns(query, table, ["id", "sourceAuthority", "eventType", "createdAt"]))) {
        evidence[table] = { schemaAvailable: false };
        continue;
      }
      if (delta <= 0) {
        evidence[table] = {
          schemaAvailable: true,
          countDelta: delta,
          verifiedNewRowsCount: 0,
          disallowedNewRowsCount: 1,
          allowedCategories: [],
        };
        continue;
      }
      const groups = await query<{
        sourceAuthority: string;
        eventType: string;
        count: number;
        out_of_window_count: number;
      }>(
        `SELECT
           "sourceAuthority"::text AS "sourceAuthority",
           "eventType",
           count(*)::int AS count,
           count(*) FILTER (WHERE "createdAt" < ($2::timestamptz - interval '60 seconds'))::int AS out_of_window_count
         FROM (
           SELECT "sourceAuthority", "eventType", "createdAt"
           FROM "public"."NotificationEventIntent"
           ORDER BY "createdAt" DESC, "id" DESC
           LIMIT $1
         ) latest_rows
         GROUP BY 1, 2
         ORDER BY 1, 2`,
        [delta, sinceIso],
      );
      const afterCheck = await query<{ bad_after: number }>(
        `SELECT count(*)::int AS bad_after
         FROM "public"."NotificationEventIntent"
         WHERE "createdAt" >= $1::timestamptz
           AND NOT ("sourceAuthority"::text = 'ADMIN_ALERT' AND "eventType" = 'UNASSIGNED_ORDER_ESCALATED')`,
        [sinceIso],
      );
      const allowedCategories = groups
        .filter((g) => g.sourceAuthority === "ADMIN_ALERT" && g.eventType === "UNASSIGNED_ORDER_ESCALATED")
        .map((g) => ({ sourceAuthority: g.sourceAuthority, eventType: g.eventType, count: g.count }));
      const disallowedLatest = groups
        .filter((g) => !(g.sourceAuthority === "ADMIN_ALERT" && g.eventType === "UNASSIGNED_ORDER_ESCALATED"))
        .reduce((acc, g) => acc + g.count, 0);
      const staleLatest = groups.reduce((acc, g) => acc + g.out_of_window_count, 0);
      const verifiedNewRowsCount = staleLatest === 0 ? allowedCategories.reduce((acc, c) => acc + c.count, 0) : 0;
      evidence[table] = {
        schemaAvailable: true,
        countDelta: delta,
        verifiedNewRowsCount,
        disallowedNewRowsCount: disallowedLatest + staleLatest + (afterCheck[0]?.bad_after ?? 0),
        allowedCategories,
      };
    } else if (table === "NotificationInboxItem") {
      if (!(await tableHasColumns(query, table, ["id", "publicReference", "messageId", "ownerUserId", "title", "body", "actionRoute", "state", "readAt", "archivedAt", "expiresAt", "createdAt"])) ||
          !(await tableHasColumns(query, "NotificationEventIntent", ["id", "sourceAuthority", "eventType", "operationId", "safePayload", "createdAt"])) ||
          !(await tableHasColumns(query, "User", ["id", "role", "status"]))) {
        evidence[table] = { schemaAvailable: false };
        continue;
      }
      // Use the same complete row hashes as the baseline for every historical
      // row, rather than trusting only timestamps or a positive count delta.
      const existingInbox = await computeDeterministicBoundedTableHashWithQuery(query, table, true, sinceIso);
      const existingIntents = await computeDeterministicBoundedTableHashWithQuery(query, "NotificationEventIntent", true, sinceIso);
      const [rows] = await query<{ verified: number; disallowed: number }>(
        `SELECT count(*) FILTER (WHERE verified IS TRUE)::int AS verified,
                count(*) FILTER (WHERE verified IS NOT TRUE)::int AS disallowed
         FROM (
           SELECT (e.id IS NOT NULL AND u.id IS NOT NULL
             AND u.role::text IN ('ADMIN', 'SUPER_ADMIN') AND u.status::text = 'ACTIVE'
             AND e."sourceAuthority" = 'ADMIN_ALERT' AND e."eventType" = 'UNASSIGNED_ORDER_ESCALATED'
             AND e."createdAt" >= ($1::timestamptz AT TIME ZONE 'UTC')
             AND e."createdAt" <= i."createdAt"
             AND i."messageId" = 'admin-inbox:' || e."operationId" || ':' || i."ownerUserId"
             AND i."publicReference" = 'ninbox_' || left(encode(sha256(convert_to(i."messageId", 'UTF8')), 'hex'), 24)
             AND i.title = e."safePayload"->>'title' AND i.body = e."safePayload"->>'summary'
             AND i."actionRoute" = '/admin/dispatch' AND e."safePayload"->>'adminPath' = '/admin/dispatch'
             AND i.state = 'UNREAD' AND i."readAt" IS NULL AND i."archivedAt" IS NULL AND i."expiresAt" IS NULL
           ) AS verified
           FROM "public"."NotificationInboxItem" i
           LEFT JOIN "public"."User" u ON u.id = i."ownerUserId"
           LEFT JOIN "public"."NotificationEventIntent" e
             ON e."operationId" = substring(i."messageId" FROM 13 FOR greatest(length(i."messageId") - 13 - length(i."ownerUserId"), 0))
           WHERE i."createdAt" >= ($1::timestamptz AT TIME ZONE 'UTC')
         ) new_inbox`,
        [sinceIso],
      );
      evidence[table] = {
        schemaAvailable: true,
        mode: "APPEND_ONLY_ESCALATION_ADMIN_INBOX",
        countDelta: delta,
        existingInbox,
        existingIntents,
        verifiedNewRowsCount: rows?.verified ?? 0,
        disallowedNewRowsCount: rows?.disallowed ?? 0,
      };
    } else if (table === "MarketplaceCart") {
      const hasCartCols = await tableHasColumns(query, table, [
        "id",
        "ownerType",
        "status",
        "customerUserId",
        "convertedCheckoutId",
        "mergedIntoCartId",
        "appliedPromotionCodeId",
        "version",
        "createdAt",
        "updatedAt",
      ]);
      const hasGroupTable = await tableExistsInPublic(query, "MarketplaceCartStoreGroup");
      const hasLineTable = await tableExistsInPublic(query, "MarketplaceCartLine");
      const hasOpTable = await tableExistsInPublic(query, "MarketplaceCartOperation");
      if (!hasCartCols || !hasGroupTable || !hasLineTable || !hasOpTable) {
        evidence[table] = { schemaAvailable: false };
        continue;
      }
      if (delta <= 0) {
        evidence[table] = {
          schemaAvailable: true,
          countDelta: delta,
          verifiedEmptyGuestCartsCount: 0,
          disallowedTouchedRowsCount: 1,
          allOwnerTypeGuest: false,
          allStatusActive: false,
          allCustomerUserIdNull: false,
          allUnconvertedAndUnmerged: false,
          allZeroItemsAndGroups: false,
        };
        continue;
      }
      const stats = await query<{
        verified_latest_count: number;
        disallowed_touched_count: number;
        all_guest: boolean;
        all_active: boolean;
        all_cust_null: boolean;
        all_unconv_unmerged: boolean;
        all_zero_items: boolean;
      }>(
        `WITH inspected AS (
           (SELECT id, "ownerType"::text AS owner_type, status::text AS status, "customerUserId",
                   "convertedCheckoutId", "mergedIntoCartId", "appliedPromotionCodeId", version, "createdAt", true AS in_latest
            FROM "public"."MarketplaceCart"
            ORDER BY "createdAt" DESC, "id" DESC
            LIMIT $1)
           UNION ALL
           (SELECT id, "ownerType"::text AS owner_type, status::text AS status, "customerUserId",
                   "convertedCheckoutId", "mergedIntoCartId", "appliedPromotionCodeId", version, "createdAt", false AS in_latest
            FROM "public"."MarketplaceCart"
            WHERE "createdAt" >= $2::timestamptz OR "updatedAt" >= $2::timestamptz)
         ),
         checked AS (
           SELECT
             in_latest,
             (owner_type = 'GUEST') AS is_guest,
             (status = 'ACTIVE') AS is_active,
             ("customerUserId" IS NULL) AS is_cust_null,
             ("convertedCheckoutId" IS NULL AND "mergedIntoCartId" IS NULL AND "appliedPromotionCodeId" IS NULL AND version = 1) AS is_unconv,
             (NOT EXISTS (SELECT 1 FROM "public"."MarketplaceCartStoreGroup" g WHERE g."cartId" = inspected.id)
              AND NOT EXISTS (
                SELECT 1 FROM "public"."MarketplaceCartLine" l
                WHERE l."cartId" = inspected.id
              )
              AND NOT EXISTS (SELECT 1 FROM "public"."MarketplaceCartOperation" o WHERE o."cartId" = inspected.id)) AS is_empty_children,
             (NOT in_latest OR "createdAt" >= ($2::timestamptz - interval '60 seconds')) AS in_window
           FROM inspected
         )
         SELECT
           count(*) FILTER (WHERE in_latest AND is_guest AND is_active AND is_cust_null AND is_unconv AND is_empty_children AND in_window)::int AS verified_latest_count,
           count(*) FILTER (WHERE NOT (is_guest AND is_active AND is_cust_null AND is_unconv AND is_empty_children AND in_window))::int AS disallowed_touched_count,
           COALESCE(bool_and(is_guest), false) AS all_guest,
           COALESCE(bool_and(is_active), false) AS all_active,
           COALESCE(bool_and(is_cust_null), false) AS all_cust_null,
           COALESCE(bool_and(is_unconv), false) AS all_unconv_unmerged,
           COALESCE(bool_and(is_empty_children), false) AS all_zero_items
         FROM checked`,
        [delta, sinceIso],
      );
      const row = stats[0];
      evidence[table] = {
        schemaAvailable: true,
        countDelta: delta,
        verifiedEmptyGuestCartsCount: row?.verified_latest_count ?? 0,
        disallowedTouchedRowsCount: row?.disallowed_touched_count ?? 0,
        allOwnerTypeGuest: Boolean(row?.all_guest),
        allStatusActive: Boolean(row?.all_active),
        allCustomerUserIdNull: Boolean(row?.all_cust_null),
        allUnconvertedAndUnmerged: Boolean(row?.all_unconv_unmerged),
        allZeroItemsAndGroups: Boolean(row?.all_zero_items),
      };
    }
  }

  const settings = evidence.SystemSetting as { disallowedKeys?: string[] } | undefined;
  if (releaseSha && settings?.disallowedKeys?.length === 1 &&
      settings.disallowedKeys[0] === "production_acceptance_live_paid_order_acceptance" &&
      ["LedgerAccount", "LedgerJournal", "LedgerEntry", "PaymentReleaseProvenance", "PaystackSandboxVerification"]
        .every(table => changedTables.includes(table))) {
    const proof = await captureIsolatedAcceptanceEvidence(
      query, baselineProtected, candidateProtected, sinceIso, releaseSha, changedTables.includes("MarketplaceCart"),
    );
    if (proof) evidence.sandboxWindow = proof;
  }
  return Object.keys(evidence).length > 0 ? evidence : null;
}

async function runCoreReadOnlyIntrospection(
  query: SqlQueryFn,
  options?: {
    asRole?: string;
    releaseSha?: string;
    baseline?: {
      observedAt: string;
      dbObservedAt?: string | null;
      protectedRows: Record<string, TableAuditSummary>;
      migrationCount?: number;
      latestMigration?: string | null;
    } | null;
  },
) {
  await query("SET TRANSACTION READ ONLY");
  // Prisma timestamps are stored in UTC; keep all audit window comparisons consistent.
  await query("SET LOCAL TIME ZONE 'UTC'");
  await query("SET LOCAL statement_timeout = '5000ms'");
  if (options?.asRole) {
    if (!TABLE_IDENT_REGEX.test(options.asRole)) {
      throw new Error("Invalid PostgreSQL audit role identifier.");
    }
    await query(`SET LOCAL ROLE "${options.asRole}"`);
  }

  const identity = await query<{
    database: string;
    role: string;
    transactionReadOnly: string;
    rolsuper: boolean;
    rolbypassrls: boolean;
    schemaCreatePrivilege: boolean;
    dbObservedAt: string;
  }>(
    `SELECT
       current_database() AS database,
       current_user AS role,
       current_setting('transaction_read_only') AS "transactionReadOnly",
       COALESCE(r.rolsuper, false) AS rolsuper,
       COALESCE(r.rolbypassrls, false) AS rolbypassrls,
       has_schema_privilege(current_user, 'public', 'CREATE') AS "schemaCreatePrivilege",
       clock_timestamp()::timestamptz::text AS "dbObservedAt"
     FROM pg_roles r
     WHERE r.rolname = current_user`,
  );
  const dbIdentity = identity[0];

  const tableRows = await query<{ table_name: string }>(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
     ORDER BY table_name ASC`,
  );
  const discoveredTables = resolveDiscoverableProtectedTables(tableRows.map((r) => r.table_name));
  const discoveredSet = new Set(discoveredTables);
  const missingRequiredTables = REQUIRED_PROTECTED_AUDIT_TABLES.filter((table) => !discoveredSet.has(table));

  const idColRows = await query<{ table_name: string }>(
    `SELECT table_name
     FROM information_schema.columns
     WHERE table_schema = 'public' AND column_name = 'id'`,
  );
  const tablesWithId = new Set(idColRows.map((r) => r.table_name));

  const writableTableRows = await query<{ table_name: string }>(
    `SELECT c.relname AS table_name
     FROM pg_catalog.pg_class c
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE CASE
       WHEN n.nspname = 'public' AND c.relkind IN ('r', 'p') THEN (
         has_table_privilege(current_user, c.oid, 'INSERT')
         OR has_table_privilege(current_user, c.oid, 'UPDATE')
         OR has_table_privilege(current_user, c.oid, 'DELETE')
         OR has_table_privilege(current_user, c.oid, 'TRUNCATE')
       )
       ELSE false
     END
     ORDER BY c.relname ASC`,
  );
  const writableAuditTables = writableTableRows
    .map((r) => r.table_name)
    .filter((t) => discoveredSet.has(t));

  const privilegeEval = evaluatePostgreSqlLeastPrivilege({
    role: dbIdentity?.role ?? "unknown",
    transactionReadOnly: dbIdentity?.transactionReadOnly ?? "off",
    rolsuper: Boolean(dbIdentity?.rolsuper),
    rolbypassrls: Boolean(dbIdentity?.rolbypassrls),
    writableTables: writableAuditTables,
    schemaCreatePrivilege: Boolean(dbIdentity?.schemaCreatePrivilege),
    missingRequiredTables,
  });

  let migrationCount = 0;
  let latestMigration: string | null = null;
  try {
    const migrations = await query<{ migration_name: string }>(
      `SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL ORDER BY migration_name ASC`,
    );
    migrationCount = migrations.length;
    latestMigration = migrations.at(-1)?.migration_name ?? null;
  } catch {
    migrationCount = 0;
    latestMigration = null;
  }

  const protectedRows: Record<string, TableAuditSummary> = {};
  for (const tableName of discoveredTables) {
    protectedRows[tableName] = await computeDeterministicBoundedTableHashWithQuery(
      query,
      tableName,
      tablesWithId.has(tableName),
    );
  }

  let boundedOperationalEvidence: Record<string, unknown> | null = null;
  if (options?.baseline) {
    const beforeMap = options.baseline.protectedRows;
    const changedTables = Object.keys(protectedRows)
      .filter((k) => {
        const b = beforeMap[k];
        const a = protectedRows[k];
        return Boolean(b && a && (b.count !== a.count || b.hash !== a.hash));
      })
      .sort();
    const sinceIso = options.baseline.dbObservedAt ?? options.baseline.observedAt;
    boundedOperationalEvidence = await captureBoundedOperationalEvidence(
      query,
      changedTables,
      beforeMap,
      protectedRows,
      sinceIso,
      options.releaseSha,
    );
    const additive = await captureReviewedEmptyTableMigration(query, beforeMap, protectedRows, {
      baselineMigrationCount: options.baseline.migrationCount ?? -1,
      baselineLatestMigration: options.baseline.latestMigration ?? null,
      baselineDbObservedAt: options.baseline.dbObservedAt ?? null,
      candidateMigrationCount: migrationCount,
      candidateLatestMigration: latestMigration,
      candidateDbObservedAt: dbIdentity?.dbObservedAt ?? null,
    }, options.releaseSha);
    if (additive) boundedOperationalEvidence = { ...boundedOperationalEvidence, reviewedAdditiveMigration: additive };
  }

  return {
    databaseMeta: {
      database: dbIdentity?.database ?? "unknown",
      role: dbIdentity?.role ?? "unknown",
      transactionReadOnly: dbIdentity?.transactionReadOnly === "on" ? ("on" as const) : ("off" as const),
      rolsuper: Boolean(dbIdentity?.rolsuper),
      rolbypassrls: Boolean(dbIdentity?.rolbypassrls),
      writableTables: writableAuditTables,
      schemaCreatePrivilege: Boolean(dbIdentity?.schemaCreatePrivilege),
      dbObservedAt: dbIdentity?.dbObservedAt ?? null,
      leastPrivilegeVerified: privilegeEval.leastPrivilegeVerified,
      privilegeFindings: [...privilegeEval.findings],
    },
    inventory: {
      requiredTablesCount: REQUIRED_PROTECTED_AUDIT_TABLES.length,
      auditedTablesCount: Object.keys(protectedRows).length,
      missingRequiredTables,
      inventoryComplete: missingRequiredTables.length === 0,
      migrationCount,
      latestMigration,
    },
    protectedRows,
    boundedOperationalEvidence,
  };
}

/**
 * Legacy-compatible read-only production audit helper. Uses explicit readOnlyDatabaseUrl
 * if supplied; otherwise falls back to application prisma ONLY for direct closure diagnostics
 * and local tests (never treated as standalone parity certification provenance).
 */
export async function reviewedProtectedRowAudit(options?: {
  includeRestrictedDetails?: boolean;
  env?: Record<string, string | undefined>;
  readOnlyDatabaseUrl?: string;
}) {
  const env = options?.env ?? process.env;
  const nowIso = new Date().toISOString();
  const releaseSha = (env.RAILWAY_GIT_COMMIT_SHA ?? env.VERCEL_GIT_COMMIT_SHA ?? "").trim() || null;

  const customUrl = options?.readOnlyDatabaseUrl?.trim();
  const dbClient = customUrl ? new PrismaClient({ datasourceUrl: customUrl }) : prisma;

  let databaseMeta: Record<string, unknown> = {};
  let driverReadiness: Record<string, unknown> = {};
  let activeStoreCount = 0;
  let readyStoreCount = 0;
  let migrationCount = 0;
  let latestMigration: string | null = null;
  let protectedRows: Record<string, TableAuditSummary> = {};
  let storesRestricted: Array<{ id: string; status: string; collectionAddressPresent: boolean; collectionAddressComplete: boolean }> = [];
  let policies: unknown = [];
  let company: unknown = [];
  let parcels: unknown = [];
  let services: unknown = [];
  let processorRuns: unknown = [];
  const pendingConfigurationCounts: Record<string, number> = {};
  let customerNotificationConfiguration: Record<string, unknown> = {};

  try {
    await dbClient.$transaction(
      async (tx) => {
        const core = await runCoreReadOnlyIntrospection(
          <T>(sql: string, params: unknown[] = []) => tx.$queryRawUnsafe<T[]>(sql, ...params),
        );
        databaseMeta = {
          database: core.databaseMeta.database,
          role: core.databaseMeta.role,
          transactionReadOnly: core.databaseMeta.transactionReadOnly,
          leastPrivilegeVerified: core.databaseMeta.leastPrivilegeVerified,
          privilegeFindings: core.databaseMeta.privilegeFindings,
        };
        migrationCount = core.inventory.migrationCount;
        latestMigration = core.inventory.latestMigration;
        protectedRows = core.protectedRows;

        const drivers = await tx.driverProfile.findMany({
          select: {
            status: true,
            availability: true,
            user: { select: { role: true, status: true } },
            serviceRegions: { select: { deliveryRegionId: true } },
            documents: { select: { documentType: true, status: true, expiresAt: true } },
            vehicles: {
              where: { status: "APPROVED", archivedAt: null },
              select: { id: true, documents: { select: { documentType: true, status: true, expiresAt: true } } },
            },
          },
        });
        const blockers: Record<string, number> = {};
        const profileStatuses: Record<string, number> = {};
        const availabilityStates: Record<string, number> = {};
        let readyBeforeCapacity = 0;
        for (const driver of drivers) {
          profileStatuses[driver.status] = (profileStatuses[driver.status] ?? 0) + 1;
          availabilityStates[driver.availability] = (availabilityStates[driver.availability] ?? 0) + 1;
          const compliance = evaluateDispatchComplianceEvidence({ driverDocuments: driver.documents, vehicles: driver.vehicles });
          const reasons = [...compliance.reasons];
          if (driver.status !== "ACTIVE") reasons.push("DRIVER_PROFILE_INACTIVE");
          if (driver.user.status !== "ACTIVE" || driver.user.role !== "DRIVER") reasons.push("DRIVER_USER_INACTIVE");
          if (driver.availability !== "AVAILABLE") reasons.push("DRIVER_UNAVAILABLE");
          if (!driver.serviceRegions.length) reasons.push("NO_SERVICE_REGIONS");
          if (!reasons.length) readyBeforeCapacity++;
          for (const reason of reasons) blockers[reason] = (blockers[reason] ?? 0) + 1;
        }
        driverReadiness = { profileCount: drivers.length, readyBeforeCapacity, profileStatuses, availabilityStates, blockers };

        const stores = await tx.store.findMany({
          where: { status: "ACTIVE" },
          select: {
            id: true,
            status: true,
            defaultPickupAddress: { select: { line1: true, city: true, province: true } },
            savedAddresses: { select: { type: true, isDefault: true, line1: true, city: true, province: true } },
          },
          orderBy: { id: "asc" },
        });

        activeStoreCount = stores.length;
        storesRestricted = stores.map((store) => {
          const pickup = store.defaultPickupAddress ?? store.savedAddresses.find((address) => address.type === "PICKUP" || address.isDefault);
          const collectionAddressPresent = Boolean(pickup);
          const collectionAddressComplete = Boolean(pickup?.line1 && pickup.city && pickup.province);
          if (collectionAddressComplete) readyStoreCount += 1;
          return {
            id: store.id,
            status: store.status,
            collectionAddressPresent,
            collectionAddressComplete,
          };
        });

        policies = await tx.legalDocumentVersion.findMany({
          select: { documentType: true, version: true, publicationStatus: true, contentHash: true, effectiveAt: true },
        });
        company = await tx.companyProfileVersion.findMany({ select: { versionNumber: true, status: true } });
        parcels = await tx.parcelProfileVersion.findMany({ select: { stableKey: true, versionNumber: true, status: true } });
        services = await tx.deliveryServiceDefinition.findMany({
          select: { stableKey: true, versionNumber: true, status: true, pricingPolicy: true },
        });
        processorRuns = await tx.operationalProcessorRun.findMany({
          select: { jobName: true, status: true, itemsCompleted: true, itemsRetried: true, startedAt: true },
          orderBy: { startedAt: "desc" },
          take: 12,
        });
        for (const name of [
          "CommissionPlan",
          "PaymentMethodPolicy",
          "StoreOrderOperationalPolicy",
          "SubscriptionPlanVersion",
          "NotificationEventRouteVersion",
          "NotificationTemplateVersion",
        ]) {
          const rows = await tx.$queryRawUnsafe<Array<{ count: number }>>(`SELECT count(*)::int AS count FROM "${name}"`);
          pendingConfigurationCounts[name] = rows[0].count;
        }
        customerNotificationConfiguration = {
          templates: await tx.notificationTemplateVersion.findMany({ select: { status: true, versionNumber: true } }),
          recipientPolicies: await tx.notificationRecipientPolicyVersion.findMany({ select: { key: true, status: true, versionNumber: true } }),
          routes: await tx.notificationEventRouteVersion.findMany({ select: { status: true, versionNumber: true, activatedAt: true } }),
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 60_000 },
    );
  } finally {
    if (customUrl) {
      await dbClient.$disconnect();
    }
  }

  const receiptDigest = buildAuditReceiptDigest({
    at: nowIso,
    releaseSha,
    migrationCount,
    latestMigration,
    protected: protectedRows,
  });

  return {
    schemaVersion: 2,
    event: "kt_reviewed_production_evidence",
    at: nowIso,
    readOnly: true,
    releaseSha,
    migrationCount,
    latestMigration,
    database: databaseMeta,
    driverReadiness,
    storeCollectionSummary: { activeStoreCount, readyStoreCount },
    ...(options?.includeRestrictedDetails ? { storesRestricted } : {}),
    protected: protectedRows,
    policies,
    company,
    parcels,
    services,
    processorRuns,
    pendingConfigurationCounts,
    customerNotificationConfiguration,
    receiptDigest,
  };
}

/**
 * Authoritative release-parity audit capture. Must receive EITHER a dedicated read-only
 * PostgreSQL URL (KT_AUDIT_READONLY_DATABASE_URL, strictly separate from writable DATABASE_URL)
 * OR an injected test SQL executor. Never falls back to app writable DATABASE_URL.
 */
export async function captureProtectedRowAuditReceipt(options: {
  releaseSha: string;
  receiptReference?: string;
  readOnlyDatabaseUrl?: string;
  executor?: ReadOnlySqlExecutor;
  asRole?: string;
  env?: Record<string, string | undefined>;
  classification?: "production" | "isolated_test";
  baselineReceipt?: ProtectedAuditReceipt | null;
  deployments: {
    vercelDeploymentId: string;
    webDeploymentId: string;
    operationsDeploymentId: string;
    queryDeploymentId: string;
    releaseAuthorityDeploymentId?: string;
  };
  auditorPrincipal: string;
  reviewerPrincipal?: string | null;
  documentedOperationalChanges?: readonly string[];
  documentedChangeReference?: string | null;
  documentedChangeReason?: string | null;
  ttlMinutes?: number;
  transactionTimeoutMs?: number;
  now?: Date;
}) {
  const env = options.env ?? process.env;
  const now = options.now ?? new Date();
  const transactionTimeoutMs = resolveAuditTransactionTimeout(options.transactionTimeoutMs);
  if (!/^[a-f0-9]{40}$/.test(options.releaseSha)) {
    throw new Error("AUDIT_RECEIPT_INVALID: 40-character releaseSha is required.");
  }

  let verifiedBaseline: ProtectedAuditReceipt | null = null;
  if (options.baselineReceipt) {
    verifiedBaseline = verifyAuditReceipt(options.baselineReceipt, {
      requireParityEligibility: false,
      enforceFreshness: false,
    });
  }

  let hostDigest = hashAuditHost("injected-executor");
  let core: Awaited<ReturnType<typeof runCoreReadOnlyIntrospection>>;
  const introspectionBaseline = verifiedBaseline
    ? {
        observedAt: verifiedBaseline.observedAt,
        dbObservedAt:
          typeof (verifiedBaseline.databaseIdentity as { dbObservedAt?: unknown })?.dbObservedAt === "string"
            ? ((verifiedBaseline.databaseIdentity as { dbObservedAt: string }).dbObservedAt)
            : null,
        protectedRows: verifiedBaseline.snapshots.candidateProtected,
        migrationCount: verifiedBaseline.inventory.migrationCount,
        latestMigration: verifiedBaseline.inventory.latestMigration,
      }
    : null;

  if (options.executor) {
    const exec = options.executor;
    await exec.query("BEGIN");
    try {
      core = await runCoreReadOnlyIntrospection(
        async <T>(sql: string, params: unknown[] = []) => (await exec.query(sql, params)).rows as T[],
        { asRole: options.asRole, baseline: introspectionBaseline, releaseSha: options.releaseSha },
      );
      await exec.query("COMMIT");
    } catch (error) {
      await exec.query("ROLLBACK").catch(() => {});
      throw error;
    }
  } else {
    const roUrl = (options.readOnlyDatabaseUrl ?? env.KT_AUDIT_READONLY_DATABASE_URL ?? "").trim();
    const appUrl = (env.DATABASE_URL ?? "").trim();
    if (!roUrl) {
      throw new Error("AUDIT_READONLY_URL_REQUIRED: Separate KT_AUDIT_READONLY_DATABASE_URL is required; refusing application DATABASE_URL.");
    }
    if (appUrl && roUrl === appUrl) {
      throw new Error("AUDIT_SEPARATE_CREDENTIAL_REQUIRED: Audit connection URL must be strictly distinct from application writable DATABASE_URL.");
    }
    let parsedHost = "unknown";
    try {
      parsedHost = new URL(roUrl).host;
    } catch {
      throw new Error("AUDIT_READONLY_URL_INVALID: Malformed read-only audit database URL.");
    }
    hostDigest = hashAuditHost(parsedHost);

    const roPrisma = new PrismaClient({ datasourceUrl: roUrl });
    try {
      core = await roPrisma.$transaction(
        async (tx) =>
          runCoreReadOnlyIntrospection(
            <T>(sql: string, params: unknown[] = []) => tx.$queryRawUnsafe<T[]>(sql, ...params),
            { asRole: options.asRole, baseline: introspectionBaseline, releaseSha: options.releaseSha },
          ),
        { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: transactionTimeoutMs },
      );
    } finally {
      await roPrisma.$disconnect();
    }
  }

  const resolvedClassification: "production" | "isolated_test" =
    options.classification ??
    (env.KT_DATABASE_CLASSIFICATION?.trim().toLowerCase() === "production" ? "production" : "isolated_test");
  const releaseAuthorityDeploymentId = options.deployments.releaseAuthorityDeploymentId?.trim() ?? "";
  if (resolvedClassification === "production" && !releaseAuthorityDeploymentId) {
    throw new Error("AUDIT_RELEASE_AUTHORITY_DEPLOYMENT_ID_REQUIRED: Production audit receipts must bind the Railway Release Authority deployment.");
  }
  if (
    resolvedClassification === "production" &&
    verifiedBaseline &&
    !verifiedBaseline.deployments.releaseAuthorityDeploymentId
  ) {
    throw new Error("AUDIT_BASELINE_DEPLOYMENT_UNBOUND: Production comparison requires a baseline bound to its Release Authority deployment.");
  }

  const observedAt = now.toISOString();
  const ttlMinutes = Math.max(5, Math.min(24 * 60, options.ttlMinutes ?? 180));
  const expiresAt = new Date(now.getTime() + ttlMinutes * 60_000).toISOString();
  const receiptReference =
    options.receiptReference?.trim() ||
    `audit-${options.releaseSha.slice(0, 8)}-${observedAt.replace(/[-:T.Z]/g, "").slice(0, 14)}`;

  const baselineProtected = verifiedBaseline ? verifiedBaseline.snapshots.candidateProtected : null;
  const documentedChangesAuthorized = Boolean(
    options.documentedChangeReference &&
      options.documentedChangeReason &&
      options.reviewerPrincipal &&
      options.reviewerPrincipal !== options.auditorPrincipal,
  );
  const comparison = evaluateAuditComparison(baselineProtected, core.protectedRows, {
    releaseSha: options.releaseSha,
    documentedOperationalChanges: options.documentedOperationalChanges ?? [],
    documentedChangeReference: options.documentedChangeReference ?? null,
    documentedChangeReason: options.documentedChangeReason ?? null,
    documentedChangesAuthorized,
    boundedOperationalEvidence: core.boundedOperationalEvidence ?? null,
    migrationWindow: {
      baselineMigrationCount: introspectionBaseline?.migrationCount,
      baselineLatestMigration: introspectionBaseline?.latestMigration,
      baselineDbObservedAt: introspectionBaseline?.dbObservedAt,
      candidateMigrationCount: core.inventory.migrationCount,
      candidateLatestMigration: core.inventory.latestMigration,
      candidateDbObservedAt: core.databaseMeta.dbObservedAt,
    },
  });

  const body = {
    schemaVersion: AUDIT_RECEIPT_SCHEMA_VERSION,
    receiptReference,
    releaseSha: options.releaseSha,
    baselineReference: verifiedBaseline ? verifiedBaseline.receiptReference : null,
    baselineSha: verifiedBaseline ? verifiedBaseline.releaseSha : null,
    baselineAt: verifiedBaseline ? verifiedBaseline.observedAt : null,
    observedAt,
    expiresAt,
    window: {
      captureMode: verifiedBaseline ? ("BEFORE_AND_AFTER_COMPARISON" as const) : ("BASELINE_CAPTURE_ONLY" as const),
      windowStart: verifiedBaseline ? verifiedBaseline.observedAt : observedAt,
      windowEnd: observedAt,
    },
    deployments: {
      vercelDeploymentId: options.deployments.vercelDeploymentId,
      webDeploymentId: options.deployments.webDeploymentId,
      operationsDeploymentId: options.deployments.operationsDeploymentId,
      queryDeploymentId: options.deployments.queryDeploymentId,
      ...(releaseAuthorityDeploymentId ? { releaseAuthorityDeploymentId } : {}),
    },
    databaseIdentity: {
      database: core.databaseMeta.database,
      role: core.databaseMeta.role,
      classification: resolvedClassification,
      hostDigest,
      transactionReadOnly: core.databaseMeta.transactionReadOnly,
      rolsuper: core.databaseMeta.rolsuper,
      rolbypassrls: core.databaseMeta.rolbypassrls,
      writableTables: core.databaseMeta.writableTables,
      leastPrivilegeVerified: core.databaseMeta.leastPrivilegeVerified,
      privilegeFindings: core.databaseMeta.privilegeFindings,
      ...(core.databaseMeta.dbObservedAt ? { dbObservedAt: core.databaseMeta.dbObservedAt } : {}),
    },
    inventory: {
      requiredTablesCount: core.inventory.requiredTablesCount,
      auditedTablesCount: core.inventory.auditedTablesCount,
      missingRequiredTables: core.inventory.missingRequiredTables,
      inventoryComplete: core.inventory.inventoryComplete,
      migrationCount: core.inventory.migrationCount,
      latestMigration: core.inventory.latestMigration,
      ...(introspectionBaseline ? {
        baselineMigrationCount: introspectionBaseline.migrationCount,
        baselineLatestMigration: introspectionBaseline.latestMigration,
        baselineDbObservedAt: introspectionBaseline.dbObservedAt,
      } : {}),
    },
    snapshots: {
      baselineDigest: verifiedBaseline ? verifiedBaseline.snapshots.candidateDigest : null,
      candidateDigest: computeProtectedSnapshotDigest(core.protectedRows),
      baselineProtected,
      candidateProtected: core.protectedRows,
    },
    comparison,
    provenance: {
      auditorPrincipal: options.auditorPrincipal,
      reviewerPrincipal: options.reviewerPrincipal ?? null,
      captureSource: "DEDICATED_READONLY_CLI" as const,
    },
  };

  return {
    ...body,
    receiptDigest: computeAuditReceiptDigest(body),
  };
}

function readCliFlag(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

if (/(?:^|[\\/])audit-reviewed-production\.ts$/.test(process.argv[1] ?? "") && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const captureMode = process.argv.includes("--capture-receipt");
  const outPath = readCliFlag("--out");

  if (captureMode) {
    const releaseSha = readCliFlag("--release-sha") ?? (process.env.RELEASE_SHA ?? "").trim();
    const baselinePath = readCliFlag("--baseline");
    const baselineReceipt = baselinePath
      ? (JSON.parse(readFileSync(baselinePath, "utf8")) as ProtectedAuditReceipt)
      : null;
    const roUrlEnvName = readCliFlag("--readonly-url-env") ?? "KT_AUDIT_READONLY_DATABASE_URL";
    const transactionTimeoutMs = resolveAuditTransactionTimeout(readCliFlag("--transaction-timeout-ms"));
    const documentedRaw = readCliFlag("--documented-changes");

    captureProtectedRowAuditReceipt({
      releaseSha,
      receiptReference: readCliFlag("--ref"),
      readOnlyDatabaseUrl: (process.env[roUrlEnvName] ?? "").trim(),
      baselineReceipt,
      classification: (readCliFlag("--classification") as "production" | "isolated_test" | undefined) ?? undefined,
      deployments: {
        vercelDeploymentId: readCliFlag("--vercel-id") ?? "",
        webDeploymentId: readCliFlag("--web-id") ?? "",
        operationsDeploymentId: readCliFlag("--operations-id") ?? "",
        queryDeploymentId: readCliFlag("--query-id") ?? "",
        releaseAuthorityDeploymentId: readCliFlag("--release-authority-id") ?? "",
      },
      auditorPrincipal: readCliFlag("--auditor") ?? "ops-auditor",
      reviewerPrincipal: readCliFlag("--reviewer") ?? null,
      documentedOperationalChanges: documentedRaw ? documentedRaw.split(",").map((s) => s.trim()).filter(Boolean) : [],
      documentedChangeReference: readCliFlag("--documented-ref") ?? null,
      documentedChangeReason: readCliFlag("--documented-reason") ?? null,
      transactionTimeoutMs,
    })
      .then((receipt) => {
        if (outPath) {
          writeFileSync(outPath, `${JSON.stringify(receipt, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
        }
        console.log(
          JSON.stringify({
            receiptReference: receipt.receiptReference,
            receiptDigest: receipt.receiptDigest,
            releaseSha: receipt.releaseSha,
            captureMode: receipt.window.captureMode,
            leastPrivilegeVerified: receipt.databaseIdentity.leastPrivilegeVerified,
            inventoryComplete: receipt.inventory.inventoryComplete,
            baselinePresent: receipt.comparison.baselinePresent,
            unchanged: receipt.comparison.unchanged,
            eligibleForParity: receipt.comparison.eligibleForParity,
            changedTables: receipt.comparison.changedTables,
          }),
        );
      })
      .catch((error) => {
        console.error(error instanceof Error ? error.message : "Read-only audit receipt capture failed.");
        process.exitCode = 1;
      });
  } else {
    reviewedProtectedRowAudit()
      .then((report) => {
        const safeConsole = sanitizeAuditOutputForConsole(report);
        const formatted = JSON.stringify(safeConsole, null, 2);
        if (outPath) writeFileSync(outPath, `${formatted}\n`, "utf8");
        console.log(JSON.stringify(safeConsole));
      })
      .catch(() => {
        console.error("Read-only production evidence failed.");
        process.exitCode = 1;
      })
      .finally(() => prisma.$disconnect());
  }
}
