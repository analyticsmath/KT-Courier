import { spawnSync } from "node:child_process";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { assertSuccess, findAvailableLoopbackPort, runCompose, runDocker, safeError, safeLog, waitForServiceHealth } from "./docker-common.mjs";
import { vitestJsonReporterArgs } from "./safe-postgres-runner.mjs";
const projectName = `kt-couriers-closure-${Date.now()}-${process.pid}`;
const port = await findAvailableLoopbackPort();
const env = { ...process.env, NODE_ENV: "test", KT_RUNTIME_ENV: "e2e", KT_ALLOW_ISOLATED_POSTGRES_TESTS: "1", KT_NETWORK_DISABLED: "true", EMAIL_PROVIDER: "console", PAYSTACK_ACTIVE: "false", POSTGRES_DB: "kt_launch_test", POSTGRES_USER: "kt_closure_test", POSTGRES_PASSWORD: "disposable_closure_only", POSTGRES_PORT: String(port), DATABASE_URL: `postgresql://kt_closure_test:disposable_closure_only@127.0.0.1:${port}/kt_launch_test?schema=public`, SHADOW_DATABASE_URL: `postgresql://kt_closure_test:disposable_closure_only@127.0.0.1:${port}/kt_launch_test_shadow?schema=public`, KT_DATABASE_CLASSIFICATION: "development" };
const files = ["tests/integration/driver-profile-atomicity.integration.test.ts", "tests/integration/commission-system.integration.test.ts", "tests/integration/production-closure.integration.test.ts", "tests/integration/required-domain-notifications.integration.test.ts", "tests/integration/guest-contact-verification.integration.test.ts", "tests/integration/checkout-legal-evidence.integration.test.ts", "tests/integration/dashboard-addresses.integration.test.ts", "tests/integration/email-delivery-recovery.integration.test.ts", "tests/integration/security-notification-outbox.integration.test.ts", "tests/integration/paystack-webhook-concurrency.integration.test.ts"];
files.push("tests/integration/promotion-checkout-postgres.integration.test.ts");
files.push("tests/phase-b/private-media-vehicle-postgres.test.ts");
files.push("tests/integration/checkout-owner-resume.integration.test.ts");
files.push("tests/integration/storefront-editorial-atomicity.integration.test.ts");
files.push("tests/integration/driver-earning-canonical-postgres.integration.test.ts");
files.push("tests/integration/driver-registration-code.integration.test.ts");
files.push("tests/integration/delivery-otp-atomicity.integration.test.ts");
files.push("tests/integration/marketplace-reservation-expiry.integration.test.ts");
files.push("tests/integration/owner-approved-gauteng-coverage.integration.test.ts");
files.push("tests/integration/owner-selected-commission-defaults.integration.test.ts");
files.push("tests/integration/owner-operational-activation.integration.test.ts");
files.push("tests/integration/inventory-location.integration.test.ts");
files.push("tests/integration/vendor-publication.integration.test.ts");
files.push("tests/integration/vendor-signup-concurrency.integration.test.ts");
files.push("tests/integration/store-seller-identity.integration.test.ts");
files.push("tests/integration/store-earning-canonical-postgres.integration.test.ts");
files.push("tests/integration/owner-withdrawal-canonical-postgres.integration.test.ts");
files.push("tests/integration/catalog-listing-draft-postgres.integration.test.ts");
files.push("tests/integration/business-employee-postgres.integration.test.ts");
files.push("tests/integration/catalog-permission-bootstrap-postgres.integration.test.ts");
files.push("tests/integration/processor-lease-canonical-postgres.integration.test.ts");
files.push("tests/integration/verified-payment-consumer-concurrency.integration.test.ts");
files.push("tests/integration/business-support-denial.integration.test.ts");
files.push("tests/phase-b/privacy-dsar-retention-postgres.test.ts", "tests/phase-b/privacy-location-security-postgres.test.ts", "tests/phase-b/privacy-policy-final-postgres.test.ts", "tests/phase-b/privacy-marketing-cookie-preferences-postgres.test.ts");
files.push("tests/integration/catalog-product-import.integration.test.ts");
files.push("tests/integration/ordinary-referral-queue.integration.test.ts");
files.push("tests/integration/ordinary-referral-signup.integration.test.ts");
files.push("tests/integration/customer-loyalty-persisted.integration.test.ts");
files.push("tests/integration/report-cancellation-postgres.integration.test.ts");
files.push("tests/integration/promotion-expiry-postgres.integration.test.ts");
files.push("tests/integration/advertising-click-binding-postgres.integration.test.ts");
files.push("tests/integration/qualification-confirmation-postgres.integration.test.ts");
files.push("tests/integration/promoter-account.integration.test.ts");
files.push("tests/integration/promoter-attribution.integration.test.ts");
files.push("tests/integration/promoter-code.integration.test.ts");
files.push("tests/integration/promoter-earning.integration.test.ts");
files.push("tests/integration/promoter-fraud.integration.test.ts");
files.push("tests/integration/promoter-invariants.integration.test.ts");
files.push("tests/integration/promoter-program.integration.test.ts");
files.push("tests/integration/promoter-qualification.integration.test.ts");
files.push("tests/integration/promoter-reconciliation.integration.test.ts");
files.push("tests/integration/parcel-collection-capacity.integration.test.ts");
files.push("tests/integration/promoter-reversal.integration.test.ts");
files.push("tests/integration/promoter-wallet.integration.test.ts");
files.push("tests/integration/developer-credential-expiry-postgres.integration.test.ts");
files.push("tests/integration/developer-webhook-claim-postgres.integration.test.ts");
files.push("tests/integration/subscription-cycle-boundary-postgres.integration.test.ts");
files.push("tests/integration/parcel-wallet-split-retry-postgres.integration.test.ts");
files.push("tests/integration/store-go-live-certification.integration.test.ts");
files.push("tests/integration/store-live-two-reviewer.integration.test.ts");
files.push("tests/integration/vendor-onboarding-v001-v004-closure.integration.test.ts");
files.push("tests/integration/phase-a-p0-closure-postgres.integration.test.ts");
files.push("tests/integration/phase-b-commerce-closure-postgres.integration.test.ts");
files.push("tests/integration/phase-c-domain-closure-postgres.integration.test.ts");
files.push("tests/integration/phase-d-processors-and-governance-postgres.integration.test.ts");
files.push("tests/integration/l01-l02-coverage-and-suburb.integration.test.ts");
files.push("tests/integration/client-contract-gaps-postgres.integration.test.ts");
files.push("tests/integration/courier-payment-cod-expiry-closure.integration.test.ts");
files.push("tests/integration/p0-shipment-documents-and-tracking-postgres.integration.test.ts");
files.push("tests/integration/audit-remediation-closure.integration.test.ts");
files.push("tests/integration/admin-customer-wallet-grant.integration.test.ts");
files.push("tests/integration/resend-lease-race-postgres.integration.test.ts");
files.push("tests/integration/qa-carry03-recovery-and-packaging.integration.test.ts");
files.push("tests/integration/driver-engagement-classification.integration.test.ts");
files.push("tests/integration/driver-customer-reviews.integration.test.ts");
files.push("tests/integration/driver-cash-batch-remittance.integration.test.ts");
const isolatedAuditSuites = [
  ["store_policy", "tests/integration/store-policy-publication.integration.test.ts"],
  ["marketing_revenue", "tests/phase-b/managed-marketing-revenue-reporting-postgres.test.ts"],
  ["customer_notifications", "tests/integration/customer-order-notifications.integration.test.ts"],
  ["cash_proof", "tests/integration/driver-cash-proof-limit.integration.test.ts"],
  ["courier_tariffs", "tests/integration/marketplace-checkout-courier-tariffs.integration.test.ts"],
  ["qa_lane", "tests/integration/qa-acceptance-lane-postgres.integration.test.ts"],
];
const selection = process.argv.slice(2);
if (selection.length && (selection.length !== 1 || !["--verified-consumer-regression", "--authority-regressions", "--onboarding-regressions", "--wallet-split-regression"].includes(selection[0]))) throw new Error("Unsupported closure regression selection.");
const selectedFiles = selection[0] === "--verified-consumer-regression" ? ["tests/integration/verified-payment-consumer-concurrency.integration.test.ts"] : selection[0] === "--authority-regressions" ? ["tests/integration/catalog-permission-bootstrap-postgres.integration.test.ts", "tests/integration/paystack-webhook-concurrency.integration.test.ts", "tests/integration/business-support-denial.integration.test.ts"] : selection[0] === "--onboarding-regressions" ? ["tests/integration/driver-registration-code.integration.test.ts"] : selection[0] === "--wallet-split-regression" ? ["tests/integration/parcel-wallet-split-retry-postgres.integration.test.ts", "tests/integration/store-go-live-certification.integration.test.ts", "tests/integration/store-live-two-reviewer.integration.test.ts"] : files;
let failed = false; let started = false;
try {
  // The database URL is constructed here; a supplied production URL is never used.
  assertSuccess(runDocker(["info"], { timeout: 20000 }), "Docker availability");
  started = true;
  assertSuccess(runCompose(["up", "-d", "db"], { projectName, env }), "Disposable database startup");
  if (await waitForServiceHealth("db", { projectName, env, timeoutMs: 120000 }) !== "healthy") throw new Error("Disposable database unhealthy.");
  assertSuccess(runCompose(["run", "--build", "--rm", "migrate"], { projectName, env }), "Disposable migrations");
  mkdirSync("output/production-closure", { recursive: true });
  const reportEnv = {
    ...env,
    KT_VITEST_JSON_REPORT_PATH: env.KT_VITEST_JSON_REPORT_PATH || "output/production-closure/postgres.json",
  };
  const finalReportPath = path.resolve(reportEnv.KT_VITEST_JSON_REPORT_PATH);
  const isolatedInitialization = selection.length === 0;
  const mainReportPath = isolatedInitialization
    ? path.resolve("output/production-closure/closure-main-vitest.json")
    : finalReportPath;
  const mainReportEnv = { ...reportEnv, KT_VITEST_JSON_REPORT_PATH: mainReportPath };
  const result = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--config", "vitest.integration.config.ts", ...selectedFiles, ...vitestJsonReporterArgs(mainReportEnv)], { env: mainReportEnv, stdio: "inherit", shell: false });
  if (result.status !== 0) throw new Error("Closure PostgreSQL tests failed.");
  const mainSummary = JSON.parse(readFileSync(mainReportPath, "utf8"));
  let summary = mainSummary;
  if (isolatedInitialization) {
    const databaseName = "kt_launch_client_initialization_test";
    assertSuccess(runCompose(["exec", "-T", "db", "psql", "-v", "ON_ERROR_STOP=1", "-U", env.POSTGRES_USER, "-d", "postgres", "-c", `CREATE DATABASE ${databaseName} OWNER ${env.POSTGRES_USER}`], { projectName, env }), "Reviewed client initialization disposable database creation");
    const databaseUrl = `postgresql://${env.POSTGRES_USER}:${env.POSTGRES_PASSWORD}@127.0.0.1:${port}/${databaseName}?schema=public`;
    const initializationEnv = {
      ...env,
      DATABASE_URL: databaseUrl,
      DIRECT_URL: databaseUrl,
      SHADOW_DATABASE_URL: `postgresql://${env.POSTGRES_USER}:${env.POSTGRES_PASSWORD}@127.0.0.1:${port}/${databaseName}_shadow?schema=public`,
      KT_ALLOW_ISOLATED_POSTGRES_TESTS: "1",
      KT_NETWORK_DISABLED: "true",
    };
    const migration = spawnSync(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "deploy"], { cwd: process.cwd(), env: initializationEnv, stdio: "inherit", shell: false, timeout: 240_000 });
    assertSuccess(migration, "Reviewed client initialization isolated database migrations");
    const initializationReportPath = path.resolve("output/production-closure/reviewed-client-initialization-vitest.json");
    const initializationReportEnv = { ...initializationEnv, KT_VITEST_JSON_REPORT_PATH: initializationReportPath };
    const initializationResult = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--config", "vitest.integration.config.ts", "tests/integration/reviewed-client-initialization.integration.test.ts", ...vitestJsonReporterArgs(initializationReportEnv)], { cwd: process.cwd(), env: initializationReportEnv, stdio: "inherit", shell: false, timeout: 180_000 });
    if (initializationResult.status !== 0) throw new Error("Reviewed client initialization PostgreSQL test failed in its isolated database.");
    const initializationSummary = JSON.parse(readFileSync(initializationReportPath, "utf8"));
    if (initializationSummary.numTotalTests !== 1 || initializationSummary.numPassedTests !== 1 || initializationSummary.numFailedTests !== 0 || initializationSummary.numPendingTests !== 0 || initializationSummary.numTodoTests !== 0) throw new Error("Reviewed client initialization must execute and pass its exact single case without skips.");
    const evidenceProfiles = {
      "tests/integration/reviewed-client-initialization.integration.test.ts": {
        databaseName,
        databaseHostClass: "loopback",
        runtimeEnvironment: initializationEnv.KT_RUNTIME_ENV,
        networkDisabled: initializationEnv.KT_NETWORK_DISABLED === "true",
        isolatedPostgresTestsAllowed: initializationEnv.KT_ALLOW_ISOLATED_POSTGRES_TESTS === "1",
        migrationsDeployed: true,
      },
    };
    summary = {
      ...mainSummary,
      numTotalTests: mainSummary.numTotalTests + initializationSummary.numTotalTests,
      numPassedTests: mainSummary.numPassedTests + initializationSummary.numPassedTests,
      numFailedTests: mainSummary.numFailedTests + initializationSummary.numFailedTests,
      numPendingTests: mainSummary.numPendingTests + initializationSummary.numPendingTests,
      numTodoTests: mainSummary.numTodoTests + initializationSummary.numTodoTests,
      testResults: [...mainSummary.testResults, ...initializationSummary.testResults],
      evidenceProfiles,
    };
    // Audit regressions intentionally mutate global policies and unique proof data.
    // Give each a fresh migrated database within this already-disposable container.
    // Never run these against the deployment database or weaken their assertions.
    for (const [key, testFile] of isolatedAuditSuites) {
      const name = "kt_audit_" + key + "_test";
      assertSuccess(runCompose(["exec", "-T", "db", "psql", "-v", "ON_ERROR_STOP=1", "-U", env.POSTGRES_USER, "-d", "postgres", "-c", `CREATE DATABASE ${name} OWNER ${env.POSTGRES_USER}`], { projectName, env }), `Audit ${key} database creation`);
      const url = `postgresql://${env.POSTGRES_USER}:${env.POSTGRES_PASSWORD}@127.0.0.1:${port}/${name}?schema=public`;
      const auditReport = path.resolve(`output/production-closure/audit-${key}-vitest.json`);
      const auditEnv = { ...initializationEnv, DATABASE_URL: url, DIRECT_URL: url, POSTGRES_DB: name, KT_AUDIT_REGRESSION_SUITE: key,
        SHADOW_DATABASE_URL: `postgresql://${env.POSTGRES_USER}:${env.POSTGRES_PASSWORD}@127.0.0.1:${port}/${name}_shadow?schema=public`,
        KT_VITEST_JSON_REPORT_PATH: auditReport };
      assertSuccess(spawnSync(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "deploy"], { env: auditEnv, stdio: "inherit", timeout: 240_000 }), `Audit ${key} migrations`);
      assertSuccess(spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--config", "vitest.integration.config.ts", testFile, ...vitestJsonReporterArgs(auditEnv)], { env: auditEnv, stdio: "inherit", timeout: 300_000 }), `Audit ${key} regression`);
      const report = JSON.parse(readFileSync(auditReport, "utf8"));
      if (key === "marketing_revenue" && report.numTotalTests !== 3) throw new Error("All three managed revenue and reconciliation regressions are required.");
      if (!report.numTotalTests || report.numPassedTests !== report.numTotalTests || report.numFailedTests || report.numPendingTests || report.numTodoTests || report.testResults.length !== 1) {
        throw new Error(`Audit ${key} must execute all its assertions without skips.`);
      }
      summary = { ...summary, numTotalTests: summary.numTotalTests + report.numTotalTests,
        numPassedTests: summary.numPassedTests + report.numPassedTests,
        testResults: [...summary.testResults, ...report.testResults] };
    }
    writeFileSync(finalReportPath, JSON.stringify(summary, null, 2));
    const passedFiles = summary.testResults.filter((testFile) => testFile.status === "passed").length;
    console.log(`Test Files ${passedFiles} passed (${summary.testResults.length})`);
    console.log(`Tests ${summary.numPassedTests} passed (${summary.numTotalTests})`);
  }
  if (!summary.numTotalTests || summary.numPendingTests || summary.numTodoTests || summary.testResults.some((suite) => suite.assertionResults.some((test) => ["pending", "todo", "skipped", "disabled"].includes(test.status)))) throw new Error("Release-critical tests were skipped or not discovered.");
  safeLog(`Closure PostgreSQL proof: ${summary.numPassedTests} passed; zero skipped.`);
} catch (error) { failed = true; safeError(error instanceof Error ? error.message : "Closure integration failed."); }
finally { if (started) { const result = runCompose(["down", "-v", "--remove-orphans"], { projectName, env, timeout: 30000 }); if (result.status !== 0) { failed = true; safeError("Disposable cleanup failed."); } } }
process.exitCode = failed ? 1 : 0;
