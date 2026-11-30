import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { discoveredBrowserTests } from "./phase1-browser-plan.mjs";
import {
  ciBrowserCertificationArgs,
  ciBrowserPlaywrightArgs,
  REQUIRED_CI_BROWSER_SELECTIONS,
  REQUIRED_CI_STOREFRONT_INTEGRATION,
} from "./e2e-runner-policy.mjs";

const mode = process.argv[2];
const stageName = mode === "preflight" ? process.argv[3] : mode;
const outputRoot = path.resolve("output/production-closure");

function requireCondition(condition, message) {
  if (!condition) throw new Error(message);
}

function sameArray(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length &&
    actual.every((value, index) => value === expected[index]);
}

function verifySource(receipt, expectedSha, expectedTree) {
  requireCondition(/^[a-f0-9]{40}$/.test(expectedSha ?? ""), "Expected workflow checkout SHA is missing.");
  requireCondition(receipt?.commitSha === expectedSha, "Receipt SHA does not match the workflow checkout.");
  requireCondition(receipt?.sourceTreeSha === expectedTree, "Receipt tree does not match the workflow checkout.");
  requireCondition(receipt?.sourceBinding === "EXACT_COMMIT", "Receipt is not bound to an exact clean commit.");
  requireCondition(receipt?.initialWorkingTreeClean === true && receipt?.endingWorkingTreeClean === true, "Receipt checkout was dirty before or after execution.");
  requireCondition(receipt?.process?.exitCode === 0 && receipt?.status === "PASS", "Required stage process or exact-source receipt failed.");
}

function verifyCounts(receipt, expectedTests, expectedFiles) {
  requireCondition(receipt.testsExpected === expectedTests, "Preflight test count changed or was zero.");
  requireCondition(receipt.testsExecuted === expectedTests, "Executed test count does not match the reviewed selection.");
  requireCondition(receipt.testsPassed === expectedTests, "Required tests did not all pass.");
  requireCondition(receipt.testsFailed === 0, "Required stage has failed tests.");
  requireCondition(receipt.testsSkipped === 0, "Required stage has skipped, todo, or pending tests.");
  requireCondition(receipt.testsFlaky === 0, "Required stage has flaky tests.");
  if (expectedFiles !== null) {
    const last = receipt.executions?.at(-1);
    const fileCount = last?.runner === "vitest" ? last.testFiles?.passed : null;
    if (fileCount !== null) requireCondition(fileCount === expectedFiles, "Executed test file count does not match the reviewed inventory.");
  }
}

function browserInventory(suites, output = []) {
  for (const suite of suites ?? []) {
    for (const spec of suite.specs ?? []) {
      for (const testCase of spec.tests ?? []) {
        output.push({
          file: path.basename(spec.file ?? suite.file ?? ""),
          title: spec.title,
          project: testCase.projectName ?? testCase.projectId ?? null,
        });
      }
    }
    browserInventory(suite.suites, output);
  }
  return output;
}

export function validateCiBrowserPreflight(stageName, report, expectedSha, expectedTree, actualArguments) {
  const selection = REQUIRED_CI_BROWSER_SELECTIONS[stageName];
  requireCondition(Boolean(selection), "Unknown required browser discovery stage.");
  requireCondition(/^[a-f0-9]{40}$/.test(expectedSha ?? ""), "Expected workflow checkout SHA is missing.");
  requireCondition(report?.errors?.length === 0, "Browser preflight discovery reported errors.");
  const discoveredTests = discoveredBrowserTests(report);
  const inventory = browserInventory(report.suites).sort((left, right) =>
    (left.file + "\0" + left.project + "\0" + left.title).localeCompare(right.file + "\0" + right.project + "\0" + right.title));
  const discoveredFiles = [...new Set(inventory.map((item) => item.file))].sort();
  const discoveredProjects = [...new Set(inventory.map((item) => item.project))].sort();
  const discoveredTitles = inventory.map((item) => item.title).sort();
  const expectedFiles = selection.specs.length
    ? selection.specs.map((spec) => path.basename(spec)).sort()
    : null;
  const expectedProjects = [...selection.projects].sort();

  requireCondition(discoveredTests === selection.expectedTests, "Browser discovery count changed or was zero.");
  requireCondition(discoveredFiles.length === selection.expectedFiles, "Browser discovery file count changed.");
  requireCondition(!expectedFiles || sameArray(discoveredFiles, expectedFiles), "Browser discovery selected missing or unexpected files.");
  requireCondition(sameArray(discoveredProjects, expectedProjects), "Browser discovery selected the wrong Playwright projects.");
  requireCondition(!selection.expectedTitles || sameArray(discoveredTitles, [...selection.expectedTitles].sort()), "Browser discovery selected missing, duplicated, or unexpected test titles.");
  requireCondition(sameArray(actualArguments, [...ciBrowserPlaywrightArgs(selection), "--list", "--reporter=json"]), "Browser discovery did not use the reviewed project/file selection.");

  return {
    schemaVersion: 1,
    stage: stageName,
    commitSha: expectedSha,
    sourceTreeSha: expectedTree,
    command: [process.execPath, path.join("node_modules", "playwright", "cli.js"), "test", ...actualArguments],
    expectedTests: selection.expectedTests,
    discoveredTests,
    expectedFiles: selection.expectedFiles,
    discoveredFiles,
    discoveredProjects,
    discoveredTitles,
    testInventory: inventory,
    status: "PASS",
  };
}

function referencedReceipt(logPath, label) {
  requireCondition(typeof logPath === "string" && existsSync(logPath), "Command log receipt is missing.");
  const log = readFileSync(logPath, "utf8");
  const match = log.match(new RegExp("^" + label + "=(.+)$", "m"));
  requireCondition(Boolean(match), label + " reference is missing from the command log.");
  const receiptPath = path.resolve(match[1].trim());
  requireCondition(existsSync(receiptPath), label + " target receipt is missing.");
  return { receiptPath, receipt: JSON.parse(readFileSync(receiptPath, "utf8")) };
}

export function validateCiBrowserStageReceipt(stageName, receipt, expectedSha, expectedTree, runtimeReceipt, harnessReceipt, preflightReceipt) {
  const selection = REQUIRED_CI_BROWSER_SELECTIONS[stageName];
  requireCondition(Boolean(selection), "Unknown required browser stage.");
  verifySource(receipt, expectedSha, expectedTree);
  verifyCounts(receipt, selection.expectedTests, selection.expectedFiles);
  requireCondition(preflightReceipt?.stage === stageName && preflightReceipt?.status === "PASS", "The exact browser discovery receipt is missing or failed.");
  requireCondition(preflightReceipt?.commitSha === expectedSha && preflightReceipt?.sourceTreeSha === expectedTree, "Browser discovery receipt is bound to another source.");
  requireCondition(preflightReceipt?.discoveredTests === selection.expectedTests && preflightReceipt?.discoveredFiles?.length === selection.expectedFiles, "Executed inventory does not match the reviewed preflight count.");
  requireCondition(sameArray(receipt.arguments, ciBrowserCertificationArgs(selection)), "Certification wrapper did not execute the reviewed file/project selection.");
  requireCondition(sameArray(runtimeReceipt?.command?.slice(3).map((value) => value.replaceAll("\\", "/")), ciBrowserPlaywrightArgs(selection)), "Playwright runtime receipt does not match the reviewed file/project selection.");
  requireCondition(runtimeReceipt?.commitSha === expectedSha && runtimeReceipt?.sourceTreeSha === expectedTree && runtimeReceipt?.status === "PASS" && runtimeReceipt?.process?.exitCode === 0, "Playwright runtime receipt is missing, failed, or bound to another source.");
  requireCondition(runtimeReceipt?.environment?.networkDisabled === true && runtimeReceipt?.environment?.paystack === "test-mode dummy fixture only; no external provider access", "Browser receipt does not prove offline test-provider isolation.");
  requireCondition(harnessReceipt?.commitSha === expectedSha && harnessReceipt?.sourceTreeSha === expectedTree && harnessReceipt?.status === "PASS" && harnessReceipt?.process?.exitCode === 0 && harnessReceipt?.cleanup === "PASS", "Disposable browser harness failed, leaked cleanup, or used another source.");
  requireCondition(harnessReceipt?.environment?.networkDisabled === true, "Disposable browser harness did not prove network isolation.");
  return { selection, runtimeReceipt, harnessReceipt, preflightReceipt };
}

export function validateCiStorefrontIntegrationReceipt(receipt, expectedSha, expectedTree) {
  verifySource(receipt, expectedSha, expectedTree);
  requireCondition(receipt.command === REQUIRED_CI_STOREFRONT_INTEGRATION.command, "Receipt command is not the storefront integration suite.");
  requireCondition(sameArray(receipt.arguments, []), "Storefront integration received unexpected test-selection arguments.");
  verifyCounts(receipt, REQUIRED_CI_STOREFRONT_INTEGRATION.expectedTests, REQUIRED_CI_STOREFRONT_INTEGRATION.expectedFiles);
  requireCondition(receipt.environment?.runtimeEnvironment === "e2e" && receipt.environment?.networkDisabled === true && receipt.environment?.databaseHostClass === "loopback", "Storefront integration did not use its isolated loopback database/offline profile.");
  const last = receipt.executions?.at(-1);
  requireCondition(last?.runner === "vitest" && last.testFiles?.expected === REQUIRED_CI_STOREFRONT_INTEGRATION.expectedFiles, "Storefront integration test-file receipt is incomplete.");
  return receipt;
}

export function validatePostgres18CiStageReceipt(stageName, commandReceipt, compatibilityReceipt, expectedSha, expectedTree) {
  const expectations = {
    postgres18PaymentFoundation: { command: "test:integration:payment-foundation", stage: "paymentFoundation", tests: 7, files: 4 },
    postgres18Storefront: { command: "test:integration:storefront", stage: "storefront", tests: 37, files: 11 },
  }[stageName];
  requireCondition(Boolean(expectations), "Unknown required PostgreSQL 18 compatibility stage.");
  verifySource(commandReceipt, expectedSha, expectedTree);
  requireCondition(commandReceipt.command === expectations.command, "PostgreSQL 18 command receipt targets the wrong suite.");
  requireCondition(sameArray(commandReceipt.arguments, []), "PostgreSQL 18 suite received unexpected selection arguments.");
  verifyCounts(commandReceipt, expectations.tests, expectations.files);
  requireCondition(commandReceipt.environment?.databaseHostClass === "loopback" && commandReceipt.environment?.networkDisabled === true, "PostgreSQL 18 suite did not use an offline loopback database.");

  requireCondition(compatibilityReceipt?.stage === expectations.stage && compatibilityReceipt?.status === "PASS", "PostgreSQL 18 compatibility receipt is missing or failed.");
  requireCondition(compatibilityReceipt.commitSha === expectedSha && compatibilityReceipt.sourceTreeSha === expectedTree && compatibilityReceipt.sourceBinding === "EXACT_COMMIT", "PostgreSQL 18 receipt is bound to another source.");
  requireCondition(compatibilityReceipt.initialWorkingTreeClean === true && compatibilityReceipt.endingWorkingTreeClean === true, "PostgreSQL 18 receipt was produced from a dirty checkout.");
  requireCondition(compatibilityReceipt.verification === "ISOLATED_POSTGRESQL_18_COMPATIBILITY", "PostgreSQL 18 compatibility verification is missing.");
  requireCondition(compatibilityReceipt.database?.postgresMajor === 18 && Number(compatibilityReceipt.database?.serverVersionNum) >= 180000 && Number(compatibilityReceipt.database?.serverVersionNum) < 190000, "Compatibility receipt is not from PostgreSQL 18.");
  requireCondition(["btree_gist", "pg_trgm", "unaccent"].every((extension) => compatibilityReceipt.database?.extensions?.includes(extension)), "PostgreSQL 18 receipt omits required extension evidence.");
  requireCondition(Number.isInteger(compatibilityReceipt.database?.migrationCount) && compatibilityReceipt.database.migrationCount > 0 && /^[a-f0-9]{64}$/.test(compatibilityReceipt.database?.migrationHistorySha256 ?? ""), "PostgreSQL 18 receipt omits migration history evidence.");
  requireCondition(typeof compatibilityReceipt.database?.prismaClientVersion === "string" && typeof compatibilityReceipt.database?.prismaEngineVersion === "string", "PostgreSQL 18 receipt omits Prisma client and engine versions.");
  requireCondition(compatibilityReceipt.testSummary?.testsExpected === expectations.tests && compatibilityReceipt.testSummary?.testsPassed === expectations.tests && compatibilityReceipt.testSummary?.testsFailed === 0 && compatibilityReceipt.testSummary?.testsSkipped === 0 && compatibilityReceipt.testSummary?.files?.length === expectations.files && compatibilityReceipt.testSummary?.inventory?.length === expectations.tests, "PostgreSQL 18 executed inventory is incomplete or did not pass.");
  return { commandReceipt, compatibilityReceipt };
}

function gitValue(args) {
  const result = spawnSync("git", args, { encoding: "utf8" });
  requireCondition(result.status === 0, "Could not verify exact checkout source.");
  return result.stdout.trim();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const expectedSha = process.env.KT_CERTIFICATION_HEAD_SHA;
  const actualSha = gitValue(["rev-parse", "HEAD"]);
  const expectedTree = gitValue(["rev-parse", "HEAD^{tree}"]);
  requireCondition(actualSha === expectedSha, "Checkout HEAD does not match KT_CERTIFICATION_HEAD_SHA.");

  if (mode === "preflight") {
    const selection = REQUIRED_CI_BROWSER_SELECTIONS[stageName];
    requireCondition(Boolean(selection), "Unknown required browser discovery stage.");
    mkdirSync(outputRoot, { recursive: true });
    const rawReportPath = path.join(outputRoot, "ci-browser-playwright-discovery-" + stageName + ".json");
    const actualArguments = [...ciBrowserPlaywrightArgs(selection), "--list", "--reporter=json"];
    const result = spawnSync(process.execPath, [path.join("node_modules", "playwright", "cli.js"), "test", ...actualArguments], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NODE_ENV: "test",
        KT_RUNTIME_ENV: "e2e",
        KT_NETWORK_DISABLED: "true",
        KT_LOCAL_STOREFRONT_VALIDATION: "true",
        DATABASE_URL: "postgresql://disposable:disposable_only@127.0.0.1:5432/kt_browser_discovery_test?schema=public",
        DIRECT_URL: "postgresql://disposable:disposable_only@127.0.0.1:5432/kt_browser_discovery_test?schema=public",
        PAYSTACK_MODE: "disabled",
        PAYSTACK_ACTIVE: "false",
        PAYSTACK_SECRET_KEY: "",
        PAYSTACK_PUBLIC_KEY: "",
        PLAYWRIGHT_BASE_URL: "http://127.0.0.1:3200",
        PLAYWRIGHT_JSON_OUTPUT_FILE: rawReportPath,
      },
      encoding: "utf8",
      timeout: 60_000,
    });
    requireCondition(result.status === 0, "Playwright preflight discovery failed before browser setup: " + (result.stderr || result.stdout || "no output"));
    requireCondition(existsSync(rawReportPath), "Playwright preflight JSON report is missing.");
    const report = JSON.parse(readFileSync(rawReportPath, "utf8"));
    const discovery = validateCiBrowserPreflight(stageName, report, expectedSha, expectedTree, actualArguments);
    const destination = path.join(outputRoot, "ci-browser-discovery-" + stageName + ".json");
    writeFileSync(destination, JSON.stringify(discovery, null, 2));
    console.log("CI_BROWSER_DISCOVERY=" + destination);
  } else if (stageName === "storefrontIntegration") {
    const receiptPath = path.join(outputRoot, "test-integration-storefront.json");
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
    validateCiStorefrontIntegrationReceipt(receipt, expectedSha, expectedTree);
    const destination = path.join(outputRoot, REQUIRED_CI_STOREFRONT_INTEGRATION.receiptFile);
    writeFileSync(destination, JSON.stringify({ ...receipt, verification: "EXACT_SOURCE_STRICT_CI_STAGE" }, null, 2));
    console.log("CI_STAGE_RECEIPT=" + destination);
  } else if (["postgres18PaymentFoundation", "postgres18Storefront"].includes(stageName)) {
    const outputName = stageName === "postgres18PaymentFoundation" ? "payment-foundation" : "storefront";
    const commandName = stageName === "postgres18PaymentFoundation" ? "test-integration-payment-foundation.json" : "test-integration-storefront.json";
    const compatibilityName = stageName === "postgres18PaymentFoundation" ? "pg18-payment-foundation-compatibility.json" : "pg18-storefront-compatibility.json";
    const commandReceipt = JSON.parse(readFileSync(path.join(outputRoot, commandName), "utf8"));
    const compatibilityReceipt = JSON.parse(readFileSync(path.join(outputRoot, compatibilityName), "utf8"));
    validatePostgres18CiStageReceipt(stageName, commandReceipt, compatibilityReceipt, expectedSha, expectedTree);
    const destination = path.join(outputRoot, "ci-postgres18-" + outputName + ".json");
    writeFileSync(destination, JSON.stringify({ ...commandReceipt, verification: "EXACT_SOURCE_POSTGRESQL_18_STAGE", compatibilityReceipt }, null, 2));
    console.log("CI_STAGE_RECEIPT=" + destination);
  } else {
    const selection = REQUIRED_CI_BROWSER_SELECTIONS[stageName];
    requireCondition(Boolean(selection), "Unknown required CI stage.");
    const receipt = JSON.parse(readFileSync(path.join(outputRoot, "test-e2e.json"), "utf8"));
    const { receiptPath: runtimeReceiptPath, receipt: runtimeReceipt } = referencedReceipt(receipt.stdoutPath, "E2E_SELECTION_RECEIPT");
    const { receiptPath: harnessReceiptPath, receipt: harnessReceipt } = referencedReceipt(receipt.stdoutPath, "E2E_HARNESS_RECEIPT");
    const preflightReceipt = JSON.parse(readFileSync(path.join(outputRoot, "ci-browser-discovery-" + stageName + ".json"), "utf8"));
    validateCiBrowserStageReceipt(stageName, receipt, expectedSha, expectedTree, runtimeReceipt, harnessReceipt, preflightReceipt);
    const destination = path.join(outputRoot, selection.receiptFile);
    writeFileSync(destination, JSON.stringify({
      ...receipt,
      stage: stageName,
      verification: "EXACT_SOURCE_STRICT_CI_STAGE",
      runtimeReceiptPath,
      runtimeReceipt,
      harnessReceiptPath,
      harnessReceipt,
      preflightReceipt,
    }, null, 2));
    console.log("CI_STAGE_RECEIPT=" + destination);
  }
}
