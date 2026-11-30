import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { hasTestDeferrals, isInactiveRecruitmentTest } from "./release-test-deferrals.mjs";
import { REQUIRED_CI_BROWSER_SELECTIONS } from "./e2e-runner-policy.mjs";
import { validateCiBrowserStageReceipt } from "./verify-ci-stage-receipt.mjs";
import { gate4Suites, gate4VitestReportPath } from "./run-gate4-integration.mjs";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const crosswalkPath = path.join(repositoryRoot, "docs", "production-closure", "critical-skip-crosswalk.json");
const crosswalk = JSON.parse(readFileSync(crosswalkPath, "utf8"));

function requireCondition(condition, message) {
  if (!condition) throw new Error(`CRITICAL_SKIP_EVIDENCE_INVALID: ${message}`);
}

function gitValue(args) {
  const result = spawnSync("git", args, { cwd: repositoryRoot, encoding: "utf8" });
  requireCondition(result.status === 0, "could not identify the checked-out source");
  return result.stdout.trim();
}

function walkFiles(directory, output = []) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) walkFiles(absolutePath, output);
    else if (/\.(?:ts|tsx|mjs)$/.test(entry.name)) output.push(absolutePath);
  }
  return output;
}

function classifyDeferral(file, source, recruitmentReadiness) {
  const legacy = /payfast/i.test(file);
  const recruitment = /^tests\/phase26\/(?:e2e|integration)\//.test(file);
  const inactiveRecruitment = isInactiveRecruitmentTest(file, recruitmentReadiness);
  const optional = recruitment
    ? inactiveRecruitment
    : /(?:promoter|subscription|advertising|developer|recruitment|screening|hiring|talent|retention|home-cinematic)/i.test(file);
  return legacy ? "LEGACY_COMPATIBILITY" : optional ? "DEFERRED_OPTIONAL_INACTIVE" : "RELEASE_CRITICAL";
}

export function scanCurrentDeferralInventory({ root = repositoryRoot } = {}) {
  const recruitmentReadiness = readFileSync(path.join(root, "lib", "recruitment", "production-readiness.ts"), "utf8");
  const testRoot = path.join(root, "tests");
  return walkFiles(testRoot)
    .map((absolutePath) => ({
      absolutePath,
      file: path.relative(root, absolutePath).replaceAll("\\", "/"),
      source: readFileSync(absolutePath, "utf8"),
    }))
    .filter(({ source, file }) => hasTestDeferrals(source, file))
    .map(({ file, source }) => ({ file, classification: classifyDeferral(file, source, recruitmentReadiness) }))
    .sort((left, right) => left.file.localeCompare(right.file));
}

export function verifyCriticalSkipCrosswalk(rows, manifest = crosswalk) {
  requireCondition(manifest.schemaVersion === 1 && manifest.repository === "analyticsmath/KT-Courier" && manifest.branch === "main", "crosswalk source contract is invalid");
  const releaseRows = rows.filter((row) => row.classification === "RELEASE_CRITICAL").map((row) => row.file).sort();
  const mappedReleaseFiles = [
    ...manifest.releaseCriticalTests.map((row) => row.file),
    ...manifest.supportingHelpers.map((row) => row.file),
  ].sort();
  requireCondition(new Set(mappedReleaseFiles).size === mappedReleaseFiles.length, "crosswalk contains duplicate release-critical paths");
  requireCondition(JSON.stringify(releaseRows) === JSON.stringify(mappedReleaseFiles), "crosswalk does not cover the current release-critical marker inventory exactly");
  requireCondition(manifest.releaseCriticalTests.length === 23 && manifest.supportingHelpers.length === 1, "reviewed critical test/helper inventory changed");
  for (const row of manifest.releaseCriticalTests) {
    requireCondition(existsSync(path.join(repositoryRoot, row.file)), `crosswalk test file is missing: ${row.file}`);
    requireCondition(["playwright", "vitest"].includes(row.kind), `crosswalk test kind is invalid: ${row.file}`);
  }
  for (const helper of manifest.supportingHelpers) {
    requireCondition(existsSync(path.join(repositoryRoot, helper.file)), `crosswalk supporting helper is missing: ${helper.file}`);
    requireCondition(helper.kind === "vitest-supporting-guard" && helper.requiredCallers.length > 0, "supporting helper requirements are incomplete");
  }
}

export function dispositionForScope(row, manifest = crosswalk) {
  const rule = manifest.scopeRules.find((candidate) => candidate.classification === row.classification && new RegExp(candidate.pattern, "i").test(row.file));
  return {
    file: row.file,
    classification: row.classification,
    disposition: rule?.disposition ?? "BLOCKED_EXTERNAL_AUTHORIZATION",
    authority: rule?.authority ?? "No applicable scope decision is recorded.",
  };
}

function findFilesByBasename(root, basename) {
  const matches = [];
  const visit = (directory) => {
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolutePath = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(absolutePath);
      else if (entry.isFile() && entry.name === basename) matches.push(absolutePath);
    }
  };
  visit(root);
  return matches;
}

function findJsonFiles(root) {
  const files = [];
  const visit = (directory) => {
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const absolutePath = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(absolutePath);
      else if (entry.isFile() && entry.name.endsWith(".json")) files.push(absolutePath);
    }
  };
  visit(root);
  return files;
}

function readCandidateJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function compareReportHash(receipt, reportPath) {
  requireCondition(typeof receipt.vitestJsonReportPath === "string" && typeof receipt.vitestJsonReportSha256 === "string" && /^[a-f0-9]{64}$/.test(receipt.vitestJsonReportSha256), "Vitest report hash/path is missing");
  const matches = findFilesByBasename(reportPath, path.basename(receipt.vitestJsonReportPath));
  requireCondition(matches.length === 1, "Vitest report path is missing or ambiguous");
  const bytes = readFileSync(matches[0]);
  requireCondition(createHash("sha256").update(bytes).digest("hex") === receipt.vitestJsonReportSha256, "Vitest report hash does not match its command receipt");
  return { absolutePath: matches[0], report: JSON.parse(bytes.toString("utf8")) };
}

function validateCommandReceipt(receipt, { command, expectedSha, expectedTree, runId, runAttempt }) {
  requireCondition(receipt?.command === command && Array.isArray(receipt.arguments) && receipt.arguments.length === 0, `wrong command or arguments for ${command}`);
  requireCondition(receipt.commitSha === expectedSha && receipt.sourceTreeSha === expectedTree && receipt.sourceBinding === "EXACT_COMMIT", `${command} receipt is bound to another source`);
  requireCondition(receipt.initialWorkingTreeClean === true && receipt.endingWorkingTreeClean === true, `${command} receipt was produced from a dirty checkout`);
  requireCondition(receipt.workflowRunId === runId && receipt.workflowRunAttempt === runAttempt, `${command} receipt is from another workflow run or attempt`);
  requireCondition(receipt.process?.exitCode === 0 && receipt.status === "PASS", `${command} command failed`);
  requireCondition(Number.isSafeInteger(receipt.testsExpected) && receipt.testsExpected > 0 && receipt.testsExecuted === receipt.testsExpected && receipt.testsPassed === receipt.testsExpected && receipt.testsFailed === 0 && receipt.testsSkipped === 0 && receipt.testsFlaky === 0, `${command} aggregate test receipt is incomplete, skipped, or failed`);
}

export function validateVitestFileResult(report, targetFile) {
  requireCondition(Array.isArray(report?.testResults), "Vitest test file inventory is missing");
  requireCondition(report.numTotalTests > 0 && report.numPassedTests === report.numTotalTests && report.numFailedTests === 0 && report.numPendingTests === 0 && report.numTodoTests === 0, "Vitest report has failed, skipped, pending, or todo cases");
  const normalizedTarget = targetFile.replaceAll("\\", "/");
  const matchingFiles = report.testResults.filter((result) => {
    const name = String(result.name ?? "").replaceAll("\\", "/");
    return name === normalizedTarget || name.endsWith("/" + normalizedTarget);
  });
  requireCondition(matchingFiles.length === 1, `Vitest did not execute exactly one result file for ${targetFile}`);
  const [result] = matchingFiles;
  const assertions = result.assertionResults ?? [];
  requireCondition(result.status === "passed" && assertions.length > 0 && assertions.every((assertion) => assertion.status === "passed"), `Vitest file did not execute and pass every assertion in ${targetFile}`);
  return { file: targetFile, testsExpected: assertions.length, testsPassed: assertions.length, testsFailed: 0, testsSkipped: 0, status: "FIXED_AND_VERIFIED" };
}

export function validatePostgresCommandReceipt(receipt, expected) {
  validateCommandReceipt(receipt, expected);
  requireCondition(typeof receipt.vitestJsonReportPath === "string" && /^[a-f0-9]{64}$/.test(receipt.vitestJsonReportSha256 ?? ""), "Vitest report hash/path is missing");
  return true;
}

function expectedArgs(args) {
  const parsed = {};
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (!key.startsWith("--")) throw new Error("Expected named evaluator arguments.");
    parsed[key.slice(2)] = args[++index];
  }
  return parsed;
}

function verifyBrowserReceipt(evidenceRoot, expectedSha, expectedTree, runId, runAttempt) {
  const browser = REQUIRED_CI_BROWSER_SELECTIONS.e2eChromium;
  const candidates = findFilesByBasename(evidenceRoot, crosswalk.browserEvidence.receiptFile);
  requireCondition(candidates.length === 1, "strict CI browser receipt is missing or ambiguous");
  const receipt = readCandidateJson(candidates[0]);
  requireCondition(receipt?.workflowRunId === runId && receipt?.workflowRunAttempt === runAttempt, "CI browser receipt is from another workflow run or attempt");
  const result = validateCiBrowserStageReceipt(
    crosswalk.browserEvidence.stage,
    receipt,
    expectedSha,
    expectedTree,
    receipt.runtimeReceipt,
    receipt.harnessReceipt,
    receipt.preflightReceipt,
  );
  return { receipt, selection: browser, preflightReceipt: result.preflightReceipt };
}

function pgCommandReceipts(evidenceRoot) {
  return findJsonFiles(evidenceRoot)
    .filter((file) => file.replaceAll("\\", "/").includes("/command-receipts/"))
    .map((file) => ({ file, receipt: readCandidateJson(file) }))
    .filter(({ receipt }) => receipt?.schemaVersion === 1 && typeof receipt.command === "string" && receipt.stdoutPath);
}

function evaluateGate4File({ receipt, evidenceRoot, targetFile, expectedSha, expectedTree, runId, runAttempt }) {
  validateCommandReceipt(receipt, { command: "docker:gate4", expectedSha, expectedTree, runId, runAttempt });
  const { report: index } = compareReportHash(receipt, evidenceRoot);
  requireCondition(index?.type === "GATE4_VITEST_REPORT_INDEX" && Array.isArray(index.suites), "Gate 4 per-suite report index is missing");
  requireCondition(JSON.stringify(index.expectedSuites) === JSON.stringify(gate4Suites), "Gate 4 report index does not match the reviewed suite list");
  requireCondition(index.suites.length === gate4Suites.length && index.suites.every((row, indexValue) => row.suite === gate4Suites[indexValue] && row.status === "PASSED" && /^[a-f0-9]{64}$/.test(row.reportSha256 ?? "")), "Gate 4 per-suite report inventory is incomplete");
  const suiteReport = index.suites.find((row) => row.suite === targetFile);
  requireCondition(Boolean(suiteReport), `Gate 4 did not report the required suite ${targetFile}`);
  const expectedReportPath = gate4VitestReportPath(receipt.vitestJsonReportPath, targetFile);
  requireCondition(suiteReport.reportPath.replaceAll("\\", "/").endsWith(path.basename(expectedReportPath)), "Gate 4 suite report path is unexpected");
  const reports = findFilesByBasename(evidenceRoot, path.basename(expectedReportPath));
  requireCondition(reports.length === 1, `Gate 4 report is missing or ambiguous for ${targetFile}`);
  const bytes = readFileSync(reports[0]);
  requireCondition(createHash("sha256").update(bytes).digest("hex") === suiteReport.reportSha256, `Gate 4 suite report hash mismatch for ${targetFile}`);
  return validateVitestFileResult(JSON.parse(bytes.toString("utf8")), targetFile);
}

function evaluateVitestFile(entry, receiptRecords, { evidenceRoot, expectedSha, expectedTree, runId, runAttempt }) {
  const matches = receiptRecords.filter(({ receipt }) => receipt.command === entry.command);
  requireCondition(matches.length === 1, `exactly one ${entry.command} receipt is required`);
  const { receipt } = matches[0];
  if (entry.command === "docker:gate4") return evaluateGate4File({ receipt, evidenceRoot, targetFile: entry.file, expectedSha, expectedTree, runId, runAttempt });
  validatePostgresCommandReceipt(receipt, { command: entry.command, expectedSha, expectedTree, runId, runAttempt });
  const { report } = compareReportHash(receipt, evidenceRoot);
  return validateVitestFileResult(report, entry.file);
}

function evaluateCatalogGuard(helper, receiptRecords, evidenceRoot, provenance) {
  const matches = receiptRecords.filter(({ receipt }) => receipt.command === helper.command);
  requireCondition(matches.length === 1, `exactly one ${helper.command} receipt is required for the catalog guard`);
  const receipt = matches[0].receipt;
  validatePostgresCommandReceipt(receipt, { command: helper.command, ...provenance });
  const { report } = compareReportHash(receipt, evidenceRoot);
  const guardSource = readFileSync(path.join(repositoryRoot, helper.file), "utf8");
  requireCondition(guardSource.includes("catalogIntegrationEnabled = !!process.env.DATABASE_URL") && guardSource.includes("catalogIntegrationEnabled ? describe : describe.skip"), "catalog integration guard no longer fails closed on missing disposable database configuration");
  const files = new Set(report.testResults.map((result) => String(result.name ?? "").replaceAll("\\", "/").split("/").at(-1)));
  const callerInventory = helper.requiredCallers.map((file) => path.basename(file));
  requireCondition(callerInventory.every((file) => files.has(file)), "catalog guard caller inventory is incomplete");
  for (const caller of helper.requiredCallers) {
    validateVitestFileResult(report, caller);
  }
  return { file: helper.file, requiredCallers: helper.requiredCallers, callerCount: helper.requiredCallers.length, status: "FIXED_AND_VERIFIED" };
}

export function evaluateCriticalSkipClosure({ evidenceRoot, expectedSha, expectedTree, ciRunId, ciRunAttempt, certificationRunId, certificationRunAttempt, root = repositoryRoot }) {
  const currentRows = scanCurrentDeferralInventory({ root });
  verifyCriticalSkipCrosswalk(currentRows);
  const branch = gitValue(["branch", "--show-current"]);
  requireCondition(branch === "main", "critical skip closure must be evaluated from main");
  const actualSha = gitValue(["rev-parse", "HEAD"]);
  const actualTree = gitValue(["rev-parse", "HEAD^{tree}"]);
  requireCondition(expectedSha === actualSha && expectedTree === actualTree, "expected source identity is not the current checkout");
  requireCondition(/^[a-f0-9]{40}$/.test(expectedSha ?? "") && /^[a-f0-9]{40}$/.test(expectedTree ?? ""), "source identity is invalid");

  const browserReceipt = verifyBrowserReceipt(evidenceRoot, expectedSha, expectedTree, ciRunId, ciRunAttempt);
  const receiptRecords = pgCommandReceipts(evidenceRoot).filter(({ receipt }) => receipt.workflowRunId === certificationRunId && receipt.workflowRunAttempt === certificationRunAttempt);
  const provenance = { expectedSha, expectedTree, runId: certificationRunId, runAttempt: certificationRunAttempt };
  const criticalEvidence = [];
  const evidenceErrors = [];

  for (const entry of crosswalk.releaseCriticalTests) {
    try {
      let evidence;
      if (entry.kind === "playwright") {
        const critical = browserReceipt.selection.criticalTestInventory.find((item) => item.file === path.basename(entry.file));
        requireCondition(Boolean(critical), `browser critical inventory is missing ${entry.file}`);
        evidence = {
          file: entry.file,
          testsExpected: critical.expectedTests,
          testsPassed: critical.expectedTests,
          projects: [critical.project],
          titles: critical.expectedTitles,
          status: "FIXED_AND_VERIFIED",
        };
      } else {
        evidence = evaluateVitestFile(entry, receiptRecords, { evidenceRoot, ...provenance });
        evidence.file = entry.file;
      }
      criticalEvidence.push(evidence);
    } catch (error) {
      evidenceErrors.push({ file: entry.file, reason: error instanceof Error ? error.message.replace(/^CRITICAL_SKIP_EVIDENCE_INVALID: /, "") : "evidence validation failed" });
      criticalEvidence.push({ file: entry.file, status: "FIXED_AWAITING_EXECUTION" });
    }
  }

  const helperEvidence = [];
  for (const helper of crosswalk.supportingHelpers) {
    try {
      helperEvidence.push(evaluateCatalogGuard(helper, receiptRecords, evidenceRoot, provenance));
    } catch (error) {
      evidenceErrors.push({ file: helper.file, reason: error instanceof Error ? error.message.replace(/^CRITICAL_SKIP_EVIDENCE_INVALID: /, "") : "supporting evidence validation failed" });
      helperEvidence.push({ file: helper.file, status: "FIXED_AWAITING_EXECUTION" });
    }
  }

  const dispositionRows = currentRows
    .filter((row) => row.classification !== "RELEASE_CRITICAL")
    .map((row) => dispositionForScope(row));
  const criticalEvidencePassed = criticalEvidence.length === crosswalk.releaseCriticalTests.length && criticalEvidence.every((row) => row.status === "FIXED_AND_VERIFIED") && helperEvidence.length === crosswalk.supportingHelpers.length && helperEvidence.every((row) => row.status === "FIXED_AND_VERIFIED");
  const unapprovedScopeCount = dispositionRows.filter((row) => row.disposition === "BLOCKED_EXTERNAL_AUTHORIZATION").length;
  const status = !criticalEvidencePassed
    ? evidenceErrors.some((row) => /failed|hash mismatch|skipped|dirty|another source|unexpected|incomplete/.test(row.reason)) ? "OPEN_DEFECT" : "FIXED_AWAITING_EXECUTION"
    : unapprovedScopeCount > 0 ? "BLOCKED_EXTERNAL_AUTHORIZATION" : "FIXED_AND_VERIFIED";

  return {
    schemaVersion: 1,
    source: { repository: "analyticsmath/KT-Courier", branch, commitSha: expectedSha, treeSha: expectedTree },
    evaluatedAtUtc: new Date().toISOString(),
    runs: {
      ci: { runId: ciRunId, attempt: ciRunAttempt },
      certification: { runId: certificationRunId, attempt: certificationRunAttempt },
    },
    inventory: {
      markedFiles: currentRows.length,
      releaseCriticalMarkers: currentRows.filter((row) => row.classification === "RELEASE_CRITICAL").length,
      releaseCriticalTests: crosswalk.releaseCriticalTests.length,
      supportingHelpers: crosswalk.supportingHelpers.length,
      executedReleaseCriticalTests: criticalEvidence.filter((row) => row.status === "FIXED_AND_VERIFIED").length,
      scopeExcludedFiles: dispositionRows.length,
      scopeExclusionsAuthorized: dispositionRows.filter((row) => row.disposition === "NOT_APPLICABLE_APPROVED_SCOPE").length,
      scopeApprovalsMissing: unapprovedScopeCount,
    },
    status,
    criticalEvidence,
    helperEvidence,
    scopeDispositions: dispositionRows,
    evidenceErrors,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = expectedArgs(process.argv.slice(2));
    const evidenceRoot = path.resolve(args["evidence-root"] ?? "output/production-closure/critical-skip-evidence");
    const expectedSha = args.sha ?? process.env.KT_CERTIFICATION_HEAD_SHA ?? gitValue(["rev-parse", "HEAD"]);
    const expectedTree = args.tree ?? gitValue(["rev-parse", "HEAD^{tree}"]);
    const outputPath = path.join(repositoryRoot, "output", "production-closure", "critical-skip-closure-evaluation.json");
    const report = evaluateCriticalSkipClosure({
      evidenceRoot,
      expectedSha,
      expectedTree,
      ciRunId: Number(args["ci-run-id"]),
      ciRunAttempt: Number(args["ci-run-attempt"]),
      certificationRunId: Number(args["cert-run-id"]),
      certificationRunAttempt: Number(args["cert-run-attempt"]),
    });
    writeFileSync(outputPath, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ status: report.status, reportPath: outputPath, inventory: report.inventory }));
    process.exitCode = report.status === "FIXED_AND_VERIFIED" ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "CRITICAL_SKIP_EVIDENCE_INVALID");
    process.exitCode = 1;
  }
}
