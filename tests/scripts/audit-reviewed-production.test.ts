import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import {
  REQUIRED_PROTECTED_AUDIT_TABLES,
  buildAuditReceiptDigest,
  captureBoundedOperationalEvidence,
  captureReviewedEmptyTableMigration,
  compareProtectedRowAudits,
  computeDeterministicBoundedTableHashWithQuery,
  evaluatePostgreSqlLeastPrivilege,
  resolveDiscoverableProtectedTables,
  resolveAuditTransactionTimeout,
  sanitizeAuditOutputForConsole,
} from "@/scripts/audit-reviewed-production";
import { REVIEWED_EMPTY_TABLE_MIGRATION } from "@/services/release-authority/src/audit-receipt.mjs";

describe("protected data audit of the verified seller-review additive migration", () => {
  it("captures real applied migration evidence, preserves the old order, and refuses nonempty or unreviewed additions", async () => {
    const db = new PGlite();
    try {
      const migration = REVIEWED_EMPTY_TABLE_MIGRATION;
      const sql = readFileSync(new URL("../../prisma/migrations/20261220010000_marketplace_store_reviews/migration.sql", import.meta.url), "utf8");
      expect(createHash("sha256").update(sql).digest("hex")).toBe(migration.checksum);
      await db.exec(`CREATE TABLE "MarketplaceStoreOrder" (id text PRIMARY KEY, amount int);
        INSERT INTO "MarketplaceStoreOrder" VALUES ('a',450);
        CREATE TABLE "_prisma_migrations" (migration_name text, checksum text, finished_at timestamptz, rolled_back_at timestamptz, applied_steps_count int);`);
      const query = async <T>(statement: string, params: unknown[] = []): Promise<T[]> => (await db.query<T>(statement, params)).rows;
      const order = () => computeDeterministicBoundedTableHashWithQuery(query, "MarketplaceStoreOrder", true);
      const before = { MarketplaceStoreOrder: await order() };
      await db.exec(sql);
      await db.query('INSERT INTO "_prisma_migrations" VALUES ($1,$2,$3,NULL,1)', [migration.name, migration.checksum, "2026-12-20T04:00:00Z"]);
      const snapshot = async () => ({ MarketplaceStoreOrder: await order(), MarketplaceStoreReview: await computeDeterministicBoundedTableHashWithQuery(query, migration.table, true) });
      const after = await snapshot();
      expect(after.MarketplaceStoreOrder).toEqual(before.MarketplaceStoreOrder);
      const window = { baselineMigrationCount: 144, baselineLatestMigration: migration.previous, baselineDbObservedAt: "2026-12-20T03:00:00Z",
        candidateMigrationCount: 145, candidateLatestMigration: migration.name, candidateDbObservedAt: "2026-12-20T05:00:00Z" };
      const sha = "a".repeat(40);
      const proof = await captureReviewedEmptyTableMigration(query, before, after, window, sha);
      expect(proof?.checksum).toBe(migration.checksum);
      const options = { releaseSha: sha, migrationWindow: window,
        documentedOperationalChanges: [migration.table], documentedChangeReference: "CHANGE-add-review",
        documentedChangeReason: "Reviewed exact additive migration, preserved historical orders.", documentedChangesAuthorized: true,
        boundedOperationalEvidence: { reviewedAdditiveMigration: proof } };
      expect(evaluateAuditComparison(before, after, options)).toMatchObject({ eligibleForParity: true, unchanged: false, addedTables: [migration.table] });
      expect(evaluateAuditComparison(before, after, { ...options, documentedChangesAuthorized: false }).eligibleForParity).toBe(false);
      expect(evaluateAuditComparison(before, after, { ...options, documentedOperationalChanges: [] }).eligibleForParity).toBe(false);
      expect(evaluateAuditComparison(before, after, { ...options, releaseSha: "b".repeat(40) }).eligibleForParity).toBe(false);
      expect(evaluateAuditComparison(before, after, { ...options, migrationWindow: { ...window, candidateMigrationCount: 146 } }).eligibleForParity).toBe(false);
      expect(evaluateAuditComparison(before, after, { ...options, migrationWindow: { ...window, baselineDbObservedAt: "2026-12-20T04:30:00Z" } }).eligibleForParity).toBe(false);
      expect(evaluateAuditComparison(before, { ...after, OtherTable: after.MarketplaceStoreReview }, options).eligibleForParity).toBe(false);
      expect(evaluateAuditComparison(before, { MarketplaceStoreReview: after.MarketplaceStoreReview }, options).eligibleForParity).toBe(false);
      await db.exec(`UPDATE "MarketplaceStoreOrder" SET amount=900 WHERE id='a'`);
      expect(evaluateAuditComparison(before, await snapshot(), options).eligibleForParity).toBe(false);
      await db.exec(`UPDATE "MarketplaceStoreOrder" SET amount=450 WHERE id='a'; UPDATE "_prisma_migrations" SET checksum='wrong'`);
      expect(await captureReviewedEmptyTableMigration(query, before, after, window, sha)).toBeNull();
      await db.query('UPDATE "_prisma_migrations" SET checksum=$1, rolled_back_at=now()', [migration.checksum]);
      expect(await captureReviewedEmptyTableMigration(query, before, after, window, sha)).toBeNull();
      await db.exec(`UPDATE "_prisma_migrations" SET rolled_back_at=NULL;
        INSERT INTO "MarketplaceStoreReview" (id, "marketplaceStoreOrderId", rating, body) VALUES ('r','a',5,'Sample review')`);
      const nonempty = await snapshot();
      expect(await captureReviewedEmptyTableMigration(query, before, nonempty, window, sha)).toBeNull();
      expect(evaluateAuditComparison(before, nonempty, options).eligibleForParity).toBe(false);
      expect(evaluateAuditComparison(after, nonempty, options).eligibleForParity).toBe(false);
    } finally { await db.close(); }
  }, 30_000);
});

describe("escalation inbox audit evidence (PostgreSQL)", () => {
  it("accepts only exact append-only projections of newly recorded escalations, preserving every historical row", async () => {
    const db = new PGlite();
    try {
      await db.exec(`SET TIME ZONE 'UTC'; CREATE TABLE "User" (id text PRIMARY KEY, role text, status text);
        CREATE TABLE "NotificationEventIntent" (id text PRIMARY KEY, "sourceAuthority" text, "eventType" text, "operationId" text UNIQUE, "safePayload" jsonb, "createdAt" timestamp);
        CREATE TABLE "NotificationInboxItem" (id text PRIMARY KEY, "publicReference" text UNIQUE, "messageId" text UNIQUE, "ownerUserId" text, title text, body text, "actionRoute" text, state text, "readAt" timestamp, "archivedAt" timestamp, "expiresAt" timestamp, "createdAt" timestamp);
        INSERT INTO "User" VALUES ('admin','ADMIN','ACTIVE'), ('customer','CUSTOMER','ACTIVE');
        INSERT INTO "NotificationInboxItem" VALUES ('historic','old','historic','admin','old','old','/admin/dispatch','UNREAD',NULL,NULL,NULL,'2026-12-19 12:00:00');
        INSERT INTO "NotificationEventIntent" VALUES ('historic','ADMIN_ALERT','UNASSIGNED_ORDER_ESCALATED','historic','{}','2026-12-19 12:00:00');`);
      const query = async <T>(sql: string, params: unknown[] = []): Promise<T[]> => (await db.query<T>(sql, params)).rows;
      const tables = ["NotificationEventIntent", "NotificationInboxItem"];
      const snapshot = async () => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, await computeDeterministicBoundedTableHashWithQuery(query, t, true)] as const)));
      const before = await snapshot();
      const operation = "admin-alert:UNASSIGNED_ORDER_ESCALATED:unassigned-order:123:w456";
      const message = `admin-inbox:${operation}:admin`;
      const reference = `ninbox_${createHash("sha256").update(message).digest("hex").slice(0, 24)}`;
      await db.query(`INSERT INTO "NotificationEventIntent" VALUES ('new','ADMIN_ALERT','UNASSIGNED_ORDER_ESCALATED',$1,'{"title":"Alert","summary":"Assign a driver","adminPath":"/admin/dispatch"}','2026-12-19 13:01:00')`, [operation]);
      await db.query(`INSERT INTO "NotificationInboxItem" VALUES ('new',$1,$2,'admin','Alert','Assign a driver','/admin/dispatch','UNREAD',NULL,NULL,NULL,'2026-12-19 13:01:00')`, [reference, message]);
      const assess = async () => {
        const after = await snapshot();
        const boundedOperationalEvidence = await captureBoundedOperationalEvidence(query, tables, before, after, "2026-12-19T13:00:00Z");
        return evaluateAuditComparison(before, after, {
          documentedOperationalChanges: tables,
          documentedChangeReference: "CHANGE-123",
          documentedChangeReason: "Verified escalation background activity.",
          documentedChangesAuthorized: true,
          boundedOperationalEvidence,
        });
      };
      const approved = await assess();
      expect(approved, JSON.stringify(approved)).toMatchObject({ eligibleForParity: true });
      await db.exec(`UPDATE "NotificationInboxItem" SET state='READ' WHERE id='historic'`);
      expect((await assess()).unexpectedChangedTables).toContain("NotificationInboxItem");
      await db.exec(`UPDATE "NotificationInboxItem" SET state='UNREAD' WHERE id='historic'; UPDATE "NotificationInboxItem" SET "ownerUserId"='customer' WHERE id='new'`);
      expect((await assess()).unexpectedChangedTables).toContain("NotificationInboxItem");
      await db.exec(`UPDATE "NotificationInboxItem" SET "ownerUserId"='admin' WHERE id='new'; UPDATE "NotificationEventIntent" SET "safePayload"='{"unexpected":true}' WHERE id='historic'`);
      expect((await assess()).unexpectedChangedTables).toContain("NotificationInboxItem");
      await db.exec(`UPDATE "NotificationEventIntent" SET "safePayload"='{}' WHERE id='historic'; UPDATE "NotificationInboxItem" SET body='altered' WHERE id='new'`);
      expect((await assess()).unexpectedChangedTables).toContain("NotificationInboxItem");
    } finally {
      await db.close();
    }
  });
});

describe("protected-row production audit hardening", () => {
  it("counts rows while hashing the same bounded read instead of issuing a separate count query", async () => {
    const rows = [{ id: "1", row_json: '{"id":"1"}' }, { id: "2", row_json: '{"id":"2"}' }];
    const queries: string[] = [];
    const query = async <T>(sql: string): Promise<T[]> => {
      queries.push(sql);
      return rows as T[];
    };

    const result = await computeDeterministicBoundedTableHashWithQuery(query, "User", true);

    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('SELECT "id"::text AS id');
    expect(queries[0]).not.toMatch(/count\s*\(/i);
    expect(result).toEqual({
      count: 2,
      hash: createHash("sha256").update('{"id":"1"}\n{"id":"2"}').digest("hex"),
    });
  });

  it("preserves the empty-table digest when the bounded row read returns no rows", async () => {
    const result = await computeDeterministicBoundedTableHashWithQuery(async <T>() => [] as T[], "User", true);

    expect(result).toEqual({ count: 0, hash: createHash("sha256").update("").digest("hex") });
  });

  it("keeps the default transaction timeout and accepts bounded longer scans", () => {
    expect(resolveAuditTransactionTimeout()).toBe(180_000);
    expect(resolveAuditTransactionTimeout("600000")).toBe(600_000);
    expect(resolveAuditTransactionTimeout(900_000)).toBe(900_000);
  });

  it("rejects audit transaction timeouts outside the safe integer bounds", () => {
    for (const value of ["59999", "900001", "60000.5", "not-a-number"]) {
      expect(() => resolveAuditTransactionTimeout(value)).toThrow(/AUDIT_TRANSACTION_TIMEOUT_INVALID/);
    }
  });

  it("covers all core, finance, ledger, payment, settlement, custody, and policy tables beyond the legacy 17", () => {
    const discovered = [
      ...REQUIRED_PROTECTED_AUDIT_TABLES,
      "PaymentMethodPolicy",
      "CommissionPolicyRule",
      "DeliveryServiceDefinition",
      "DeliveryRegion",
      "_prisma_migrations",
    ];

    const resolved = resolveDiscoverableProtectedTables(discovered);
    expect(resolved).toContain("LedgerJournal");
    expect(resolved).toContain("LedgerEntry");
    expect(resolved).toContain("PaymentAttempt");
    expect(resolved).toContain("PaymentRefund");
    expect(resolved).toContain("WithdrawalRequest");
    expect(resolved).toContain("DriverEarning");
    expect(resolved).toContain("DriverCashDeposit");
    expect(resolved).toContain("PaymentReleaseProvenance");
    expect(resolved).toContain("PaystackSandboxVerification");
    expect(resolved).toContain("PaymentMethodPolicy");
    expect(resolved).toContain("CommissionPlan");
    expect(resolved).toContain("StoreOrderOperationalPolicy");
    expect(resolved).toContain("RetentionPolicyVersion");
    expect(resolved.length).toBeGreaterThan(25);
    for (const required of REQUIRED_PROTECTED_AUDIT_TABLES) {
      expect(resolved).toContain(required);
    }
  });

  it("flags superuser or DML-capable roles as NOT least-privilege even under SET TRANSACTION READ ONLY", () => {
    const superuserEval = evaluatePostgreSqlLeastPrivilege({
      role: "postgres",
      transactionReadOnly: "on",
      rolsuper: true,
      rolbypassrls: true,
      writableTables: ["Payment", "LedgerJournal"],
    });
    expect(superuserEval.leastPrivilegeVerified).toBe(false);
    expect(superuserEval.findings.some((f) => /superuser|bypassrls|write/i.test(f))).toBe(true);

    const readonlyEval = evaluatePostgreSqlLeastPrivilege({
      role: "kt_audit_ro",
      transactionReadOnly: "on",
      rolsuper: false,
      rolbypassrls: false,
      writableTables: [],
    });
    expect(readonlyEval.leastPrivilegeVerified).toBe(true);
    expect(readonlyEval.findings).toEqual([]);

    const createSchemaEval = evaluatePostgreSqlLeastPrivilege({
      role: "kt_audit_ro",
      transactionReadOnly: "on",
      rolsuper: false,
      rolbypassrls: false,
      writableTables: [],
      schemaCreatePrivilege: true,
      missingRequiredTables: ["Order"],
    });
    expect(createSchemaEval.leastPrivilegeVerified).toBe(false);
    expect(createSchemaEval.findings.some((f) => /CREATE/i.test(f))).toBe(true);
    expect(createSchemaEval.findings.some((f) => /incomplete; missing/i.test(f))).toBe(true);
  });

  it("redacts store names/slugs and sensitive identifiers from standard console audit output", () => {
    const rawReport = {
      event: "kt_reviewed_production_evidence",
      at: "2026-11-24T12:00:00.000Z",
      readOnly: true,
      releaseSha: "691ebded959858e86b4cb28674f52394c1f5676c",
      database: { database: "railway", role: "postgres", transactionReadOnly: "on", leastPrivilegeVerified: false, privilegeFindings: ["SUPERUSER"] },
      storeCollectionSummary: { activeStoreCount: 39, readyStoreCount: 0 },
      storesRestricted: [{ id: "store_1", name: "Secret Vendor", slug: "secret-vendor" }],
      protected: { User: { count: 100, hash: "a".repeat(64) } },
      receiptDigest: "b".repeat(64),
    };

    const redacted = sanitizeAuditOutputForConsole(rawReport);
    const serialized = JSON.stringify(redacted);
    expect(serialized).not.toContain("Secret Vendor");
    expect(serialized).not.toContain("secret-vendor");
    expect(redacted.storeCollectionSummary).toEqual({ activeStoreCount: 39, readyStoreCount: 0 });
  });

  it("detects identical snapshots, mutated rows, commerce drift, and missing pre-deployment baseline explicitly", () => {
    const base = {
      releaseSha: "a".repeat(40),
      migrationCount: 132,
      latestMigration: "20261124160000_acceptance_provenance_and_sandbox_lane",
      protected: {
        User: { count: 10, hash: "1".repeat(64) },
        Order: { count: 5, hash: "2".repeat(64) },
        LedgerJournal: { count: 8, hash: "3".repeat(64) },
      },
    };
    const same = { ...base, releaseSha: "b".repeat(40) };
    expect(compareProtectedRowAudits(base, same)).toMatchObject({
      unchanged: true,
      changedTables: [],
      addedTables: [],
      removedTables: [],
      commerceActivityDetected: false,
      limitations: [],
    });

    const mutated = {
      ...base,
      protected: {
        User: { count: 10, hash: "f".repeat(64) },
        Order: { count: 6, hash: "e".repeat(64) },
        LedgerJournal: { count: 9, hash: "d".repeat(64) },
      },
    };
    expect(compareProtectedRowAudits(base, mutated)).toMatchObject({
      unchanged: false,
      changedTables: ["LedgerJournal", "Order", "User"],
      commerceActivityDetected: true,
    });

    const missingBaseline = compareProtectedRowAudits(null, same);
    expect(missingBaseline.unchanged).toBe(false);
    expect(missingBaseline.limitations).toContain("PRE_DEPLOYMENT_BASELINE_ABSENT");
  });

  it("produces deterministic SHA-256 receipt digests bound to release SHA and schema version", () => {
    const input = {
      at: "2026-11-24T12:00:00.000Z",
      releaseSha: "691ebded959858e86b4cb28674f52394c1f5676c",
      migrationCount: 132,
      latestMigration: "20261124160000_acceptance_provenance_and_sandbox_lane",
      protected: { User: { count: 5, hash: "a".repeat(64) } },
    };
    expect(buildAuditReceiptDigest(input)).toBe(buildAuditReceiptDigest({ ...input }));
    expect(buildAuditReceiptDigest(input)).not.toBe(buildAuditReceiptDigest({ ...input, releaseSha: "c".repeat(40) }));
  });
});

import { evaluateAuditComparison } from "@/services/release-authority/src/audit-receipt.mjs";

describe("bounded operational audit parity rules", () => {
  const baseSnap = {
    Order: { count: 10, hash: "1".repeat(64) },
    OperationalProcessorRun: { count: 100, hash: "2".repeat(64) },
    SystemSetting: { count: 20, hash: "3".repeat(64) },
    PaymentReconciliationCase: { count: 4, hash: "4".repeat(64) },
    NotificationEventIntent: { count: 50, hash: "5".repeat(64) },
    MarketplaceCart: { count: 15, hash: "6".repeat(64) },
  };
  const nextSnap = {
    Order: { count: 10, hash: "1".repeat(64) },
    OperationalProcessorRun: { count: 105, hash: "a".repeat(64) },
    SystemSetting: { count: 20, hash: "b".repeat(64) },
    PaymentReconciliationCase: { count: 4, hash: "c".repeat(64) },
    NotificationEventIntent: { count: 57, hash: "d".repeat(64) },
    MarketplaceCart: { count: 17, hash: "e".repeat(64) },
  };
  const validEvidence = {
    OperationalProcessorRun: {
      schemaAvailable: true,
      countDelta: 5,
      observedJobs: ["process-earning-lifecycle", "escalate-unassigned-courier-orders"],
      disallowedJobs: [],
    },
    SystemSetting: {
      schemaAvailable: true,
      countDelta: 0,
      touchedKeys: ["production_processor_heartbeat", "production_processor_heartbeat:operations", "finance.earning_lifecycle_cursor.v1"],
      disallowedKeys: [],
    },
    PaymentReconciliationCase: {
      schemaAvailable: true,
      mode: "OPEN_CASE_REOBSERVATION_ONLY",
      countDelta: 0,
      touchedCount: 4,
      disallowedCount: 0,
      allRemainOpen: true,
      allObservationBumpsOnly: true,
    },
    NotificationEventIntent: {
      schemaAvailable: true,
      countDelta: 7,
      verifiedNewRowsCount: 7,
      disallowedNewRowsCount: 0,
      allowedCategories: [{ sourceAuthority: "ADMIN_ALERT", eventType: "UNASSIGNED_ORDER_ESCALATED", count: 7 }],
    },
    MarketplaceCart: {
      schemaAvailable: true,
      countDelta: 2,
      verifiedEmptyGuestCartsCount: 2,
      disallowedTouchedRowsCount: 0,
      allOwnerTypeGuest: true,
      allStatusActive: true,
      allCustomerUserIdNull: true,
      allUnconvertedAndUnmerged: true,
      allZeroItemsAndGroups: true,
    },
  };

  it("allows documented runtime heartbeat, open-case reobservation, unassigned escalation, and empty guest cart activity", () => {
    const res = evaluateAuditComparison(baseSnap, nextSnap, {
      documentedOperationalChanges: [
        "OperationalProcessorRun",
        "SystemSetting",
        "PaymentReconciliationCase",
        "NotificationEventIntent",
        "MarketplaceCart",
      ],
      documentedChangeReference: "CHG-2026-1128-01",
      documentedChangeReason: "Scheduled background workers and empty guest storefront sessions during release window.",
      documentedChangesAuthorized: true,
      boundedOperationalEvidence: validEvidence,
    });
    expect(res.unchanged).toBe(false);
    expect(res.eligibleForParity).toBe(true);
    expect(res.unexpectedChangedTables).toEqual([]);
    expect(res.evidenceFailures).toEqual([]);
  });

  it("rejects missing evidence, policy SystemSetting edits, non-escalation notifications, and non-empty or customer carts", () => {
    const noEvidence = evaluateAuditComparison(baseSnap, nextSnap, {
      documentedOperationalChanges: [
        "OperationalProcessorRun",
        "SystemSetting",
        "PaymentReconciliationCase",
        "NotificationEventIntent",
        "MarketplaceCart",
      ],
      documentedChangeReference: "CHG-2026-1128-01",
      documentedChangeReason: "Missing evidence must still fail closed.",
      documentedChangesAuthorized: true,
    });
    expect(noEvidence.eligibleForParity).toBe(false);
    expect(noEvidence.unexpectedChangedTables).toEqual([
      "MarketplaceCart",
      "NotificationEventIntent",
      "OperationalProcessorRun",
      "PaymentReconciliationCase",
      "SystemSetting",
    ]);

    const badSetting = evaluateAuditComparison(baseSnap, nextSnap, {
      documentedOperationalChanges: [
        "OperationalProcessorRun",
        "SystemSetting",
        "PaymentReconciliationCase",
        "NotificationEventIntent",
        "MarketplaceCart",
      ],
      documentedChangeReference: "CHG-2026-1128-02",
      documentedChangeReason: "Policy setting edit must fail.",
      documentedChangesAuthorized: true,
      boundedOperationalEvidence: {
        ...validEvidence,
        SystemSetting: {
          schemaAvailable: true,
          countDelta: 0,
          touchedKeys: ["clearance_policy_v1"],
          disallowedKeys: ["clearance_policy_v1"],
        },
      },
    });
    expect(badSetting.eligibleForParity).toBe(false);
    expect(badSetting.unexpectedChangedTables).toContain("SystemSetting");

    const badNotification = evaluateAuditComparison(baseSnap, nextSnap, {
      documentedOperationalChanges: [
        "OperationalProcessorRun",
        "SystemSetting",
        "PaymentReconciliationCase",
        "NotificationEventIntent",
        "MarketplaceCart",
      ],
      documentedChangeReference: "CHG-2026-1128-03",
      documentedChangeReason: "Customer notification must fail.",
      documentedChangesAuthorized: true,
      boundedOperationalEvidence: {
        ...validEvidence,
        NotificationEventIntent: {
          schemaAvailable: true,
          countDelta: 7,
          verifiedNewRowsCount: 0,
          disallowedNewRowsCount: 7,
          allowedCategories: [{ sourceAuthority: "CUSTOMER_ORDER", eventType: "ORDER_PAID", count: 7 }],
        },
      },
    });
    expect(badNotification.eligibleForParity).toBe(false);
    expect(badNotification.unexpectedChangedTables).toContain("NotificationEventIntent");

    const badCartWithLine = evaluateAuditComparison(
      { ...baseSnap, MarketplaceCartLine: { count: 0, hash: "7".repeat(64) } },
      { ...nextSnap, MarketplaceCartLine: { count: 1, hash: "8".repeat(64) } },
      {
        documentedOperationalChanges: [
          "OperationalProcessorRun",
          "SystemSetting",
          "PaymentReconciliationCase",
          "NotificationEventIntent",
          "MarketplaceCart",
        ],
        documentedChangeReference: "CHG-2026-1128-04",
        documentedChangeReason: "Cart item edit must fail.",
        documentedChangesAuthorized: true,
        boundedOperationalEvidence: validEvidence,
      },
    );
    expect(badCartWithLine.eligibleForParity).toBe(false);
    expect(badCartWithLine.unexpectedChangedTables).toContain("MarketplaceCart");
  });
});
