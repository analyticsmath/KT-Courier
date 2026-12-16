import { test } from "node:test";
import assert from "node:assert/strict";
import { phase1BrowserPlan, browserStagePassed, discoveredBrowserTests } from "./phase1-browser-plan.mjs";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DEFAULT_PLAYWRIGHT_TIMEOUT_MS, PHASE1_FULL_CHROMIUM_TIMEOUT_MS, PHASE2_3_DIRECTED_TIMEOUT_MS, PHASE2_3_DIRECTED_EXPECTED_TESTS, PHASE2_3_DIRECTED_SPECS, disposableProviderEnvironment, exactCertificationImageCacheKey, validCertificationCachedImage, e2eImageNames, e2eStandaloneRuntimeDockerfile, isExactPhase2And3DirectedSelection, playwrightTimeoutMs } from "./e2e-runner-policy.mjs";

test("every native browser stage count matches its actual discovery", () => {
  const env = { ...disposableProviderEnvironment({ PATH: process.env.PATH }), NODE_ENV: "test", KT_RUNTIME_ENV: "e2e", KT_E2E_PAYSTACK_ACCEPTANCE: "true", KT_E2E_NETWORK_INTERNAL: "true", KT_NETWORK_DISABLED: "true", KT_LOCAL_STOREFRONT_VALIDATION: "true", KT_LOCAL_CHECKOUT_VALIDATION: "true", E2E_BASE_URL: "http://localhost:3200" };
  for (const stage of phase1BrowserPlan().slice(0, -1)) {
    const result = spawnSync(process.execPath, ["node_modules/playwright/cli.js", "test", ...stage.args, "--list", "--reporter=json"], {
      cwd: fileURLToPath(new URL("../", import.meta.url)), env, encoding: "utf8", timeout: 60_000,
    });
    assert.equal(result.status, 0, `${stage.name}: ${result.stderr}`);
    assert.equal(discoveredBrowserTests(JSON.parse(result.stdout)), stage.expectedTests, stage.name);
  }
});

test("directed acceptance count matches actual project discovery and includes every required spec", () => {
  const result = spawnSync(process.execPath, ["node_modules/playwright/cli.js", "test", ...PHASE2_3_DIRECTED_SPECS, "--project=chromium", "--list", "--reporter=json"], {
    cwd: fileURLToPath(new URL("../", import.meta.url)), encoding: "utf8", timeout: 60_000,
    env: { ...disposableProviderEnvironment({ PATH: process.env.PATH }), NODE_ENV: "test", KT_RUNTIME_ENV: "e2e", KT_E2E_PAYSTACK_ACCEPTANCE: "true", KT_E2E_NETWORK_INTERNAL: "true", KT_NETWORK_DISABLED: "true", KT_LOCAL_STOREFRONT_VALIDATION: "true", KT_LOCAL_CHECKOUT_VALIDATION: "true", E2E_BASE_URL: "http://localhost:3200" },
  });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(discoveredBrowserTests(report), PHASE2_3_DIRECTED_EXPECTED_TESTS);
  assert.deepEqual(report.suites.map(suite => suite.file).sort(), PHASE2_3_DIRECTED_SPECS.map(spec => spec.split("/").at(-1)).sort());
  for (const suite of report.suites) assert.ok(discoveredBrowserTests({ suites: [suite] }) > 0, suite.file);
});

test("required native selections precede the full suite and retain failure artifacts separately", () => {
  const plan = phase1BrowserPlan(93);
  assert.deepEqual(plan.map(stage => [stage.name, stage.expectedTests]), [["storefront-variant-target", 1], ["storefront-product-detail", 5], ["catalog-1440", 3], ["catalog-both", 6], ["employee-1440", 1], ["employee-both", 2], ["full-chromium", 93]]);
  assert.ok(plan.slice(0, -1).every(stage => stage.args.some(arg => arg.endsWith(".spec.ts"))));
  assert.ok(plan.every(stage => stage.args.includes("--retries=0") && stage.args.includes("--workers=1")));
  assert.equal(new Set(plan.map(stage => stage.name)).size, plan.length);
  assert.equal(plan.at(-1).expectedTests, 93);
  assert.equal(PHASE1_FULL_CHROMIUM_TIMEOUT_MS, 120 * 60 * 1000);
});

test("the bounded directed timeout preserves the exact workflow selection and safety flags", () => {
  const workflow = readFileSync(new URL("../.github/workflows/production-certification.yml", import.meta.url), "utf8");
  const command = workflow.match(/node scripts\/certification-command\.mjs test:e2e -- (tests\/e2e\/.+?) --project=chromium --retries=0 --workers=1 --output=test-results\/phase2-3-directed/);
  assert.ok(command, "the required directed workflow command must remain present");
  assert.deepEqual(command[1].trim().split(/\s+/), PHASE2_3_DIRECTED_SPECS);

  const exactArgs = ["--", ...PHASE2_3_DIRECTED_SPECS, "--project=chromium", "--retries=0", "--workers=1", "--output=test-results/phase2-3-directed"];
  assert.equal(isExactPhase2And3DirectedSelection(exactArgs), true);
  assert.equal(playwrightTimeoutMs(exactArgs), PHASE2_3_DIRECTED_TIMEOUT_MS);
  assert.equal(playwrightTimeoutMs(["--project=chromium"]), PHASE1_FULL_CHROMIUM_TIMEOUT_MS);
  assert.equal(playwrightTimeoutMs(["--project=chromium", "--project=mobile", "--project=keyboard"]), PHASE1_FULL_CHROMIUM_TIMEOUT_MS);
  assert.equal(playwrightTimeoutMs(["--project=chromium", "--project=mobile", "--project=keyboard", "tests/e2e/mobile-viewport.spec.ts"]), DEFAULT_PLAYWRIGHT_TIMEOUT_MS);
  assert.equal(playwrightTimeoutMs(["--project=chromium", "--workers=1", "--timeout=60000"]), PHASE1_FULL_CHROMIUM_TIMEOUT_MS);
  assert.equal(playwrightTimeoutMs(["--project=chromium", "tests/e2e/anonymous-courier-quote.spec.ts"]), DEFAULT_PLAYWRIGHT_TIMEOUT_MS);
  assert.equal(PHASE2_3_DIRECTED_TIMEOUT_MS, 45 * 60 * 1000);
  assert.equal(playwrightTimeoutMs(exactArgs.filter((argument) => argument !== "--workers=1")), DEFAULT_PLAYWRIGHT_TIMEOUT_MS);
  assert.equal(playwrightTimeoutMs([...exactArgs, "tests/e2e/storefront-admin.spec.ts"]), DEFAULT_PLAYWRIGHT_TIMEOUT_MS);
});

test("disposable E2E image tags are unique and never use shared latest tags", () => {
  const first = e2eImageNames("1791677630665-21284");
  const second = e2eImageNames("1791677630666-21284");
  assert.deepEqual(first, {
    appImage: "kt-couriers-e2e-app:1791677630665-21284",
    migrateImage: "kt-couriers-e2e-migrate:1791677630665-21284",
  });
  assert.notDeepEqual(first, second);
  assert.ok(Object.values(first).every((tag) => !tag.endsWith(":latest")));
  assert.throws(() => e2eImageNames("UpperCase"));
});

test("disposable E2E environments replace or remove inherited payment and email credentials", () => {
  const env = disposableProviderEnvironment({
    PAYSTACK_SECRET_KEY: "production-paystack-secret",
    PAYSTACK_PUBLIC_KEY: "pk_live_real",
    PAYFAST_MERCHANT_ID: "live-merchant",
    PAYFAST_MERCHANT_KEY: "live-secret",
    PAYFAST_PASSPHRASE: "live-passphrase",
    RESEND_API_KEY: "re_live_secret",
  });

  assert.equal(env.PAYSTACK_SECRET_KEY, "sk_test_disposable_browser_no_provider");
  assert.equal(env.PAYSTACK_PUBLIC_KEY, "pk_test_disposable_browser_no_provider");
  assert.equal(env.PAYFAST_MERCHANT_ID, "");
  assert.equal(env.PAYFAST_MERCHANT_KEY, "");
  assert.equal(env.PAYFAST_PASSPHRASE, "");
  assert.equal(env.RESEND_API_KEY, "");
});

test("host standalone runtime uses the run-scoped Linux migrator and exact source SHA", () => {
  const sha = "a".repeat(40);
  const dockerfile = e2eStandaloneRuntimeDockerfile("kt-couriers-e2e-migrate:run-123", sha);
  assert.match(dockerfile, /^FROM kt-couriers-e2e-migrate:run-123/m);
  assert.match(dockerfile, /org\.ktcouriers\.e2e\.source-sha=\"a{40}\"/);
  assert.match(dockerfile, /COPY --chown=node:node standalone-next\/ \.\/\.next\//);
  assert.match(dockerfile, /COPY --chown=node:node catalog-media\/ \.\/var\/catalog-media\//);
  assert.match(dockerfile, /COPY --chown=node:node client-authority\/ \.\/docs\/client-authority\/2026-10\//);
  assert.doesNotMatch(dockerfile, /COPY .*node_modules/);
  for (const [image, source] of [["kt-couriers-migrate:latest", sha], ["kt-couriers-e2e-migrate:bad tag", sha], ["kt-couriers-e2e-migrate:run-123", "abc"]]) {
    assert.throws(() => e2eStandaloneRuntimeDockerfile(image, source), /disposable migration image|exact source commit SHA/);
  }
});

test("full execution count comes from actual recursive project discovery", () => {
  const report = { suites: [{ specs: [{ tests: [{}, {}] }], suites: [{ specs: [{ tests: [{}] }] }] }] };
  assert.equal(discoveredBrowserTests(report), 3);
  assert.throws(() => discoveredBrowserTests({ suites: [] }));
  assert.throws(() => discoveredBrowserTests({ ...report, errors: [{}] }));
  assert.equal(browserStagePassed(phase1BrowserPlan().at(-1), 0, { expected: 0, unexpected: 0, skipped: 0, flaky: 0 }), false);
});

test("missing counts, omitted cases, skips, flaky results and nonzero exits refuse acceptance", () => {
  const stage = phase1BrowserPlan()[0];
  const clean = { expected: stage.expectedTests, unexpected: 0, skipped: 0, flaky: 0 };
  assert.equal(browserStagePassed(stage, 0, clean), true);
  for (const stats of [undefined, { ...clean, expected: 0 }, { ...clean, unexpected: 1 }, { ...clean, skipped: 1 }, { ...clean, flaky: 1 }]) assert.equal(browserStagePassed(stage, 0, stats), false);
  assert.equal(browserStagePassed(stage, 1, clean), false);
  assert.equal(browserStagePassed(stage, null, clean), false);
});

test("certification image cache is bound to exact clean source, job, attempt and build profile", () => {
  const sha = "a".repeat(40);
  const input = { sourceSha: sha, sourceTreeSha: "b".repeat(40), clean: true, buildProfile: "c".repeat(64), env: {
    KT_E2E_REUSE_CERTIFICATION_IMAGES: "true", GITHUB_ACTIONS: "true", GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1", GITHUB_JOB: "browser", KT_CERTIFICATION_HEAD_SHA: sha,
  }};
  const key = exactCertificationImageCacheKey(input);
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.equal(exactCertificationImageCacheKey({ ...input, clean: false }), null);
  assert.equal(exactCertificationImageCacheKey({ ...input, sourceSha: "d".repeat(40) }), null);
  assert.equal(exactCertificationImageCacheKey({ ...input, env: { ...input.env, GITHUB_ACTIONS: "false" } }), null);
  assert.notEqual(exactCertificationImageCacheKey({ ...input, sourceTreeSha: "d".repeat(40) }), key);
  assert.notEqual(exactCertificationImageCacheKey({ ...input, buildProfile: "d".repeat(64) }), key);
  assert.notEqual(exactCertificationImageCacheKey({ ...input, env: { ...input.env, GITHUB_RUN_ATTEMPT: "2" } }), key);
  const imageId = "sha256:" + "e".repeat(64);
  assert.equal(validCertificationCachedImage({ key, imageId }, key, imageId), true);
  assert.equal(validCertificationCachedImage({ key, imageId }, key, "sha256:" + "f".repeat(64)), false);
  assert.ok(!validCertificationCachedImage(null, key, imageId));
});
