import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import { discoveredBrowserTests } from "./phase1-browser-plan.mjs";
import {
  ciBrowserCertificationArgs,
  ciBrowserPlaywrightArgs,
  REQUIRED_CI_BROWSER_SELECTIONS,
  REQUIRED_CI_STOREFRONT_INTEGRATION,
} from "./e2e-runner-policy.mjs";
import {
  validateReviewedBrowserInventory,
  validateCiBrowserExecutionReport,
  validateCiBrowserPreflight,
  validateCiBrowserStageReceipt,
  validatePostgres16PaymentFoundationReceipt,
  validatePostgres18CiStageReceipt,
  validateCiStorefrontIntegrationReport,
  validateCiStorefrontIntegrationReceipt,
} from "./verify-ci-stage-receipt.mjs";
import { POSTGRES18_COMPATIBILITY_STAGES, validateVitestReport } from "./verify-postgres18-compatibility.mjs";

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const source = readFileSync(new URL("../.github/workflows/production-certification.yml", import.meta.url), "utf8");
const workflow = yaml.load(source);
const ciSource = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const ciWorkflow = yaml.load(ciSource);
const vercelConfig = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));

const requiredChecks = JSON.parse(readFileSync(new URL("../docs/production-closure/phase2-required-checks.json", import.meta.url), "utf8"));
const CHECKOUT_PIN = requiredChecks.actions.checkout.uses;
const UPLOAD_ARTIFACT_PIN = requiredChecks.actions.uploadArtifact.uses;
const DOWNLOAD_ARTIFACT_PIN = requiredChecks.actions.downloadArtifact.uses;
const E2E_CANDIDATE_CONSUMER_JOBS = Object.freeze([
  "ledger-integration",
  "payment-foundation-e2e",
  "withdrawal-e2e",
  "refund-e2e",
  "store-earning-e2e",
  "driver-earning-e2e",
  "e2e-chromium",
  "storefront-e2e",
  "storefront-accessibility",
  "qa-operational-e2e",
]);

function successfulBrowserExecutionReport(preflight) {
  const suitesByFile = new Map();
  for (const item of preflight.testInventory) {
    if (!suitesByFile.has(item.file)) suitesByFile.set(item.file, { title: item.file, file: item.file, specs: [], suites: [] });
    suitesByFile.get(item.file).specs.push({
      title: item.title,
      file: item.file,
      tests: [{
        projectId: item.project,
        projectName: item.project,
        expectedStatus: "passed",
        status: "expected",
        results: [{ status: "passed", retry: 0 }],
      }],
    });
  }
  return {
    stats: { expected: preflight.expectedTests, skipped: 0, unexpected: 0, flaky: 0 },
    suites: [...suitesByFile.values()],
  };
}

test("every main update and PR is eligible, with dispatch and release tags preserved", () => {
  assert.deepEqual(workflow.on.pull_request.branches, ["main"]);
  for (const filter of ["paths", "paths-ignore", "branches-ignore", "types"]) assert.equal(filter in workflow.on.pull_request, false);
  assert.equal("workflow_dispatch" in workflow.on, true);
  assert.deepEqual(workflow.on.push.branches, ["main"]);
  assert.deepEqual(workflow.on.push.tags, ["release-*"]);
  assert.deepEqual(ciWorkflow.on.push.branches, ["main"]);
  assert.equal("workflow_dispatch" in ciWorkflow.on, true);
  for (const filter of ["paths", "paths-ignore", "branches-ignore", "types"]) assert.equal(filter in ciWorkflow.on.push, false);
});

test("all certification jobs check out the same exact PR head or dispatch/tag SHA", () => {
  assert.equal(workflow.jobs.quality.steps.find(step => step.uses === CHECKOUT_PIN).with["fetch-depth"], 0);
  assert.equal(ciWorkflow.jobs.quality.steps.find(step => step.uses === CHECKOUT_PIN).with["fetch-depth"], 0);
  assert.equal(workflow.env.KT_CERTIFICATION_HEAD_SHA, "${{ github.event.pull_request.head.sha || github.sha }}");
  for (const [name, job] of Object.entries(workflow.jobs)) {
    const checkout = job.steps.find(step => step.uses === CHECKOUT_PIN);
    assert.equal(checkout?.with?.ref, "${{ env.KT_CERTIFICATION_HEAD_SHA }}", name);
  }
});

test("separate observable disposable jobs, strict browser plan and final manifest gates remain", () => {
  assert.equal(workflow.jobs.certified, undefined, "automatic engineering must not run the live launch veto");
  assert.deepEqual(workflow.jobs["release-status"].needs, ["phase2-automated"]);
  assert.equal(workflow.jobs["release-status"].if, "always()");
  assert.equal(workflow.jobs["phase2-automated"].if, "always()");
  assert.deepEqual(workflow.jobs["phase2-automated"].needs, ["quality", "postgres", "redis-and-recovery", "recovery", "browser", "qa-operational", "browser-mobile-keyboard"]);
  assertCiPostgresProfile(workflow.jobs.postgres, "storefront16", 16);
  assert.equal(workflow.env.KT_NETWORK_DISABLED, "true");
  assert.equal(workflow.env.PAYSTACK_ACTIVE, "false");
  assert.match(source, /certification-command\.mjs test:e2e -- --project=chromium --phase1-catalog/);
  assert.match(source, /certification-command\.mjs test:e2e:qa-operational/);
  assert.match(source, /--project=mobile --project=keyboard --retries=0 --workers=1/);
  assert.doesNotMatch(source, /run: node scripts\/check-closure-engineering-gates\.mjs/);
  assert.doesNotMatch(source, /secrets\.|continue-on-error/);
  assert.equal(workflow.jobs.postgres.strategy["fail-fast"], false);
  assert.equal(workflow.jobs.postgres.strategy.matrix.command.length, 20);
});

test("finance targets use a separate disposable invocation before the unchanged full browser plan", () => {
  const steps = workflow.jobs.browser.steps;
  const focused = steps.findIndex(step => step.name?.startsWith("Isolated withdrawal finance acceptance"));
  const full = steps.findIndex(step => step.run?.includes("test:e2e -- --project=chromium --phase1-catalog"));
  assert.ok(focused >= 0 && full > focused);
  assert.match(steps[focused].run, /certification-command\.mjs test:e2e -- tests\/e2e\/withdrawal-finance-admin\.spec\.ts --project=chromium --retries=0 --workers=1/);
  for (const guard of ["result.commitSha!==process.env.KT_CERTIFICATION_HEAD_SHA", "result.status!=='PASS'", "result.testsPassed!==3", "result.testsFailed!==0", "result.testsSkipped!==0", "result.testsFlaky!==0"]) assert.ok(steps[focused].run.includes(guard), guard);
  assert.match(steps[focused].run, /test-e2e-finance-focused\.json/);
  const planSource = readFileSync(new URL("./phase1-browser-plan.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(planSource, /withdrawal-finance-admin\.spec\.ts/);
});

test("latest automatic main pushes supersede old ones without coalescing dispatches, tags, or reruns", () => {
  const expression = "${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || (github.event_name == 'push' && github.ref == 'refs/heads/main' && github.run_attempt == 1 && 'main-push') || format('run-{0}', github.run_id) }}";
  const cancel = "${{ github.event_name == 'pull_request' || (github.event_name == 'push' && github.ref == 'refs/heads/main' && github.run_attempt == 1) }}";
  assert.equal(ciWorkflow.concurrency.group, `kt-ci-${expression}`);
  assert.equal(ciWorkflow.concurrency["cancel-in-progress"], cancel);
  assert.equal(workflow.concurrency.group, `production-certification-${expression}`);
  assert.equal(workflow.concurrency["cancel-in-progress"], cancel);
});

test("CI tests the pull request head with read-only credentials and offline providers", () => {
  assert.equal(ciWorkflow.env.KT_CERTIFICATION_HEAD_SHA, "${{ github.event.pull_request.head.sha || github.sha }}");
  assert.deepEqual(ciWorkflow.on.pull_request.branches, ["main"]);
  const checkoutSteps = Object.entries(ciWorkflow.jobs).flatMap(([jobName, job]) =>
    job.steps
      .filter(step => step.uses === CHECKOUT_PIN)
      .map(step => ({ jobName, step })),
  );
  assert.equal(checkoutSteps.length, 27);
  for (const { jobName, step } of checkoutSteps) {
    assert.equal(step.with?.ref, "${{ env.KT_CERTIFICATION_HEAD_SHA }}", jobName);
  }
  assert.deepEqual(ciWorkflow.permissions, { contents: "read" });
  assert.equal(ciWorkflow.env.KT_NETWORK_DISABLED, "true");
  assert.equal(ciWorkflow.env.EMAIL_PROVIDER, "console");
  assert.equal(ciWorkflow.env.PAYSTACK_ACTIVE, "false");
  assert.doesNotMatch(ciSource, /secrets\./);
  // PayFast is a retired provider; no legacy positive-path workflow jobs or toggles may return.
  assert.doesNotMatch(ciSource, /payfast/i);
  assert.doesNotMatch(source, /payfast/i);
});

test("five-product journey has a dedicated exact-count receipt and retains full acceptance", () => {
  const steps = workflow.jobs.browser.steps;
  assert.equal(workflow.jobs.browser.env.KT_E2E_USE_HOST_STANDALONE, undefined, "Linux certification must retain Next traced module aliases from its own Docker build");
  const vendor = steps.findIndex(step => step.name?.startsWith("New vendor five-product"));
  const full = steps.findIndex(step => step.run?.includes("test:e2e -- --project=chromium --phase1-catalog"));
  assert.ok(vendor >= 0 && full > vendor);
  for (const guard of ["result.commitSha!==process.env.KT_CERTIFICATION_HEAD_SHA", "result.status!=='PASS'", "result.testsPassed!==1", "result.testsExpected!==1", "result.testsFailed!==0", "result.testsSkipped!==0", "result.testsFlaky!==0"]) assert.ok(steps[vendor].run.includes(guard), guard);
  assert.match(steps[vendor].run, /--retries=0 --workers=1/);
  assert.match(steps[vendor].run, /test-e2e-vendor-five-products\.json/);
});

test("Vercel source enables production main but quarantines the unapproved integration branch", () => {
  const branch = "integration/codex-phase1-phase2-2026-10-11";
  assert.deepEqual(vercelConfig.git?.deploymentEnabled, { [branch]: false, main: true });
  assert.equal(vercelConfig.rewrites, undefined, "static platform routes cannot inherit production");
  assert.equal(vercelConfig.alias, undefined, "staging config cannot assign customer domains");
  const nextConfig = readFileSync(new URL("../next.config.ts", import.meta.url), "utf8");
  assert.match(nextConfig, /resolveEdgeOrigin\(process\.env\)/);
  assert.match(nextConfig, /return edgeRewrites\(edgeOrigin\)/);
});
test("manual production authorization is separate, protected and cannot be inferred from engineering", () => {
  const release = yaml.load(readFileSync(".github/workflows/production-release-authorization.yml", "utf8"));
  assert.deepEqual(Object.keys(release.on), ["workflow_dispatch"]);
  assert.deepEqual(release.permissions, { contents: "read" });
  assert.equal(release.jobs.authorize.environment, "production-release");
  assert.match(release.jobs.authorize.if, /github\.ref == 'refs\/heads\/main'/);
  assert.match(JSON.stringify(release.jobs.authorize.steps), /verify-release-authorization\.mjs/);
  assert.doesNotMatch(JSON.stringify(release.jobs.authorize), /continue-on-error/);
  assert.match(JSON.stringify(workflow.jobs["release-status"]), /RELEASE_NOT_AUTHORIZED/);
  const attempt = spawnSync(process.execPath, ["scripts/verify-release-authorization.mjs"], { encoding: "utf8", env: { ...process.env, RELEASE_SHA: "a".repeat(40), EVIDENCE_REFERENCE: "fixture" } });
  assert.equal(attempt.status, 1);
  assert.match(attempt.stderr, /RELEASE_NOT_AUTHORIZED/);
});

test("all formerly deferred CI jobs plus QA operational stay active, use verified E2E standalone reuse, and feed fail-closed ci-gate", () => {
  const unconditionalJobs = [
    "payment-foundation-integration",
    "payment-foundation-e2e",
    "withdrawal-integration",
    "withdrawal-e2e",
    "refund-integration",
    "refund-e2e",
    "store-earning-integration",
    "store-earning-e2e",
    "driver-earning-integration",
    "driver-earning-e2e",
    "e2e-chromium",
    "storefront-integration",
    "storefront-e2e",
    "storefront-accessibility",
    "qa-operational-e2e",
  ];
  assert.equal(Object.keys(ciWorkflow.jobs).length, 27);
  for (const [name, job] of Object.entries(ciWorkflow.jobs)) {
    if (name === "ci-gate") {
      assert.equal(job.if, "always()", "ci-gate must always evaluate upstream conclusions");
      assert.equal(job.needs.length, 26, "ci-gate must depend on all 26 upstream CI jobs");
    } else if (E2E_CANDIDATE_CONSUMER_JOBS.includes(name)) {
      assert.equal("if" in job, false, name + " must not hide behind a job condition");
      assert.deepEqual(job.needs, ["build-e2e-candidate"], name + " may depend only on verified E2E candidate build");
      assert.equal(job.env?.KT_E2E_USE_HOST_STANDALONE, "true", name + " must reuse verified host standalone artifact");
      assert.ok(job.steps.some((step) => step.uses === DOWNLOAD_ARTIFACT_PIN && step.with?.name === "ci-e2e-host-standalone"), name + " must download ci-e2e-host-standalone");
      assert.ok(job.steps.some((step) => step.if === "failure()" && step.uses === UPLOAD_ARTIFACT_PIN), name + " must upload failure diagnostics");
    } else {
      assert.equal("if" in job, false, name + " must not hide behind a job condition");
      assert.equal("needs" in job, false, name + " must not be skipped by a failed dependency");
    }
    assert.equal("continue-on-error" in job, false, name + " must fail the workflow on errors");
    assert.equal(job.steps.some((step) => "continue-on-error" in step), false, name + " steps must not suppress errors");
  }
  for (const name of unconditionalJobs) {
    assert.ok(ciWorkflow.jobs[name], "missing active CI job " + name);
    assert.equal("if" in ciWorkflow.jobs[name], false, name + " must be unconditional");
  }
  assert.doesNotMatch(ciSource, /ENABLE_DEFERRED_/);
  assert.doesNotMatch(ciSource, /ENABLE_DEFERRED_PAYFAST_/);
  const checkoutCount = Object.values(ciWorkflow.jobs).flatMap((job) => job.steps.filter((step) => step.uses === CHECKOUT_PIN)).length;
  assert.equal(checkoutCount, 27);
});

test("critical closure tests run on disposable PostgreSQL and emit unique execution inventory reports", () => {
  const closureSource = readFileSync(new URL("./disposable-closure-tests.mjs", import.meta.url), "utf8");
  assert.match(closureSource, /tests\/integration\/reviewed-client-initialization\.integration\.test\.ts/);
  assert.match(closureSource, /KT_VITEST_JSON_REPORT_PATH/);
  assert.match(closureSource, /const databaseName = "kt_launch_client_initialization_test"/);
  assert.match(closureSource, /CREATE DATABASE \$\{databaseName\} OWNER/);
  assert.match(closureSource, /DIRECT_URL: databaseUrl/);
  assert.match(closureSource, /"migrate", "deploy"/);
  assert.match(closureSource, /reviewed-client-initialization-vitest\.json/);
  assert.match(closureSource, /evidenceProfiles/);
  const initializationTest = readFileSync(new URL("../tests/integration/reviewed-client-initialization.integration.test.ts", import.meta.url), "utf8");
  assert.match(initializationTest, /databaseUrl\.pathname === "\/kt_launch_client_initialization_test"/);

  const postgresMatrix = workflow.jobs.postgres;
  assert.ok(postgresMatrix.strategy.matrix.command.includes("test:integration:closure"));
  assert.ok(postgresMatrix.strategy.matrix.command.includes("docker:gate4"));
  const matrixCommand = postgresMatrix.steps.find((step) => step.run === "node scripts/certification-command.mjs ${{ matrix.command }}");
  assert.match(matrixCommand?.env?.KT_VITEST_JSON_REPORT_PATH, /critical-postgres-\$\{\{ strategy\.job-index \}\}\.json/);

  const gate4Runner = readFileSync(new URL("./run-gate4-integration.mjs", import.meta.url), "utf8");
  assert.match(gate4Runner, /GATE4_VITEST_REPORT_INDEX/);
  assert.match(gate4Runner, /reportSha256/);
});

test("required browser jobs use explicit file/project selections, preflight discovery and unique strict receipts", () => {
  const workflowSelections = [
    ["paymentFoundation", "payment-foundation-e2e", "Read-only Paystack payment foundation E2E"],
    ["driverEarning", "driver-earning-e2e", "Driver and finance earning Chromium flows with failure traces only"],
    ["e2eChromium", "e2e-chromium", "Complete Chromium, mobile and keyboard plan with exact receipt"],
  ];
  const config = readFileSync(new URL("../playwright.config.ts", import.meta.url), "utf8");
  for (const [key, jobName, commandTitle] of workflowSelections) {
    const selection = REQUIRED_CI_BROWSER_SELECTIONS[key];
    const job = ciWorkflow.jobs[jobName];
    const command = job.steps.find((step) => step.name === commandTitle);
    assert.equal(command?.run, "node scripts/certification-command.mjs test:e2e " + ciBrowserCertificationArgs(selection).join(" "));
    assert.equal(command?.env?.PLAYWRIGHT_JSON_OUTPUT_FILE, "output/production-closure/" + selection.executionReportFile);
    assert.ok(job.steps.some((step) => step.run === "node scripts/verify-ci-stage-receipt.mjs preflight " + key));
    assert.ok(job.steps.some((step) => step.run === "node scripts/verify-ci-stage-receipt.mjs " + key));
    assert.ok(job.steps.some((step) => step.uses === UPLOAD_ARTIFACT_PIN && String(step.with?.path).includes(selection.receiptFile)));
    assert.ok(job.steps.some((step) => step.uses === UPLOAD_ARTIFACT_PIN && String(step.with?.path).includes(selection.executionReportFile)));
    for (const spec of selection.specs) {
      const basename = path.basename(spec);
      assert.ok(config.includes(basename.replace(".spec.ts", "\\.spec\\.ts")), basename + " must be enrolled in Playwright");
    }
  }

  const qaJob = ciWorkflow.jobs["qa-operational-e2e"];
  const qaSelection = REQUIRED_CI_BROWSER_SELECTIONS.qaOperational;
  const qaCommand = qaJob.steps.find((step) => step.name === "Isolated QA operational browser acceptance (E01-E07 + Paystack stub)");
  assert.equal(qaCommand?.run, "node scripts/certification-command.mjs test:e2e:qa-operational");
  assert.equal(qaCommand?.env?.PLAYWRIGHT_JSON_OUTPUT_FILE, "output/production-closure/" + qaSelection.executionReportFile);
  assert.ok(qaJob.steps.some((step) => step.run === "node scripts/verify-ci-stage-receipt.mjs preflight qaOperational"));
  assert.ok(qaJob.steps.some((step) => step.run === "node scripts/verify-ci-stage-receipt.mjs qaOperational"));
  assert.ok(qaJob.steps.some((step) => step.uses === UPLOAD_ARTIFACT_PIN && String(step.with?.path).includes(qaSelection.receiptFile)));

  const storefrontJob = ciWorkflow.jobs["storefront-accessibility"];
  for (const key of ["storefrontAccessibility", "storefrontKeyboard"]) {
    const selection = REQUIRED_CI_BROWSER_SELECTIONS[key];
    const command = storefrontJob.steps.find((step) => step.run === "node scripts/certification-command.mjs test:e2e " + ciBrowserCertificationArgs(selection).join(" "));
    assert.ok(command, key + " explicit runner command");
    assert.equal(command.env.PLAYWRIGHT_JSON_OUTPUT_FILE, "output/production-closure/" + selection.executionReportFile);
    assert.ok(storefrontJob.steps.some((step) => step.run?.includes("node scripts/verify-ci-stage-receipt.mjs preflight " + key)));
    assert.ok(storefrontJob.steps.some((step) => step.run === "node scripts/verify-ci-stage-receipt.mjs " + key));
    assert.ok(storefrontJob.steps.some((step) => step.uses === UPLOAD_ARTIFACT_PIN && String(step.with?.path).includes(selection.receiptFile)));
    assert.ok(storefrontJob.steps.some((step) => step.uses === UPLOAD_ARTIFACT_PIN && String(step.with?.path).includes(selection.executionReportFile)));
    assert.ok(config.includes(path.basename(selection.specs[0]).replace(".spec.ts", "\\.spec\\.ts")));
  }
  assert.match(config, /reporters\.push\(\["json", \{ outputFile: process\.env\.PLAYWRIGHT_JSON_OUTPUT_FILE \}\]\)/);
  assert.doesNotMatch(ciSource, /--pass-with-no-tests/);
  assert.doesNotMatch(ciSource, /--grep "driver earning"|--grep "storefront accessibility"/);
});

test("discovery verifies exact browser files, projects, titles and full multi-project inventory", () => {
  const outputRoot = path.join(repositoryRoot, "output", "production-closure");
  mkdirSync(outputRoot, { recursive: true });
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repositoryRoot, encoding: "utf8" });
  const tree = spawnSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: repositoryRoot, encoding: "utf8" });
  assert.equal(head.status, 0);
  assert.equal(tree.status, 0);
  const safeEnvironment = {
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
  };

  for (const [key, selection] of Object.entries(REQUIRED_CI_BROWSER_SELECTIONS)) {
    const reportPath = path.join(outputRoot, "ci-playwright-discovery-regression-" + key + ".json");
    const args = [...ciBrowserPlaywrightArgs(selection), "--list", "--reporter=json"];
    const result = spawnSync(process.execPath, [path.join("node_modules", "playwright", "cli.js"), "test", ...args], {
      cwd: repositoryRoot,
      env: { ...safeEnvironment, PLAYWRIGHT_JSON_OUTPUT_FILE: reportPath },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(result.status, 0, key + " discovery must pass without building the app: " + result.stderr + result.stdout);
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.equal(discoveredBrowserTests(report), selection.expectedTests, key + " discovered count");
    assert.equal(report.errors?.length ?? 0, 0, key + " discovery errors");
    const preflight = validateCiBrowserPreflight(key, report, head.stdout.trim(), tree.stdout.trim(), args);
    assert.equal(preflight.discoveredTests, selection.expectedTests);
    assert.equal(preflight.discoveredFiles.length, selection.expectedFiles);
    assert.equal(preflight.discoveredProjects.length, selection.projects.length);
    assert.equal(preflight.testInventory.length, selection.expectedTests);
    const execution = successfulBrowserExecutionReport(preflight);
    assert.equal(validateCiBrowserExecutionReport(key, execution, preflight).passed, selection.expectedTests, key + " executed inventory");
    writeFileSync(path.join(outputRoot, "ci-playwright-inventory-regression-" + key + ".json"), JSON.stringify(preflight, null, 2));
  }
});

test("critical guest, mobile and keyboard browser cases remain in the reviewed full-suite inventory", () => {
  const selection = REQUIRED_CI_BROWSER_SELECTIONS.e2eChromium;
  const inventory = [];
  for (const critical of selection.criticalTestInventory) {
    for (const title of critical.expectedTitles) {
      inventory.push({ file: critical.file, project: critical.project, title });
    }
  }

  const additionalFiles = Array.from({ length: selection.expectedFiles - selection.criticalTestInventory.length }, (_, index) => `additional-${index + 1}.spec.ts`);
  for (let index = 0; inventory.length < selection.expectedTests; index += 1) {
    inventory.push({
      file: additionalFiles[index % additionalFiles.length],
      project: selection.projects[index % selection.projects.length],
      title: `Reviewed unrelated browser case ${index + 1}`,
    });
  }

  assert.equal(inventory.length, selection.expectedTests);
  assert.equal(validateReviewedBrowserInventory(selection, inventory).files.length, selection.expectedFiles);

  const missingGuestCase = structuredClone(inventory);
  const guestCaseIndex = missingGuestCase.findIndex((item) => item.file === "marketplace-checkout-guest.spec.ts");
  missingGuestCase[guestCaseIndex].title = "unreviewed guest checkout case";
  assert.throws(() => validateReviewedBrowserInventory(selection, missingGuestCase), /Critical browser file\/project\/title inventory changed/);

  const wrongKeyboardProject = structuredClone(inventory);
  const keyboardCase = wrongKeyboardProject.find((item) => item.file === "keyboard-navigation.spec.ts");
  keyboardCase.project = "unreviewed-project";
  assert.throws(() => validateReviewedBrowserInventory(selection, wrongKeyboardProject), /wrong Playwright projects/);
});

test("wrong-project or misspelled browser selection fails at preflight before container setup", () => {
  const outputRoot = path.join(repositoryRoot, "output", "production-closure");
  mkdirSync(outputRoot, { recursive: true });
  const reportPath = path.join(outputRoot, "ci-playwright-discovery-wrong-project.json");
  const result = spawnSync(process.execPath, [
    path.join("node_modules", "playwright", "cli.js"),
    "test",
    "tests/e2e/payment-foundation-admin.spec.ts",
    "--project=keyboard",
    "--list",
    "--reporter=json",
  ], {
    cwd: repositoryRoot,
    env: {
      ...process.env,
      NODE_ENV: "test",
      KT_RUNTIME_ENV: "e2e",
      KT_NETWORK_DISABLED: "true",
      DATABASE_URL: "postgresql://disposable:disposable_only@127.0.0.1:5432/kt_browser_discovery_test?schema=public",
      PLAYWRIGHT_BASE_URL: "http://127.0.0.1:3200",
      PLAYWRIGHT_JSON_OUTPUT_FILE: reportPath,
    },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stdout + result.stderr, /--pass-with-no-tests/);
});

test("strict CI receipt verification rejects missing, narrowed, skipped, flaky, stale or dirty stages", () => {
  const key = "paymentFoundation";
  const selection = REQUIRED_CI_BROWSER_SELECTIONS[key];
  const sha = "a".repeat(40);
  const tree = "b".repeat(40);
  const receipt = {
    command: "test:e2e",
    arguments: ciBrowserCertificationArgs(selection),
    commitSha: sha,
    sourceTreeSha: tree,
    workflowRunId: 46358179798,
    workflowRunAttempt: 2,
    sourceBinding: "EXACT_COMMIT",
    initialWorkingTreeClean: true,
    endingWorkingTreeClean: true,
    process: { exitCode: 0 },
    testsExpected: selection.expectedTests,
    testsExecuted: selection.expectedTests,
    testsPassed: selection.expectedTests,
    testsFailed: 0,
    testsSkipped: 0,
    testsFlaky: 0,
    executions: [{ runner: "playwright", expected: selection.expectedTests, passed: selection.expectedTests, failed: 0, skipped: 0, flaky: 0 }],
    status: "PASS",
  };
  const runtime = {
    command: ["node", "node_modules/playwright/cli.js", "test", ...ciBrowserPlaywrightArgs(selection)],
    commitSha: sha,
    sourceTreeSha: tree,
    process: { exitCode: 0 },
    environment: { networkDisabled: true, paystack: "test-mode dummy fixture only; no external provider access" },
    status: "PASS",
  };
  const harness = {
    commitSha: sha,
    sourceTreeSha: tree,
    process: { exitCode: 0 },
    cleanup: "PASS",
    environment: { networkDisabled: true },
    status: "PASS",
  };
  const preflight = {
    stage: key,
    commitSha: sha,
    sourceTreeSha: tree,
    workflowRunId: receipt.workflowRunId,
    workflowRunAttempt: receipt.workflowRunAttempt,
    expectedTests: selection.expectedTests,
    discoveredTests: selection.expectedTests,
    discoveredFiles: ["payment-foundation-admin.spec.ts"],
    discoveredProjects: ["chromium"],
    discoveredTitles: [...selection.expectedTitles].sort(),
    testInventory: selection.expectedTitles.map((title) => ({ file: "payment-foundation-admin.spec.ts", project: "chromium", title })),
    status: "PASS",
  };
  const execution = successfulBrowserExecutionReport(preflight);
  assert.equal(validateCiBrowserStageReceipt(key, receipt, sha, tree, runtime, harness, preflight, execution).selection, selection);

  const rejects = (change, message) => {
    const alteredReceipt = structuredClone(receipt);
    const alteredRuntime = structuredClone(runtime);
    const alteredHarness = structuredClone(harness);
    let alteredPreflight = structuredClone(preflight);
    let alteredExecution = structuredClone(execution);
    change(alteredReceipt, alteredRuntime, alteredHarness, (next) => { alteredPreflight = next; }, (next) => { alteredExecution = next; });
    assert.throws(() => validateCiBrowserStageReceipt(key, alteredReceipt, sha, tree, alteredRuntime, alteredHarness, alteredPreflight, alteredExecution), message);
  };
  rejects((r) => { r.testsExpected = 0; r.testsExecuted = 0; r.testsPassed = 0; }, /discovery count changed|zero/i);
  rejects((r) => { r.testsExpected -= 1; r.testsExecuted -= 1; r.testsPassed -= 1; }, /preflight test count changed|discovery count changed|executed test count/i);
  rejects((r) => { r.testsSkipped = 1; }, /skipped/i);
  rejects((r) => { r.testsFlaky = 1; }, /flaky/i);
  rejects((r) => { r.sourceTreeSha = "c".repeat(40); }, /tree/i);
  rejects((r) => { r.initialWorkingTreeClean = false; }, /dirty/i);
  rejects((r) => { r.process.exitCode = 1; r.status = "FAIL"; }, /process.*failed/i);
  rejects((r, rt) => { rt.command[4] = "--project=keyboard"; }, /runtime receipt/i);
  rejects((r, rt, h, setPreflight) => { setPreflight(null); }, /discovery receipt/i);
  rejects((r, rt, h, setPreflight) => {
    const changed = structuredClone(preflight);
    changed.workflowRunAttempt -= 1;
    setPreflight(changed);
  }, /another workflow run or attempt/i);
  rejects((r, rt, h, setPreflight) => {
    const changed = structuredClone(preflight);
    changed.testInventory[0].title = "unreviewed payment admin case";
    setPreflight(changed);
  }, /missing, duplicated, or unexpected test titles/i);
  rejects((r, rt, h, setPreflight) => {
    const changed = structuredClone(preflight);
    changed.discoveredTitles[0] = "unreviewed payment admin case";
    setPreflight(changed);
  }, /summary does not match its exact test inventory/i);
  rejects((r, rt, h, setPreflight, setExecution) => {
    const changed = successfulBrowserExecutionReport(preflight);
    changed.suites[0].specs[0].tests[0].results[0].status = "failed";
    setExecution(changed);
  }, /skipped, failed, retried, or incomplete/i);
  rejects((r, rt, h, setPreflight, setExecution) => {
    const changed = successfulBrowserExecutionReport(preflight);
    changed.suites[0].specs.pop();
    setExecution(changed);
  }, /reviewed count|inventory count|file count/i);
  assert.throws(() => validateCiBrowserPreflight(key, { errors: [], suites: [] }, sha, tree, []), /missing or invalid/i);
});

test("storefront integration stays on a strict disposable PostgreSQL service and fails receipt validation on unsafe config", () => {
  const job = ciWorkflow.jobs["storefront-integration"];
  assertCiPostgresProfile(job, "storefront16", 16);
  assert.equal(job.env.DATABASE_URL, "postgresql://disposable:disposable_only@localhost:5432/kt_launch_test?schema=public");
  assert.equal(job.env.DIRECT_URL, job.env.DATABASE_URL);
  assert.equal(job.env.KT_RUNTIME_ENV, "e2e");
  assert.equal(job.env.KT_ALLOW_ISOLATED_POSTGRES_TESTS, "1");
  assert.equal(job.env.KT_STOREFRONT_INTEGRATION_APPROVED, "true");
  assert.equal(job.env.KT_NETWORK_DISABLED, "true");
  assert.equal(job.env.NO_PROXY, "*");
  const steps = job.steps;
  const generate = steps.findIndex((step) => step.run === "npx prisma generate");
  const migrate = steps.findIndex((step) => step.run === "npx prisma migrate deploy");
  const integration = steps.findIndex((step) => step.run === "node scripts/certification-command.mjs test:integration:storefront");
  const verify = steps.findIndex((step) => step.run === "node scripts/verify-ci-stage-receipt.mjs storefrontIntegration");
  assert.ok(generate >= 0 && generate < migrate && migrate < integration && integration < verify);
  assert.ok(steps.some((step) => step.uses === UPLOAD_ARTIFACT_PIN && String(step.with?.path).includes(REQUIRED_CI_STOREFRONT_INTEGRATION.receiptFile)));

  const sha = "d".repeat(40);
  const tree = "e".repeat(40);
  const storefrontConfig = POSTGRES18_COMPATIBILITY_STAGES.storefront;
  const testsPerFile = Math.floor(storefrontConfig.expectedTests / storefrontConfig.expectedFiles.length);
  const remainder = storefrontConfig.expectedTests % storefrontConfig.expectedFiles.length;
  assert.equal(REQUIRED_CI_STOREFRONT_INTEGRATION.expectedTests, storefrontConfig.expectedTests);
  assert.equal(REQUIRED_CI_STOREFRONT_INTEGRATION.expectedFiles, storefrontConfig.expectedFiles.length);
  const report = {
    numTotalTests: storefrontConfig.expectedTests,
    numPassedTests: storefrontConfig.expectedTests,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: storefrontConfig.expectedFiles.map((file, fileIndex) => ({
      name: "D:/isolated/tests/integration/" + file,
      status: "passed",
      assertionResults: Array.from({ length: testsPerFile + (fileIndex < remainder ? 1 : 0) }, (_, testIndex) => ({ fullName: "Storefront invariant " + fileIndex + "/" + testIndex, status: "passed" })),
    })),
  };
  const receipt = {
    command: REQUIRED_CI_STOREFRONT_INTEGRATION.command,
    arguments: [],
    commitSha: sha,
    sourceTreeSha: tree,
    sourceBinding: "EXACT_COMMIT",
    initialWorkingTreeClean: true,
    endingWorkingTreeClean: true,
    process: { exitCode: 0 },
    testsExpected: REQUIRED_CI_STOREFRONT_INTEGRATION.expectedTests,
    testsExecuted: REQUIRED_CI_STOREFRONT_INTEGRATION.expectedTests,
    testsPassed: REQUIRED_CI_STOREFRONT_INTEGRATION.expectedTests,
    testsFailed: 0,
    testsSkipped: 0,
    testsFlaky: 0,
    executions: [{ runner: "vitest", testFiles: { passed: 11, expected: 11 } }],
    environment: { runtimeEnvironment: "e2e", networkDisabled: true, databaseHostClass: "loopback", isolatedPostgresTestsAllowed: true },
    vitestJsonReportPath: "output/production-closure/pg16-storefront-vitest.json",
    vitestJsonReportSha256: "f".repeat(64),
    status: "PASS",
  };
  assert.equal(validateCiStorefrontIntegrationReceipt(receipt, sha, tree), receipt);
  assert.equal(validateCiStorefrontIntegrationReport(receipt, report).testsPassed, storefrontConfig.expectedTests);
  const oldInventory = structuredClone(report);
  oldInventory.testResults[0].assertionResults.pop();
  assert.throws(() => validateCiStorefrontIntegrationReport(receipt, oldInventory), /inventory/i);
  const remoteDatabase = structuredClone(receipt);
  remoteDatabase.environment.databaseHostClass = "configured-non-loopback";
  assert.throws(() => validateCiStorefrontIntegrationReceipt(remoteDatabase, sha, tree), /loopback/i);
  const missingFileEvidence = structuredClone(receipt);
  missingFileEvidence.executions[0].testFiles.expected = 10;
  assert.throws(() => validateCiStorefrontIntegrationReceipt(missingFileEvidence, sha, tree), /file receipt/i);
  const missingIsolatedApproval = structuredClone(receipt);
  missingIsolatedApproval.environment.isolatedPostgresTestsAllowed = false;
  assert.throws(() => validateCiStorefrontIntegrationReceipt(missingIsolatedApproval, sha, tree), /approval flag/i);
  const missingExecutedCase = structuredClone(report);
  missingExecutedCase.numTotalTests -= 1;
  assert.throws(() => validateCiStorefrontIntegrationReport(receipt, missingExecutedCase), /test count/i);
});

test("PostgreSQL 18 payment and storefront evidence runs inside the modernized CI inventory", () => {
  const paymentJob = ciWorkflow.jobs["payment-foundation-integration"];
  const paymentBaseline = paymentJob.steps.find((step) => step.name === "Disposable PostgreSQL 16 payment foundation baseline");
  const paymentBaselineVerify = paymentJob.steps.findIndex((step) => step.run === "node scripts/verify-ci-stage-receipt.mjs postgres16PaymentFoundation");
  const paymentBaselineArtifact = paymentJob.steps.findIndex((step) => step.with?.name === "ci-postgres16-payment-foundation-receipt");
  const paymentPg18 = paymentJob.steps.find((step) => step.name === "Disposable PostgreSQL 18 payment compatibility suite");
  const paymentPg18Verify = paymentJob.steps.findIndex((step) => step.run === "node scripts/verify-ci-stage-receipt.mjs postgres18PaymentFoundation");
  assert.equal(paymentBaseline?.env.POSTGRES_IMAGE, "public.ecr.aws/docker/library/postgres:16-alpine");
  assert.equal(paymentJob.env.KT_ALLOW_ISOLATED_POSTGRES_TESTS, "1");
  assert.equal(paymentBaseline?.env.POSTGRES_DATA_VOLUME_TARGET, "/var/lib/postgresql/data");
  assert.equal(paymentBaseline?.env.KT_EXPECTED_POSTGRES_MAJOR, "16");
  assert.equal(paymentBaseline?.env.KT_VITEST_JSON_REPORT_PATH, "output/production-closure/pg16-payment-foundation-vitest.json");
  assert.ok(paymentBaseline?.run === "node scripts/certification-command.mjs test:integration:payment-foundation");
  assert.ok(paymentBaselineVerify > 0 && paymentBaselineVerify < paymentBaselineArtifact);
  assert.ok(paymentBaselineArtifact < paymentJob.steps.findIndex((step) => step === paymentPg18));
  assert.equal(paymentPg18?.env.POSTGRES_IMAGE, "public.ecr.aws/docker/library/postgres:18-alpine");
  assert.equal(paymentPg18?.env.POSTGRES_DATA_VOLUME_TARGET, "/var/lib/postgresql");
  assert.equal(paymentPg18?.env.KT_EXPECTED_POSTGRES_MAJOR, "18");
  assert.equal(paymentPg18?.env.KT_PG18_COMPATIBILITY_APPROVED, "true");
  assert.equal(paymentPg18?.env.KT_VITEST_JSON_REPORT_PATH, "output/production-closure/pg18-payment-foundation-vitest.json");
  assert.equal(paymentPg18?.run, "node scripts/certification-command.mjs test:integration:payment-foundation");
  const paymentFoundationRunner = readFileSync(new URL("../scripts/payment-foundation-integration-test.mjs", import.meta.url), "utf8");
  assert.match(paymentFoundationRunner, /verify-postgres18-compatibility\.mjs"\),\s*"paymentFoundation"\]/);
  assert.ok(paymentPg18Verify > paymentJob.steps.findIndex((step) => step === paymentPg18));
  assert.ok(paymentJob.steps.some((step) => step.uses === UPLOAD_ARTIFACT_PIN && String(step.with?.path).includes("pg18-payment-foundation-compatibility.json")));

  const compose = readFileSync(new URL("../compose.yml", import.meta.url), "utf8");
  assert.match(compose, /image: \$\{POSTGRES_IMAGE:-public\.ecr\.aws\/docker\/library\/postgres:16-alpine\}/);
  assert.match(compose, /kt_couriers_postgres_baselined_clean:\$\{POSTGRES_DATA_VOLUME_TARGET:-\/var\/lib\/postgresql\/data\}/);

  const storefrontJob = ciWorkflow.jobs["storefront-integration"];
  assertCiPostgresProfile(storefrontJob, "storefront16", 16);
  assertCiPostgresProfile(storefrontJob, "storefront18", 18);
  const pg18Migrate = storefrontJob.steps.findIndex((step) => step.name === "Migrate isolated PostgreSQL 18 storefront database");
  const pg18Integration = storefrontJob.steps.findIndex((step) => step.name === "Run storefront integration suite on PostgreSQL 18");
  const pg18Receipt = storefrontJob.steps.findIndex((step) => step.run === "node scripts/verify-ci-stage-receipt.mjs postgres18Storefront");
  assert.ok(pg18Migrate >= 0 && pg18Migrate < pg18Integration && pg18Integration < pg18Receipt);
  assert.match(storefrontJob.steps[pg18Migrate].env.DATABASE_URL, /localhost:5433\/kt_launch_test_pg18/);
  assert.equal(storefrontJob.steps[pg18Integration].env.KT_EXPECTED_POSTGRES_MAJOR, "18");
  assert.equal(storefrontJob.steps[pg18Integration].env.KT_PG18_COMPATIBILITY_APPROVED, "true");
  assert.ok(storefrontJob.steps.some((step) => step.uses === UPLOAD_ARTIFACT_PIN && String(step.with?.path).includes("pg18-storefront-compatibility.json")));
  const pg16Integration = storefrontJob.steps.find((step) => step.name === "Disposable PostgreSQL storefront integration");
  assert.equal(pg16Integration?.env.KT_VITEST_JSON_REPORT_PATH, "output/production-closure/pg16-storefront-vitest.json");
  assert.ok(storefrontJob.steps.some((step) => step.uses === UPLOAD_ARTIFACT_PIN && String(step.with?.path).includes("pg16-storefront-vitest.json")));
  assert.equal(Object.keys(ciWorkflow.jobs).length, 27);

  const sha = "1".repeat(40);
  const tree = "2".repeat(40);
  const paymentPg16Stage = POSTGRES18_COMPATIBILITY_STAGES.paymentFoundation;
  const paymentPg16Report = {
    numTotalTests: paymentPg16Stage.expectedTests,
    numPassedTests: paymentPg16Stage.expectedTests,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: paymentPg16Stage.expectedFiles.map((file, index) => ({
      name: "D:/isolated/tests/integration/" + file,
      status: "passed",
      assertionResults: Array.from({ length: index === 0 ? 6 : 2 }, (_, caseIndex) => ({ fullName: "Payment baseline invariant " + index + "/" + caseIndex, status: "passed" })),
    })),
  };
  const paymentPg16Receipt = {
    command: "test:integration:payment-foundation",
    arguments: [],
    commitSha: sha,
    sourceTreeSha: tree,
    sourceBinding: "EXACT_COMMIT",
    initialWorkingTreeClean: true,
    endingWorkingTreeClean: true,
    process: { exitCode: 0 },
    testsExpected: 12,
    testsExecuted: 12,
    testsPassed: 12,
    testsFailed: 0,
    testsSkipped: 0,
    testsFlaky: 0,
    executions: [{ runner: "vitest", testFiles: { passed: 4, expected: 4 } }],
    environment: { runtimeEnvironment: "e2e", networkDisabled: true, databaseHostClass: "loopback", isolatedPostgresTestsAllowed: true },
    status: "PASS",
  };
  assert.equal(validatePostgres16PaymentFoundationReceipt(paymentPg16Receipt, paymentPg16Report, "POSTGRES_SERVER_VERSION_NUM=160007", sha, tree).postgresServerVersionNum, 160007);
  assert.throws(() => validatePostgres16PaymentFoundationReceipt(paymentPg16Receipt, paymentPg16Report, "POSTGRES_SERVER_VERSION_NUM=180007", sha, tree), /PostgreSQL 16/i);

  const expectations = [
    ["postgres18PaymentFoundation", "paymentFoundation", "test:integration:payment-foundation", 12, 4],
    ["postgres18Storefront", "storefront", "test:integration:storefront", 40, 11],
  ];
  for (const [stageName, compatibilityStage, command, tests, files] of expectations) {
    const stageConfig = POSTGRES18_COMPATIBILITY_STAGES[compatibilityStage];
    const commandReceipt = {
      command,
      arguments: [],
      commitSha: sha,
      sourceTreeSha: tree,
      sourceBinding: "EXACT_COMMIT",
      initialWorkingTreeClean: true,
      endingWorkingTreeClean: true,
      process: { exitCode: 0 },
      testsExpected: tests,
      testsExecuted: tests,
      testsPassed: tests,
      testsFailed: 0,
      testsSkipped: 0,
      testsFlaky: 0,
      executions: [{ runner: "vitest", testFiles: { passed: files, expected: files } }],
      environment: { runtimeEnvironment: "e2e", databaseHostClass: "loopback", networkDisabled: true, isolatedPostgresTestsAllowed: true },
      status: "PASS",
    };
    const compatibilityReceipt = {
      stage: compatibilityStage,
      status: "PASS",
      verification: "ISOLATED_POSTGRESQL_18_COMPATIBILITY",
      commitSha: sha,
      sourceTreeSha: tree,
      sourceBinding: "EXACT_COMMIT",
      initialWorkingTreeClean: true,
      endingWorkingTreeClean: true,
      database: {
        postgresMajor: 18,
        serverVersionNum: 180000,
        extensions: ["btree_gist", "pg_trgm", "unaccent"],
        migrationCount: 1,
        migrationHistorySha256: "a".repeat(64),
        prismaClientVersion: "5.22.0",
        prismaEngineVersion: "test-engine",
      },
      testSummary: {
        testsExpected: tests,
        testsPassed: tests,
        testsFailed: 0,
        testsSkipped: 0,
        files: stageConfig.expectedFiles,
        inventory: Array.from({ length: tests }, (_, index) => ({
          file: stageConfig.expectedFiles[index % stageConfig.expectedFiles.length],
          title: `PG18 invariant ${index + 1}`,
          status: "passed",
        })),
      },
    };
    assert.ok(validatePostgres18CiStageReceipt(stageName, commandReceipt, compatibilityReceipt, sha, tree));
    const wrongMajor = structuredClone(compatibilityReceipt);
    wrongMajor.database.postgresMajor = 16;
    assert.throws(() => validatePostgres18CiStageReceipt(stageName, commandReceipt, wrongMajor, sha, tree), /not from PostgreSQL 18/i);
    const skipped = structuredClone(commandReceipt);
    skipped.testsSkipped = 1;
    assert.throws(() => validatePostgres18CiStageReceipt(stageName, skipped, compatibilityReceipt, sha, tree), /skipped/i);
    const alteredFiles = structuredClone(compatibilityReceipt);
    alteredFiles.testSummary.files[0] = "unexpected.integration.test.ts";
    assert.throws(() => validatePostgres18CiStageReceipt(stageName, commandReceipt, alteredFiles, sha, tree), /file inventory/i);
    const unpassedCase = structuredClone(compatibilityReceipt);
    unpassedCase.testSummary.inventory[0].status = "skipped";
    assert.throws(() => validatePostgres18CiStageReceipt(stageName, commandReceipt, unpassedCase, sha, tree), /per-test inventory/i);
    const wrongSource = structuredClone(compatibilityReceipt);
    wrongSource.sourceTreeSha = "b".repeat(40);
    assert.throws(() => validatePostgres18CiStageReceipt(stageName, commandReceipt, wrongSource, sha, tree), /another source/i);
    const dirtyCheckout = structuredClone(compatibilityReceipt);
    dirtyCheckout.endingWorkingTreeClean = false;
    assert.throws(() => validatePostgres18CiStageReceipt(stageName, commandReceipt, dirtyCheckout, sha, tree), /dirty checkout/i);
    assert.throws(() => validatePostgres18CiStageReceipt(stageName, commandReceipt, null, sha, tree), /missing or failed/i);
  }
});

test("PostgreSQL 18 Vitest receipt pins the active financial and storefront file inventories", () => {
  const editorialIntegration = readFileSync(new URL("../tests/integration/storefront-editorial-atomicity.integration.test.ts", import.meta.url), "utf8");
  assert.ok(editorialIntegration.includes('url.pathname === "/kt_launch_test_pg18"'));
  assert.ok(editorialIntegration.includes('process.env.KT_EXPECTED_POSTGRES_MAJOR === "18"'));
  assert.ok(editorialIntegration.includes('process.env.KT_PG18_COMPATIBILITY_APPROVED === "true"'));

  const buildReport = (stage) => {
    const config = POSTGRES18_COMPATIBILITY_STAGES[stage];
    const testsPerFile = Math.floor(config.expectedTests / config.expectedFiles.length);
    const remainder = config.expectedTests % config.expectedFiles.length;
    let index = 0;
    return {
      numTotalTests: config.expectedTests,
      numPassedTests: config.expectedTests,
      numFailedTests: 0,
      numPendingTests: 0,
      numTodoTests: 0,
      testResults: config.expectedFiles.map((file, fileIndex) => ({
        name: "D:/isolated/tests/integration/" + file,
        status: "passed",
        assertionResults: Array.from({ length: testsPerFile + (fileIndex < remainder ? 1 : 0) }, () => ({ fullName: "PG18 invariant " + index++, status: "passed" })),
      })),
    };
  };

  for (const stage of ["paymentFoundation", "storefront"]) {
    const config = POSTGRES18_COMPATIBILITY_STAGES[stage];
    const summary = validateVitestReport(config, buildReport(stage));
    assert.equal(summary.testsPassed, config.expectedTests);
    assert.deepEqual(summary.files, config.expectedFiles);
    assert.equal(summary.inventory.length, config.expectedTests);
    assert.ok(summary.inventory.every((item) => item.status === "passed" && config.expectedFiles.includes(item.file) && item.title));
    for (const change of [
      (report) => { report.numPassedTests -= 1; },
      (report) => { report.numPendingTests = 1; },
      (report) => { report.testResults[0].status = "failed"; },
      (report) => { report.testResults[0].name = "unexpected.integration.test.ts"; },
    ]) {
      const altered = structuredClone(buildReport(stage));
      change(altered);
      assert.throws(() => validateVitestReport(config, altered));
    }
  }
});

test("QA E2E verification stub matches the required certification job count", () => {
  const stubSource = readFileSync(path.join(repositoryRoot, "scripts", "qa-e2e-paystack-stub.mjs"), "utf8");
  const match = stubSource.match(/jobsPassed:\s*(\d+)/);
  assert.ok(match, "qa-e2e-paystack-stub.mjs must declare jobsPassed");
  assert.equal(Number(match[1]), requiredChecks.workflows.certification.requiredJobs.length);
});

test("all mandatory integration container pulls use the Docker Official Images public ECR mirror", () => {
  const paths = [
    ".github/workflows/ci.yml", ".github/workflows/production-certification.yml",
    "Dockerfile", "Dockerfile.operations", "services/release-authority/Dockerfile",
    "compose.yml", "compose.phase-b-runtime.yml", "scripts/run-strict-redis-integration.mjs",
    "tests/security/real-redis-rate-limit.integration.test.ts",
  ];
  const image = /(?:[\w][\w.-]*\/)*\b(?:node:(?:24-bookworm-slim|22-alpine)|postgres:(?:16|18)-alpine|redis:7-alpine)\b/g;
  for (const relativePath of paths) {
    const source = readFileSync(path.join(repositoryRoot, relativePath), "utf8");
    const refs = source.match(image) ?? [];
    assert.ok(refs.length > 0, `Expected container reference in ${relativePath}`);
    assert.ok(refs.every(ref => ref.startsWith("public.ecr.aws/docker/library/")),
      `Unqualified or Docker Hub container reference in ${relativePath}`);
  }
});

function assertCiPostgresProfile(job, profile, major) {
  assert.equal(job.services, undefined, "No pre-step registry pull outside recovery policy");
  const start = job.steps.findIndex(step => step.run === `node scripts/start-ci-postgres.mjs ${profile}`);
  const install = job.steps.findIndex(step => step.run === "npm ci");
  assert.ok(start >= 0 && install > start, "Provision before migrations and tests");
  assert.equal(job.steps[start].env.POSTGRES_IMAGE, `public.ecr.aws/docker/library/postgres:${major}-alpine`);
  assert.equal(job.steps[start].if, undefined);
}

test("all direct PostgreSQL jobs provision their original versions and database profiles before running tests", () => {
  assertCiPostgresProfile(ciWorkflow.jobs.quality, "quality", 16);
  assertCiPostgresProfile(ciWorkflow.jobs["release-critical-verification"], "release-critical", 16);
  assertCiPostgresProfile(ciWorkflow.jobs["phase-1-financial-concurrency-integration"], "quality", 16);
});
