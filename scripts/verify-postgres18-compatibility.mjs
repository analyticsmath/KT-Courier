import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { STOREFRONT_INTEGRATION_TEST_COUNT } from "./e2e-runner-policy.mjs";
import { Prisma, PrismaClient } from "@prisma/client";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputRoot = path.resolve(repositoryRoot, "output/production-closure");
export const POSTGRES18_COMPATIBILITY_STAGES = Object.freeze({
  paymentFoundation: {
    reportPath: "output/production-closure/pg18-payment-foundation-vitest.json",
    receiptPath: "output/production-closure/pg18-payment-foundation-compatibility.json",
    expectedTests: 12,
    expectedFiles: [
      "payment-attempt.integration.test.ts",
      "payment-concurrency.integration.test.ts",
      "payment-invariants.integration.test.ts",
      "payment-preparation.integration.test.ts",
    ],
    expectedDatabase: /^kt_phase10_payment_\d+$/,
    expectedProject: /^kt-couriers-phase10-payment-disposable-\d+-\d+$/,
  },
  storefront: {
    reportPath: "output/production-closure/pg18-storefront-vitest.json",
    receiptPath: "output/production-closure/pg18-storefront-compatibility.json",
    expectedTests: STOREFRONT_INTEGRATION_TEST_COUNT,
    expectedFiles: [
      "storefront-cache-events.integration.test.ts",
      "storefront-country-parity.integration.test.ts",
      "storefront-editorial-atomicity.integration.test.ts",
      "storefront-facets.integration.test.ts",
      "storefront-invariants.integration.test.ts",
      "storefront-location.integration.test.ts",
      "storefront-postgres-real.integration.test.ts",
      "storefront-projection.integration.test.ts",
      "storefront-publication-withdrawal.integration.test.ts",
      "storefront-search.integration.test.ts",
      "storefront-seo.integration.test.ts",
    ],
    expectedDatabase: /^kt_launch_test_pg18$/,
  },
});

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

function gitValue(args) {
  const result = spawnSync("git", args, { cwd: repositoryRoot, encoding: "utf8" });
  requireCondition(result.status === 0, "Could not bind PostgreSQL 18 evidence to the checked-out source.");
  return result.stdout.trim();
}

function workingTreeClean() {
  const result = spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: repositoryRoot, encoding: "utf8" });
  requireCondition(result.status === 0, "Could not inspect source cleanliness.");
  return !result.stdout.trim();
}

function validateVitestReport(stageConfig, report) {
  const testResults = Array.isArray(report?.testResults) ? report.testResults : [];
  const files = [...new Set(testResults.map((result) => path.basename(result.name ?? "")))].sort();
  const inventory = testResults.flatMap((result) => (result.assertionResults ?? []).map((assertion) => ({
    file: path.basename(result.name ?? ""),
    title: assertion.fullName ?? assertion.title ?? "",
    status: assertion.status,
  }))).sort((left, right) => (left.file + "\0" + left.title).localeCompare(right.file + "\0" + right.title));

  requireCondition(report?.numTotalTests === stageConfig.expectedTests, "PostgreSQL 18 test count changed or was not discovered.");
  requireCondition(report?.numPassedTests === stageConfig.expectedTests, "PostgreSQL 18 suite did not pass every expected test.");
  requireCondition(report?.numFailedTests === 0, "PostgreSQL 18 suite has failed tests.");
  requireCondition(report?.numPendingTests === 0 && report?.numTodoTests === 0, "PostgreSQL 18 suite has pending or todo tests.");
  requireCondition(files.length === stageConfig.expectedFiles.length, "PostgreSQL 18 suite file count changed.");
  requireCondition(files.every((file, index) => file === stageConfig.expectedFiles[index]), "PostgreSQL 18 suite file inventory changed.");
  requireCondition(inventory.length === stageConfig.expectedTests && inventory.every((item) => item.status === "passed"), "PostgreSQL 18 executed test inventory is incomplete or not fully passed.");
  requireCondition(testResults.every((result) => result.status === "passed"), "PostgreSQL 18 has a non-passing test file.");
  return { testsExpected: stageConfig.expectedTests, testsPassed: report.numPassedTests, testsFailed: report.numFailedTests, testsSkipped: report.numPendingTests + report.numTodoTests, files, inventory };
}

export { validateVitestReport };

async function runCompatibilityVerification(stage) {
if (!POSTGRES18_COMPATIBILITY_STAGES[stage]) throw new Error("Use paymentFoundation or storefront as the PostgreSQL 18 compatibility stage.");
const config = POSTGRES18_COMPATIBILITY_STAGES[stage];
requireCondition(process.env.KT_PG18_COMPATIBILITY_APPROVED === "true", "PostgreSQL 18 compatibility evidence requires the explicit isolated-suite approval flag.");
requireCondition(process.env.KT_EXPECTED_POSTGRES_MAJOR === "18", "PostgreSQL 18 compatibility evidence requires the expected-major guard.");
requireCondition(process.env.KT_NETWORK_DISABLED === "true", "PostgreSQL 18 compatibility evidence requires offline execution.");
const databaseUrl = process.env.DATABASE_URL;
requireCondition(typeof databaseUrl === "string" && databaseUrl.length > 0, "Disposable PostgreSQL URL is missing.");
const parsedUrl = new URL(databaseUrl);
requireCondition(["postgres", "postgresql"].includes(parsedUrl.protocol.replace(":", "").toLowerCase()), "PostgreSQL 18 compatibility evidence requires PostgreSQL URLs.");
requireCondition(["localhost", "127.0.0.1", "::1"].includes(parsedUrl.hostname.toLowerCase()), "PostgreSQL 18 compatibility evidence cannot connect to a remote database.");
requireCondition(config.expectedDatabase.test(decodeURIComponent(parsedUrl.pathname.replace(/^\//, ""))), "PostgreSQL 18 compatibility evidence received an unexpected disposable database name.");
if (config.expectedProject) requireCondition(config.expectedProject.test(process.env.KT_SMOKE_PROJECT_NAME ?? ""), "Payment foundation PostgreSQL 18 run did not use its disposable Compose project.");

const expectedSha = gitValue(["rev-parse", "HEAD"]);
const expectedTree = gitValue(["rev-parse", "HEAD^{tree}"]);
const initialWorkingTreeClean = workingTreeClean();
requireCondition(initialWorkingTreeClean, "PostgreSQL 18 evidence requires a clean exact-source checkout.");
const reportPath = path.resolve(repositoryRoot, process.env.KT_VITEST_JSON_REPORT_PATH ?? config.reportPath);
const reportRootRelative = path.relative(outputRoot, reportPath);
requireCondition(reportRootRelative && !reportRootRelative.startsWith("..") && !path.isAbsolute(reportRootRelative), "PostgreSQL 18 Vitest report must remain under output/production-closure.");
requireCondition(existsSync(reportPath), "PostgreSQL 18 Vitest JSON report is missing.");
const testSummary = validateVitestReport(config, JSON.parse(readFileSync(reportPath, "utf8")));

const prisma = new PrismaClient();
let databaseEvidence;
try {
  const [identityRows, extensionRows, migrationRows] = await Promise.all([
    prisma.$queryRaw`SELECT current_database() AS database_name, current_user AS database_role, current_schema() AS schema_name, current_setting('server_version_num')::integer AS server_version_num`,
    prisma.$queryRaw`SELECT extname FROM pg_extension ORDER BY extname`,
    prisma.$queryRaw`SELECT migration_name, checksum, finished_at, rolled_back_at FROM "_prisma_migrations" ORDER BY migration_name`,
  ]);
  const identity = identityRows[0];
  requireCondition(identity?.database_name === decodeURIComponent(parsedUrl.pathname.replace(/^\//, "")), "Connected PostgreSQL database differs from the configured disposable target.");
  requireCondition(Math.floor(Number(identity.server_version_num) / 10_000) === 18, "Connected server is not PostgreSQL 18.");
  const extensions = extensionRows.map((row) => row.extname).sort();
  const requiredExtensions = ["btree_gist", "pg_trgm", "unaccent"];
  requireCondition(requiredExtensions.every((extension) => extensions.includes(extension)), "PostgreSQL 18 schema is missing a required extension.");

  const expectedMigrations = readdirSync(path.join(repositoryRoot, "prisma", "migrations"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const appliedMigrations = migrationRows.filter((row) => row.finished_at && !row.rolled_back_at).map((row) => row.migration_name).sort();
  const unresolvedMigrations = migrationRows.filter((row) => !row.finished_at && !row.rolled_back_at).map((row) => row.migration_name);
  requireCondition(unresolvedMigrations.length === 0, "PostgreSQL 18 migration history has unresolved migrations.");
  requireCondition(expectedMigrations.length === appliedMigrations.length && expectedMigrations.every((name, index) => name === appliedMigrations[index]), "PostgreSQL 18 migration history does not match the checked-in migration set.");

  const migrationStatus = spawnSync(process.execPath, [path.join("node_modules", "prisma", "build", "index.js"), "migrate", "status"], {
    cwd: repositoryRoot,
    env: process.env,
    encoding: "utf8",
    timeout: 120_000,
  });
  requireCondition(migrationStatus.status === 0, "Prisma migrate status failed on PostgreSQL 18.");
  databaseEvidence = {
    databaseName: identity.database_name,
    databaseRole: identity.database_role,
    schemaName: identity.schema_name,
    serverVersionNum: Number(identity.server_version_num),
    postgresMajor: 18,
    extensions,
    requiredExtensions,
    migrationCount: appliedMigrations.length,
    migrationHistorySha256: createHash("sha256").update(migrationRows.filter((row) => row.finished_at && !row.rolled_back_at).map((row) => `${row.migration_name}:${row.checksum}`).join("\n")).digest("hex"),
    prismaMigrationStatus: migrationStatus.stdout.trim(),
    prismaClientVersion: Prisma.prismaVersion.client,
    prismaEngineVersion: Prisma.prismaVersion.engine,
  };
} finally {
  await prisma.$disconnect();
}

const endingWorkingTreeClean = workingTreeClean();
requireCondition(gitValue(["rev-parse", "HEAD"]) === expectedSha && gitValue(["rev-parse", "HEAD^{tree}"]) === expectedTree, "Source changed during PostgreSQL 18 evidence collection.");
requireCondition(endingWorkingTreeClean, "Source checkout became dirty during PostgreSQL 18 evidence collection.");

mkdirSync(outputRoot, { recursive: true });
const destination = path.resolve(repositoryRoot, process.env.KT_PG18_RECEIPT_PATH ?? config.receiptPath);
const destinationRelative = path.relative(outputRoot, destination);
requireCondition(destinationRelative && !destinationRelative.startsWith("..") && !path.isAbsolute(destinationRelative), "PostgreSQL 18 receipt must remain under output/production-closure.");
const receipt = {
  schemaVersion: 1,
  stage,
  status: "PASS",
  verification: "ISOLATED_POSTGRESQL_18_COMPATIBILITY",
  commitSha: expectedSha,
  sourceTreeSha: expectedTree,
  sourceBinding: "EXACT_COMMIT",
  initialWorkingTreeClean,
  endingWorkingTreeClean,
  database: databaseEvidence,
  prismaClient: "@prisma/client",
  testSummary,
  vitestJsonReportPath: path.relative(repositoryRoot, reportPath).replaceAll("\\", "/"),
};
writeFileSync(destination, JSON.stringify(receipt, null, 2));
console.log("POSTGRES18_COMPATIBILITY_RECEIPT=" + path.relative(repositoryRoot, destination).replaceAll("\\", "/"));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCompatibilityVerification(process.argv[2]).catch((error) => {
    console.error(error instanceof Error ? error.message : "PostgreSQL 18 compatibility verification failed.");
    process.exitCode = 1;
  });
}
