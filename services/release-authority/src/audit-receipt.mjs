import { createHash } from "node:crypto";
import { DIGEST_PATTERN, SAFE_ID_PATTERN, SHA_PATTERN, canonicalBytes, sha256Hex } from "./security.mjs";

export const AUDIT_RECEIPT_SCHEMA_VERSION = 1;

// Reviewed additive-only migration. The checksum is of the committed SQL,
// not a caller-supplied migration name. Existing review records are untouched.
// A new nonempty table, any other addition, or any removal remains blocked.
export const REVIEWED_EMPTY_TABLE_MIGRATION = Object.freeze({
  table: "MarketplaceStoreReview",
  name: "20261220010000_marketplace_store_reviews",
  previous: "20261218010000_marketplace_product_reviews",
  checksum: "ab18e31e70e8f28330738689bab99b9b2a67a96a10c65d560ce575382de6c991",
});
const EMPTY_TABLE_DIGEST = createHash("sha256").update("").digest("hex");

export function matchesReviewedEmptyTableMigration(proof, before, after, window, releaseSha) {
  const migration = REVIEWED_EMPTY_TABLE_MIGRATION;
  if (!proof || !window || !SHA_PATTERN.test(releaseSha ?? "") ||
      proof.releaseSha !== releaseSha || proof.table !== migration.table ||
      proof.migrationName !== migration.name || proof.checksum !== migration.checksum ||
      proof.baselineDigest !== computeProtectedSnapshotDigest(before) ||
      proof.candidateDigest !== computeProtectedSnapshotDigest(after) ||
      Object.hasOwn(before, migration.table) || after[migration.table]?.count !== 0 ||
      after[migration.table]?.hash !== EMPTY_TABLE_DIGEST ||
      !Number.isSafeInteger(window.baselineMigrationCount) || window.baselineMigrationCount < 1 ||
      window.candidateMigrationCount !== window.baselineMigrationCount + 1 ||
      window.baselineLatestMigration !== migration.previous || window.candidateLatestMigration !== migration.name) return false;
  const started = Date.parse(window.baselineDbObservedAt ?? "");
  const finished = Date.parse(proof.finishedAt ?? "");
  const observed = Date.parse(window.candidateDbObservedAt ?? "");
  return Number.isFinite(started) && Number.isFinite(finished) && Number.isFinite(observed) &&
    started < finished && finished <= observed;
}

export const REQUIRED_PROTECTED_AUDIT_TABLES = Object.freeze([
  "User",
  "Store",
  "Address",
  "Order",
  "Payment",
  "PaymentAttempt",
  "PaymentRefund",
  "PaymentWebhookEvent",
  "PaymentVerifiedEventIntent",
  "PaymentReconciliationCase",
  "PaymentReleaseProvenance",
  "PaystackSandboxVerification",
  "PaystackLiveVerification",
  "MarketplaceOrder",
  "MarketplaceStoreOrder",
  "CashOnDelivery",
  "DriverCashDeposit",
  "PrivateMediaObject",
  "StoreEarning",
  "DriverEarning",
  "WithdrawalRequest",
  "CommissionAccrual",
  "LedgerAccount",
  "LedgerJournal",
  "LedgerEntry",
  "Wallet",
  "WalletTransaction",
  "DriverProfile",
  "CatalogProduct",
  "CatalogProductVariant",
  "CatalogCategory",
  "CatalogMediaAsset",
  "StorefrontProductDocument",
  "PaymentMethodPolicy",
  "CommissionPlan",
  "StoreOrderOperationalPolicy",
  "RetentionPolicyVersion",
]);

export const DOCUMENTED_OPERATIONAL_CHANGE_TABLES = Object.freeze([
  "Order",
  "Payment",
  "PaymentAttempt",
  "PaymentRefund",
  "PaymentWebhookEvent",
  "PaymentVerifiedEventIntent",
  "PaymentReconciliationCase",
  "PaymentReleaseProvenance",
  "PaystackSandboxVerification",
  "PaystackLiveVerification",
  "MarketplaceOrder",
  "MarketplaceStoreOrder",
  "CashOnDelivery",
  "DriverCashDeposit",
  "StoreEarning",
  "DriverEarning",
  "LedgerAccount",
  "LedgerJournal",
  "LedgerEntry",
  "Wallet",
  "WalletTransaction",
  "OperationalProcessorRun",
  "SystemSetting",
]);

export const EVIDENCE_BOUND_OPERATIONAL_TABLES = Object.freeze([
  "NotificationEventIntent",
  "NotificationInboxItem",
  "MarketplaceCart",
]);

export const ALLOWED_OPERATIONAL_PROCESSOR_JOBS = Object.freeze([
  "consume-verified-payment-events",
  "apply-paystack-webhook-events",
  "reconcile-expired-dispatch",
  "dispatch-marketplace-orders",
  "scan-paystack-transfer-reconciliation",
  "finalize-paid-marketplace-checkouts",
  "settle-marketplace-store-orders",
  "initialize-marketplace-store-orders",
  "expire-marketplace-reservations",
  "process-subscription-renewals",
  "scan-refund-reconciliation",
  "scan-withdrawal-reconciliation",
  "process-earning-lifecycle",
  "release-mature-store-earnings",
  "release-mature-driver-earnings",
  "process-promoter-qualifications",
  "end-expired-promotions",
  "process-managed-marketing-lifecycle",
  "process-valid-click-charges",
  "deliver-notifications",
  "deliver-developer-webhooks",
  "generate-report-jobs",
  "expire-report-artifacts",
  "process-privacy-requests",
  "process-data-retention",
  "expire-developer-api-credentials",
  "reconcile-customer-parcel-loyalty",
  "process-ordinary-referral-awards",
  "scan-payment-reconciliation",
  "expire-unpaid-courier-orders",
  "monitor-overdue-driver-cash",
  "escalate-unassigned-courier-orders",
]);

const DOCUMENTED_OPERATIONAL_SET = new Set(DOCUMENTED_OPERATIONAL_CHANGE_TABLES);
const EVIDENCE_BOUND_SET = new Set(EVIDENCE_BOUND_OPERATIONAL_TABLES);
const ALLOWED_PROCESSOR_JOB_SET = new Set(ALLOWED_OPERATIONAL_PROCESSOR_JOBS);
const STRICT_EVIDENCE_REQUIRED_SET = new Set([
  "OperationalProcessorRun",
  "SystemSetting",
  "PaymentReconciliationCase",
  "NotificationEventIntent",
  "NotificationInboxItem",
  "MarketplaceCart",
]);
export const ALLOWED_SYSTEM_SETTING_RUNTIME_KEY_PATTERN =
  /^(?:production_processor_heartbeat(?::[a-z0-9_-]+)?|finance\.earning_lifecycle_cursor\.v1)$/;
const DISALLOWED_COMPANION_CART_CHANGE_TABLES = Object.freeze([
  "MarketplaceCartStoreGroup",
  "MarketplaceCartLine",
  "MarketplaceCartLineModifier",
  "MarketplaceCartOperation",
  "MarketplaceCheckout",
  "Order",
  "Payment",
  "PaymentAttempt",
  "PaymentRefund",
  "WalletTransaction",
  "LedgerJournal",
  "User",
  "Store",
  "DriverProfile",
  "CatalogProduct",
  "CommissionPlan",
  "PaymentMethodPolicy",
]);

// A payment evidence draft is never a runtime heartbeat. Consider the two
// changes together only for an independently documented sandbox window.
function matchesSandboxWindow(proof, before, after, changed, releaseSha) {
  if (!proof || proof.mode !== "VERIFIED_SANDBOX_DRAFT" ||
      !SHA_PATTERN.test(releaseSha ?? "") || proof.releaseSha !== releaseSha ||
      proof.baselineDigest !== computeProtectedSnapshotDigest(before) ||
      proof.candidateDigest !== computeProtectedSnapshotDigest(after)) return false;
  const n = proof.verifiedJournals;
  if (!Number.isSafeInteger(n) || n < 1 || n > 100) return false;
  const allowed = new Set(["SystemSetting", "MarketplaceCart", "OperationalProcessorRun", "LedgerAccount",
    "LedgerJournal", "LedgerEntry", "PaystackSandboxVerification", "PaymentReleaseProvenance",
    "NotificationEventIntent", "NotificationInboxItem", "PaymentReconciliationCase"]);
  if (changed.some(name => !allowed.has(name))) return false;
  for (const table of ["LedgerAccount", "SystemSetting"]) {
    if (!changed.includes(table) || !before[table] || before[table].count !== after[table]?.count) return false;
  }
  const append = ["LedgerJournal", "LedgerEntry", "PaystackSandboxVerification", "PaymentReleaseProvenance"];
  if (changed.includes("MarketplaceCart")) append.push("MarketplaceCart");
  return append.every(name => {
    const prior = proof.history?.[name];
    if (!changed.includes(name) || !prior || !before[name] || !after[name] ||
        prior.count !== before[name].count || prior.hash !== before[name].hash) return false;
    const delta = after[name].count - before[name].count;
    return name === "MarketplaceCart" ? delta > 0 : delta === (name === "LedgerEntry" ? 2 * n : n);
  });
}

function verifyTableOperationalEvidence(table, evidence, beforeSummary, afterSummary, context) {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) {
    return `${table}:EVIDENCE_MISSING`;
  }
  if (evidence.schemaAvailable !== true) {
    return `${table}:SCHEMA_EVIDENCE_UNAVAILABLE`;
  }
  const beforeCount = Number(beforeSummary?.count ?? -1);
  const afterCount = Number(afterSummary?.count ?? -1);
  if (!Number.isInteger(beforeCount) || !Number.isInteger(afterCount) || beforeCount < 0 || afterCount < 0) {
    return `${table}:INVALID_COUNTS`;
  }
  const actualDelta = afterCount - beforeCount;

  if (table === "OperationalProcessorRun") {
    if (evidence.countDelta !== actualDelta || actualDelta < 0) {
      return "OperationalProcessorRun:NEGATIVE_OR_MISMATCHED_DELTA";
    }
    const observedJobs = Array.isArray(evidence.observedJobs) ? evidence.observedJobs : [];
    const disallowedJobs = Array.isArray(evidence.disallowedJobs) ? evidence.disallowedJobs : [];
    if (
      disallowedJobs.length > 0 ||
      observedJobs.length === 0 ||
      !observedJobs.every((job) => typeof job === "string" && ALLOWED_PROCESSOR_JOB_SET.has(job))
    ) {
      return "OperationalProcessorRun:UNREGISTERED_OR_MISSING_JOBS";
    }
    return null;
  }

  if (table === "SystemSetting") {
    if (evidence.countDelta !== 0 || actualDelta !== 0) {
      return "SystemSetting:ROW_COUNT_CHANGED";
    }
    const touchedKeys = Array.isArray(evidence.touchedKeys) ? evidence.touchedKeys : [];
    const disallowedKeys = Array.isArray(evidence.disallowedKeys) ? evidence.disallowedKeys : [];
    const verifiedDraft = context.sandboxWindow && disallowedKeys.length === 1 &&
      disallowedKeys[0] === "production_acceptance_live_paid_order_acceptance";
    if (
      !Array.isArray(evidence.touchedKeys) || !Array.isArray(evidence.disallowedKeys) ||
      (!verifiedDraft && (disallowedKeys.length > 0 || touchedKeys.length === 0)) ||
      !touchedKeys.every((key) => typeof key === "string" && ALLOWED_SYSTEM_SETTING_RUNTIME_KEY_PATTERN.test(key))
    ) {
      return "SystemSetting:DISALLOWED_SETTING_KEY";
    }
    return null;
  }

  if (table === "PaymentReconciliationCase") {
    if (
      evidence.mode !== "OPEN_CASE_REOBSERVATION_ONLY" ||
      evidence.countDelta !== 0 ||
      actualDelta !== 0 ||
      !Number.isInteger(evidence.touchedCount) ||
      evidence.touchedCount <= 0 ||
      evidence.allRemainOpen !== true ||
      evidence.allObservationBumpsOnly !== true ||
      evidence.disallowedCount !== 0
    ) {
      return "PaymentReconciliationCase:NON_OBSERVATION_MUTATION";
    }
    return null;
  }

  if (table === "NotificationEventIntent") {
    if (
      actualDelta <= 0 ||
      evidence.countDelta !== actualDelta ||
      evidence.verifiedNewRowsCount !== actualDelta ||
      evidence.disallowedNewRowsCount !== 0
    ) {
      return "NotificationEventIntent:UNVERIFIED_OR_NON_APPEND_MUTATION";
    }
    const cats = Array.isArray(evidence.allowedCategories) ? evidence.allowedCategories : [];
    let categorySum = 0;
    for (const cat of cats) {
      if (
        !cat ||
        typeof cat !== "object" ||
        cat.sourceAuthority !== "ADMIN_ALERT" ||
        cat.eventType !== "UNASSIGNED_ORDER_ESCALATED" ||
        !Number.isInteger(cat.count) ||
        cat.count <= 0
      ) {
        return "NotificationEventIntent:DISALLOWED_EVENT_CATEGORY";
      }
      categorySum += cat.count;
    }
    if (cats.length === 0 || categorySum !== actualDelta) {
      return "NotificationEventIntent:CATEGORY_COUNT_MISMATCH";
    }
    return null;
  }

  if (table === "NotificationInboxItem") {
    // Only the deterministic, unread admin inbox projections of newly recorded
    // escalation intents qualify. A historical read, update, deletion, or
    // unrelated notification remains a protected-data difference.
    const priorIntents = context.beforeProtected?.NotificationEventIntent;
    if (
      actualDelta <= 0 ||
      evidence.mode !== "APPEND_ONLY_ESCALATION_ADMIN_INBOX" ||
      evidence.countDelta !== actualDelta ||
      evidence.verifiedNewRowsCount !== actualDelta ||
      evidence.disallowedNewRowsCount !== 0 ||
      evidence.existingInbox?.count !== beforeCount ||
      evidence.existingInbox?.hash !== beforeSummary.hash ||
      !priorIntents ||
      evidence.existingIntents?.count !== priorIntents.count ||
      evidence.existingIntents?.hash !== priorIntents.hash ||
      !context.changedTables.includes("NotificationEventIntent")
    ) {
      return "NotificationInboxItem:UNVERIFIED_OR_NON_APPEND_MUTATION";
    }
    return null;
  }

  if (table === "MarketplaceCart") {
    const changedSet = new Set(context.changedTables ?? []);
    if (DISALLOWED_COMPANION_CART_CHANGE_TABLES.some((companion) => changedSet.has(companion) &&
        !(companion === "LedgerJournal" && context.sandboxWindow))) {
      return "MarketplaceCart:COMPANION_COMMERCE_TABLE_CHANGED";
    }
    if (
      actualDelta <= 0 ||
      evidence.countDelta !== actualDelta ||
      !Number.isInteger(evidence.verifiedEmptyGuestCartsCount) ||
      evidence.verifiedEmptyGuestCartsCount !== actualDelta ||
      evidence.disallowedTouchedRowsCount !== 0 ||
      evidence.allOwnerTypeGuest !== true ||
      evidence.allStatusActive !== true ||
      evidence.allCustomerUserIdNull !== true ||
      evidence.allUnconvertedAndUnmerged !== true ||
      evidence.allZeroItemsAndGroups !== true
    ) {
      return "MarketplaceCart:NON_GUEST_OR_NON_EMPTY_CART_ACTIVITY";
    }
    return null;
  }

  return `${table}:UNKNOWN_EVIDENCE_RULE`;
}

export function computeProtectedSnapshotDigest(protectedTables) {
  if (!protectedTables || typeof protectedTables !== "object" || Array.isArray(protectedTables)) {
    throw Object.assign(new Error("Protected table snapshot map is required."), {
      code: "AUDIT_RECEIPT_INVALID",
      status: 400,
    });
  }
  const ordered = Object.keys(protectedTables)
    .sort()
    .map((key) => [key, protectedTables[key]?.count, protectedTables[key]?.hash]);
  return sha256Hex(canonicalBytes(ordered));
}

export function computeAuditReceiptDigest(receipt) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    throw Object.assign(new Error("Audit receipt object is required."), {
      code: "AUDIT_RECEIPT_INVALID",
      status: 400,
    });
  }
  const body = { ...receipt };
  delete body.receiptDigest;
  return sha256Hex(canonicalBytes(body));
}

function isValidTableSummaryMap(map) {
  if (!map || typeof map !== "object" || Array.isArray(map)) return false;
  const entries = Object.entries(map);
  if (entries.length === 0) return false;
  return entries.every(
    ([name, val]) =>
      /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) &&
      val &&
      typeof val === "object" &&
      !Array.isArray(val) &&
      Number.isInteger(val.count) &&
      val.count >= 0 &&
      typeof val.hash === "string" &&
      DIGEST_PATTERN.test(val.hash),
  );
}

export function evaluateAuditComparison(beforeProtected, afterProtected, options = {}) {
  const documentedList = Array.isArray(options.documentedOperationalChanges)
    ? [...new Set(options.documentedOperationalChanges.map(String))].sort()
    : [];
  const documentedChangeReference =
    typeof options.documentedChangeReference === "string" && SAFE_ID_PATTERN.test(options.documentedChangeReference)
      ? options.documentedChangeReference
      : null;
  const documentedChangeReason =
    typeof options.documentedChangeReason === "string" && options.documentedChangeReason.trim().length >= 10
      ? options.documentedChangeReason.trim()
      : null;
  const documentedChangesAuthorized = options.documentedChangesAuthorized === true;

  if (!beforeProtected || typeof beforeProtected !== "object") {
    return {
      baselinePresent: false,
      unchanged: false,
      eligibleForParity: false,
      changedTables: [],
      addedTables: Object.keys(afterProtected ?? {}).sort(),
      removedTables: [],
      documentedOperationalChanges: documentedList,
      unexpectedChangedTables: [],
      commerceActivityDetected: false,
      documentedChangeReference,
      documentedChangeReason,
      limitations: ["PRE_DEPLOYMENT_BASELINE_ABSENT"],
    };
  }

  const beforeKeys = new Set(Object.keys(beforeProtected));
  const afterKeys = new Set(Object.keys(afterProtected));
  const addedTables = [...afterKeys].filter((k) => !beforeKeys.has(k)).sort();
  const removedTables = [...beforeKeys].filter((k) => !afterKeys.has(k)).sort();
  const changedTables = [];

  for (const key of [...afterKeys].filter((k) => beforeKeys.has(k)).sort()) {
    const b = beforeProtected[key];
    const a = afterProtected[key];
    if (!b || !a || b.count !== a.count || b.hash !== a.hash) {
      changedTables.push(key);
    }
  }

  const unchanged = changedTables.length === 0 && addedTables.length === 0 && removedTables.length === 0;
  const commerceActivityDetected = changedTables.some(
    (table) => DOCUMENTED_OPERATIONAL_SET.has(table) || EVIDENCE_BOUND_SET.has(table),
  );

  const boundedOperationalEvidence =
    options.boundedOperationalEvidence &&
    typeof options.boundedOperationalEvidence === "object" &&
    !Array.isArray(options.boundedOperationalEvidence)
      ? options.boundedOperationalEvidence
      : null;

  const allowedSet = new Set(
    documentedList.filter((t) => DOCUMENTED_OPERATIONAL_SET.has(t) || EVIDENCE_BOUND_SET.has(t)),
  );
  const sandboxWindow = matchesSandboxWindow(
    boundedOperationalEvidence?.sandboxWindow, beforeProtected, afterProtected, changedTables, options.releaseSha,
  );
  const evidenceFailures = [];
  const unexpectedChangedTables = [];
  const authorizedEmptyTable = addedTables.length === 1 &&
    addedTables[0] === REVIEWED_EMPTY_TABLE_MIGRATION.table &&
    documentedList.includes(REVIEWED_EMPTY_TABLE_MIGRATION.table) &&
    matchesReviewedEmptyTableMigration(boundedOperationalEvidence?.reviewedAdditiveMigration,
      beforeProtected, afterProtected, options.migrationWindow, options.releaseSha);
  if (!unchanged) {
    for (const table of changedTables) {
      if (!allowedSet.has(table)) {
        unexpectedChangedTables.push(table);
        continue;
      }
      if (STRICT_EVIDENCE_REQUIRED_SET.has(table)) {
        const failure = verifyTableOperationalEvidence(
          table,
          boundedOperationalEvidence?.[table],
          beforeProtected[table],
          afterProtected[table],
          { changedTables, beforeProtected, sandboxWindow },
        );
        if (failure) {
          unexpectedChangedTables.push(table);
          evidenceFailures.push(failure);
        }
      }
    }
  }

  const authorizedActiveCommerceWindow =
    !unchanged &&
    documentedChangesAuthorized &&
    Boolean(documentedChangeReference) &&
    Boolean(documentedChangeReason) &&
    (addedTables.length === 0 || authorizedEmptyTable) &&
    removedTables.length === 0 &&
    (changedTables.length > 0 || authorizedEmptyTable) &&
    unexpectedChangedTables.length === 0 &&
    evidenceFailures.length === 0;

  const limitations = [];
  if (!unchanged && !authorizedActiveCommerceWindow) {
    limitations.push("UNEXPECTED_PROTECTED_TABLE_CHANGES");
  }

  return {
    baselinePresent: true,
    unchanged,
    eligibleForParity: unchanged || authorizedActiveCommerceWindow,
    changedTables,
    addedTables,
    removedTables,
    documentedOperationalChanges: documentedList,
    unexpectedChangedTables,
    commerceActivityDetected,
    documentedChangeReference,
    documentedChangeReason,
    boundedOperationalEvidence,
    evidenceFailures,
    limitations,
  };
}

export function verifyAuditReceipt(receipt, expected = {}) {
  const reject = (code, detail, status = 409) => {
    throw Object.assign(new Error(detail), { code, status });
  };

  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    reject("AUDIT_RECEIPT_INVALID", "Protected-row audit receipt is missing or malformed.", 400);
  }
  if (receipt.schemaVersion !== AUDIT_RECEIPT_SCHEMA_VERSION) {
    reject("AUDIT_RECEIPT_INVALID", "Unsupported audit receipt schemaVersion.", 400);
  }
  if (typeof receipt.receiptReference !== "string" || !SAFE_ID_PATTERN.test(receipt.receiptReference)) {
    reject("AUDIT_RECEIPT_INVALID", "Audit receiptReference is invalid.", 400);
  }
  if (typeof receipt.releaseSha !== "string" || !SHA_PATTERN.test(receipt.releaseSha)) {
    reject("AUDIT_RECEIPT_INVALID", "Audit receipt releaseSha must be a 40-character commit SHA.", 400);
  }
  if (typeof receipt.receiptDigest !== "string" || !DIGEST_PATTERN.test(receipt.receiptDigest)) {
    reject("AUDIT_RECEIPT_INVALID", "Audit receiptDigest must be a 64-character hex digest.", 400);
  }

  const expectedDigest = computeAuditReceiptDigest(receipt);
  if (expectedDigest !== receipt.receiptDigest) {
    reject("PARITY_VERIFICATION_MISMATCH", "Audit receipt cryptographic digest mismatch.", 409);
  }

  // Provenance & least-privilege DB verification
  const dbId = receipt.databaseIdentity;
  if (
    !dbId ||
    typeof dbId.database !== "string" ||
    !dbId.database.trim() ||
    typeof dbId.role !== "string" ||
    !dbId.role.trim() ||
    !["production", "isolated_test"].includes(dbId.classification) ||
    typeof dbId.hostDigest !== "string" ||
    !/^[a-f0-9]{16,64}$/.test(dbId.hostDigest)
  ) {
    reject("AUDIT_RECEIPT_INVALID", "Audit receipt databaseIdentity is incomplete.", 400);
  }
  if (
    dbId.transactionReadOnly !== "on" ||
    dbId.rolsuper !== false ||
    dbId.rolbypassrls !== false ||
    !Array.isArray(dbId.writableTables) ||
    dbId.writableTables.length > 0 ||
    !Array.isArray(dbId.privilegeFindings) ||
    dbId.privilegeFindings.length > 0 ||
    dbId.leastPrivilegeVerified !== true
  ) {
    reject(
      "AUDIT_LEAST_PRIVILEGE_REQUIRED",
      "Audit receipt did not execute under a verified non-superuser, non-bypassrls, read-only role.",
      409,
    );
  }

  // Inventory completeness check
  const inv = receipt.inventory;
  const candidateProtected = receipt.snapshots?.candidateProtected;
  if (!inv || !isValidTableSummaryMap(candidateProtected)) {
    reject("AUDIT_INVENTORY_INCOMPLETE", "Audit receipt protected-table snapshot map is missing or invalid.", 409);
  }
  const missingRequiredTables = REQUIRED_PROTECTED_AUDIT_TABLES.filter(
    (table) => !Object.hasOwn(candidateProtected, table),
  );
  if (
    missingRequiredTables.length > 0 ||
    inv.inventoryComplete !== true ||
    !Array.isArray(inv.missingRequiredTables) ||
    inv.missingRequiredTables.length > 0 ||
    inv.auditedTablesCount !== Object.keys(candidateProtected).length ||
    !Number.isInteger(inv.migrationCount) ||
    inv.migrationCount < 0
  ) {
    reject(
      "AUDIT_INVENTORY_INCOMPLETE",
      `Audit inventory is missing required protected tables (${missingRequiredTables.slice(0, 5).join(", ")}).`,
      409,
    );
  }
  if (computeProtectedSnapshotDigest(candidateProtected) !== receipt.snapshots.candidateDigest) {
    reject("PARITY_VERIFICATION_MISMATCH", "Candidate protected-row snapshot digest mismatch.", 409);
  }

  // Window & timestamp freshness checks
  const observedMs = Date.parse(String(receipt.observedAt ?? ""));
  const expiresMs = Date.parse(String(receipt.expiresAt ?? ""));
  const windowStartMs = Date.parse(String(receipt.window?.windowStart ?? ""));
  const windowEndMs = Date.parse(String(receipt.window?.windowEnd ?? ""));
  if (
    !Number.isFinite(observedMs) ||
    !Number.isFinite(expiresMs) ||
    expiresMs <= observedMs ||
    !Number.isFinite(windowStartMs) ||
    !Number.isFinite(windowEndMs) ||
    windowEndMs < windowStartMs
  ) {
    reject("AUDIT_RECEIPT_INVALID", "Audit receipt window timestamps are invalid.", 400);
  }

  const nowMs = typeof expected.nowMs === "number" ? expected.nowMs : Date.now();
  if (expected.enforceFreshness !== false) {
    if (observedMs > nowMs || expiresMs <= nowMs) {
      reject("STALE_EVIDENCE", "Protected-row audit receipt is expired or observed in the future.", 409);
    }
  }

  // Provenance check (distinct auditor/reviewer if reviewer specified)
  const prov = receipt.provenance;
  if (
    !prov ||
    typeof prov.auditorPrincipal !== "string" ||
    !SAFE_ID_PATTERN.test(prov.auditorPrincipal) ||
    !["DEDICATED_READONLY_CLI", "AUTHORITY_VERIFIED_CAPTURE"].includes(prov.captureSource)
  ) {
    reject("AUDIT_RECEIPT_INVALID", "Audit receipt provenance is incomplete.", 400);
  }
  if (prov.reviewerPrincipal !== null && prov.reviewerPrincipal !== undefined) {
    if (typeof prov.reviewerPrincipal !== "string" || !SAFE_ID_PATTERN.test(prov.reviewerPrincipal) || prov.reviewerPrincipal === prov.auditorPrincipal) {
      reject("INDEPENDENT_REVIEW_REQUIRED", "Audit receipt reviewer must be distinct from the auditor.", 403);
    }
  }

  // Baseline & comparison checks (when parity/context eligibility required)
  if (expected.requireParityEligibility !== false) {
    const baselineProtected = receipt.snapshots?.baselineProtected;
    if (
      receipt.window?.captureMode !== "BEFORE_AND_AFTER_COMPARISON" ||
      typeof receipt.baselineReference !== "string" ||
      !SAFE_ID_PATTERN.test(receipt.baselineReference) ||
      typeof receipt.baselineAt !== "string" ||
      !Number.isFinite(Date.parse(receipt.baselineAt)) ||
      Date.parse(receipt.baselineAt) > observedMs ||
      !isValidTableSummaryMap(baselineProtected) ||
      receipt.snapshots?.baselineDigest !== computeProtectedSnapshotDigest(baselineProtected)
    ) {
      reject("AUDIT_BASELINE_MISSING", "Audit receipt lacks an authentic pre-deployment baseline snapshot.", 409);
    }

    const documentedChangesAuthorized = Boolean(
      receipt.comparison?.documentedChangeReference &&
        receipt.comparison?.documentedChangeReason &&
        prov.reviewerPrincipal &&
        prov.reviewerPrincipal !== prov.auditorPrincipal,
    );
    const recomputed = evaluateAuditComparison(baselineProtected, candidateProtected, {
      releaseSha: receipt.releaseSha,
      documentedOperationalChanges: receipt.comparison?.documentedOperationalChanges ?? [],
      documentedChangeReference: receipt.comparison?.documentedChangeReference,
      documentedChangeReason: receipt.comparison?.documentedChangeReason,
      documentedChangesAuthorized,
      boundedOperationalEvidence: receipt.comparison?.boundedOperationalEvidence ?? null,
      migrationWindow: {
        baselineMigrationCount: inv.baselineMigrationCount,
        baselineLatestMigration: inv.baselineLatestMigration,
        baselineDbObservedAt: inv.baselineDbObservedAt,
        candidateMigrationCount: inv.migrationCount,
        candidateLatestMigration: inv.latestMigration,
        candidateDbObservedAt: dbId.dbObservedAt,
      },
    });

    if (
      receipt.comparison?.baselinePresent !== true ||
      receipt.comparison?.unchanged !== recomputed.unchanged ||
      receipt.comparison?.eligibleForParity !== recomputed.eligibleForParity ||
      JSON.stringify([...receipt.comparison.changedTables].sort()) !== JSON.stringify(recomputed.changedTables) ||
      JSON.stringify([...(receipt.comparison.unexpectedChangedTables ?? [])].sort()) !==
        JSON.stringify(recomputed.unexpectedChangedTables) ||
      JSON.stringify([...receipt.comparison.addedTables].sort()) !== JSON.stringify(recomputed.addedTables) ||
      JSON.stringify([...receipt.comparison.removedTables].sort()) !== JSON.stringify(recomputed.removedTables)
    ) {
      reject("PARITY_VERIFICATION_MISMATCH", "Audit comparison summary does not match stored snapshot diff.", 409);
    }

    if (!recomputed.eligibleForParity) {
      reject(
        "AUDIT_PROTECTED_CHANGES_UNVERIFIED",
        `Protected tables changed without an authorized documented operational change window (${recomputed.unexpectedChangedTables.concat(recomputed.addedTables, recomputed.removedTables).join(", ")}).`,
        409,
      );
    }
  }

  // Caller expectation checks
  if (expected.releaseSha && receipt.releaseSha !== expected.releaseSha) {
    reject("PARITY_VERIFICATION_MISMATCH", "Audit receipt release SHA does not match target release SHA.", 409);
  }
  if (expected.classification && dbId.classification !== expected.classification) {
    reject("PARITY_VERIFICATION_MISMATCH", "Audit receipt database classification does not match required environment.", 409);
  }
  if (expected.database && dbId.database !== expected.database) {
    reject("PARITY_VERIFICATION_MISMATCH", "Audit receipt database name does not match expected database identity.", 409);
  }
  if (expected.reference && receipt.receiptReference !== expected.reference && receipt.receiptDigest !== expected.reference) {
    reject("PARITY_VERIFICATION_MISMATCH", "Audit receipt does not match requested reference or digest.", 409);
  }
  if (expected.deployments) {
    const dep = receipt.deployments;
    const exp = expected.deployments;
    if (
      !dep ||
      (exp.vercelDeploymentId && dep.vercelDeploymentId !== exp.vercelDeploymentId) ||
      (exp.webDeploymentId && dep.webDeploymentId !== exp.webDeploymentId) ||
      (exp.operationsDeploymentId && dep.operationsDeploymentId !== exp.operationsDeploymentId) ||
      (exp.queryDeploymentId && dep.queryDeploymentId !== exp.queryDeploymentId) ||
      (exp.releaseAuthorityDeploymentId && dep.releaseAuthorityDeploymentId !== exp.releaseAuthorityDeploymentId)
    ) {
      reject("PARITY_VERIFICATION_MISMATCH", "Audit receipt deployment IDs do not match requested parity deployments.", 409);
    }
  }

  return receipt;
}

export function hashAuditHost(hostOrPort) {
  return createHash("sha256").update(String(hostOrPort ?? "")).digest("hex").slice(0, 16);
}
