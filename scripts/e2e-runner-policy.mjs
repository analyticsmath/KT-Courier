import { createHash } from "node:crypto";
export const DEFAULT_PLAYWRIGHT_TIMEOUT_MS = 15 * 60 * 1000;
export const PHASE1_FULL_CHROMIUM_TIMEOUT_MS = 120 * 60 * 1000;
export const PHASE2_3_DIRECTED_TIMEOUT_MS = 45 * 60 * 1000;
export const PHASE2_3_DIRECTED_EXPECTED_TESTS = 47;

export const REQUIRED_CI_BROWSER_SELECTIONS = Object.freeze({
  paymentFoundation: Object.freeze({
    specs: Object.freeze(["tests/e2e/payment-foundation-admin.spec.ts"]),
    projects: Object.freeze(["chromium"]),
    expectedTests: 5,
    expectedFiles: 1,
    expectedTitles: Object.freeze([
      "authorized admin filters Paystack and paginates an isolated 21-payment ZAR fixture",
      "payment detail shows safe Paystack attempt and lifecycle evidence",
      "Payment Providers reports the isolated Paystack sandbox and supported redirect checkout",
      "payments API denies explicit DENY, non-admin role and anonymous access",
      "payment inspection has no mutation controls, effects or provider-secret projections",
    ]),
    executionReportFile: "ci-browser-payment-foundation-execution.json",
    outputDirectory: "payment-foundation-focused",
    receiptFile: "ci-browser-payment-foundation.json",
  }),
  driverEarning: Object.freeze({
    specs: Object.freeze(["tests/e2e/driver-earnings.spec.ts", "tests/e2e/driver-earnings-finance-admin.spec.ts"]),
    projects: Object.freeze(["chromium"]),
    expectedTests: 6,
    expectedFiles: 2,
    expectedTitles: Object.freeze([
      "finance inspects canonical driver evidence and unreviewed reversal remains refused at 1440px",
      "finance inspects canonical driver evidence and unreviewed reversal remains refused at 390px",
      "driver finance endpoints deny wrong roles, explicit DENY and anonymous access",
      "driver reads exact accrual/release history and rejects foreign earnings at 1440px",
      "driver reads exact accrual/release history and rejects foreign earnings at 390px",
      "driver financial reads deny inactive eligibility, wrong roles and anonymous requests",
    ]),
    executionReportFile: "ci-browser-driver-earning-execution.json",
    outputDirectory: "driver-earnings-focused",
    receiptFile: "ci-browser-driver-earning.json",
  }),
  storefrontAccessibility: Object.freeze({
    specs: Object.freeze(["tests/e2e/storefront-accessibility.spec.ts"]),
    projects: Object.freeze(["chromium"]),
    expectedTests: 2,
    expectedFiles: 1,
    expectedTitles: Object.freeze([
      "product quantity controls work with keyboard and announce persisted cart at 1440px",
      "product quantity controls work with keyboard and announce persisted cart at 390px",
    ]),
    executionReportFile: "ci-browser-storefront-accessibility-execution.json",
    outputDirectory: "storefront-accessibility-focused",
    receiptFile: "ci-browser-storefront-accessibility.json",
  }),
  storefrontKeyboard: Object.freeze({
    specs: Object.freeze(["tests/e2e/keyboard-navigation.spec.ts"]),
    projects: Object.freeze(["keyboard"]),
    expectedTests: 1,
    expectedFiles: 1,
    expectedTitles: Object.freeze([
      "keyboard-only journey navigates shop, search, product, cart and checkout contact using Tab, Enter and Space",
    ]),
    executionReportFile: "ci-browser-storefront-keyboard-execution.json",
    outputDirectory: "storefront-keyboard-focused",
    receiptFile: "ci-browser-storefront-keyboard.json",
  }),
  e2eChromium: Object.freeze({
    specs: Object.freeze([]),
    projects: Object.freeze(["chromium", "mobile", "keyboard"]),
    expectedTests: 180,
    expectedFiles: 52,
    criticalTestInventory: Object.freeze([
      Object.freeze({
        file: "marketplace-checkout-guest.spec.ts",
        project: "chromium",
        expectedTests: 11,
        expectedTitles: Object.freeze([
          "browser return route with fake parameters does not alter payment state or confirm order",
          "cart or address modification invalidates previous review acknowledgement",
          "checkout creation from active cart initializes canonical checkout reference and store groups",
          "checkout review calculates expected totals against fixture prices",
          "contact details submission persists valid contact and rejects invalid input",
          "delivery address submission updates checkout address snapshot and rejects client fee manipulation",
          "delivery quote retrieval returns source-backed quote evidence",
          "payment preparation requires review and preserves the unpaid checkout",
          "repeated unreviewed payment commands return the same rejection",
          "review acknowledgement updates accepted state and blocks unacknowledged progression",
          "unauthorized checkout access from different context returns safe access denial",
        ]),
      }),
      Object.freeze({
        file: "mobile-viewport.spec.ts",
        project: "mobile",
        expectedTests: 5,
        expectedTitles: Object.freeze([
          "cart view on mobile viewport renders totals without clipping",
          "checkout contact form on mobile viewport displays focused fields without obscuring",
          "checkout review on mobile viewport displays wrapped totals correctly",
          "product detail and variant selection on mobile viewport remains operable",
          "storefront navigation on mobile viewport has no horizontal overflow",
        ]),
      }),
      Object.freeze({
        file: "keyboard-navigation.spec.ts",
        project: "keyboard",
        expectedTests: 1,
        expectedTitles: Object.freeze([
          "keyboard-only journey navigates shop, search, product, cart and checkout contact using Tab, Enter and Space",
        ]),
      }),
    ]),
    outputDirectory: null,
    executionReportFile: "ci-browser-e2e-chromium-execution.json",
    receiptFile: "ci-browser-e2e-chromium.json",
  }),
  qaOperational: Object.freeze({
    certificationCommand: "test:e2e:qa-operational",
    expectedPaystackIsolation: "isolated QA Paystack sandbox stub sidecar on 127.0.0.1:4299",
    specs: Object.freeze([]),
    projects: Object.freeze(["qa-operational"]),
    expectedTests: 1,
    expectedFiles: 1,
    expectedTitles: Object.freeze([
      "verifies all interactive E01-E07 workflows, negative isolation, RBAC reconciliation, and live GitHub CI acceptance in browser",
    ]),
    outputDirectory: null,
    executionReportFile: "ci-browser-qa-operational-execution.json",
    receiptFile: "ci-browser-qa-operational.json",
  }),
});

export const STOREFRONT_INTEGRATION_TEST_COUNT = 39;

export const REQUIRED_CI_STOREFRONT_INTEGRATION = Object.freeze({
  command: "test:integration:storefront",
  expectedTests: STOREFRONT_INTEGRATION_TEST_COUNT,
  expectedFiles: 11,
  receiptFile: "ci-storefront-integration.json",
});

export function ciBrowserPlaywrightArgs(selection) {
  return [
    ...selection.specs,
    ...selection.projects.map((project) => "--project=" + project),
    "--retries=0",
    "--workers=1",
    ...(selection.outputDirectory ? ["--output=test-results/" + selection.outputDirectory] : []),
  ];
}

export function ciBrowserCertificationArgs(selection) {
  return ["--", ...ciBrowserPlaywrightArgs(selection)];
}

export const PHASE2_3_DIRECTED_SPECS = Object.freeze([
  "tests/e2e/customer-wallet-refunds.spec.ts",
  "tests/e2e/refund-finance-admin.spec.ts",
  "tests/e2e/store-order-customer.spec.ts",
  "tests/e2e/store-order-merchant.spec.ts",
  "tests/e2e/store-order-admin.spec.ts",
  "tests/e2e/store-order-substitution.spec.ts",
  "tests/e2e/store-order-handoff.spec.ts",
  "tests/e2e/store-order-accessibility.spec.ts",
  "tests/e2e/profile-avatar-lifecycle.spec.ts",
  "tests/e2e/transactional-notifications.spec.ts",
  "tests/e2e/trusted-parcel-classification.spec.ts",
  "tests/e2e/driver-canonical-delivery.spec.ts",
  "tests/e2e/cod-custody-remittance.spec.ts",
  "tests/e2e/catalog-inventory-upload.spec.ts",
  "tests/e2e/catalog-product-import.spec.ts",
  "tests/e2e/anonymous-courier-quote.spec.ts",
  "tests/e2e/customer-identity-lifecycle.spec.ts",
  "tests/e2e/store-order-positive-substitution.spec.ts",
  "tests/e2e/store-branding-lifecycle.spec.ts",
]);

export function e2eImageNames(runId) {
  if (typeof runId !== "string" || !/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(runId)) {
    throw new Error("E2E image run id must be a lowercase Docker-tag-safe value.");
  }

  return {
    appImage: `kt-couriers-e2e-app:${runId}`,
    migrateImage: `kt-couriers-e2e-migrate:${runId}`,
  };
}

// Only the explicitly opted-in GitHub job can reuse immutable images. Never
// share a DB, container, volume, network, or Playwright evidence across runs.
export function exactCertificationImageCacheKey({ env, sourceSha, sourceTreeSha, clean, buildProfile }) {
  if (env.KT_E2E_REUSE_CERTIFICATION_IMAGES !== "true" || env.GITHUB_ACTIONS !== "true" ||
      !/^\d+$/.test(env.GITHUB_RUN_ID ?? "") || !/^\d+$/.test(env.GITHUB_RUN_ATTEMPT ?? "") ||
      !/^[a-zA-Z0-9_-]+$/.test(env.GITHUB_JOB ?? "") || !clean ||
      !/^[a-f0-9]{40}$/.test(sourceSha ?? "") || !/^[a-f0-9]{40}$/.test(sourceTreeSha ?? "") ||
      sourceSha !== env.KT_CERTIFICATION_HEAD_SHA || !/^[a-f0-9]{64}$/.test(buildProfile ?? "")) return null;
  return createHash("sha256").update(JSON.stringify([env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT, env.GITHUB_JOB, sourceSha, sourceTreeSha, buildProfile])).digest("hex");
}

export function validCertificationCachedImage(receipt, key, imageId) {
  return receipt?.key === key && /^sha256:[a-f0-9]{64}$/.test(imageId ?? "") &&
    receipt.imageId === imageId;
}

export function disposableProviderEnvironment(env = {}) {
  return {
    ...env,
    PAYSTACK_SECRET_KEY: "sk_test_disposable_browser_no_provider",
    PAYSTACK_PUBLIC_KEY: "pk_test_disposable_browser_no_provider",
    PAYFAST_MERCHANT_ID: "",
    PAYFAST_MERCHANT_KEY: "",
    PAYFAST_PASSPHRASE: "",
    RESEND_API_KEY: "",
  };
}

export function e2eStandaloneRuntimeDockerfile(migrationImage, sourceSha) {
  if (!/^kt-couriers-e2e-migrate:[a-z0-9][a-z0-9_.-]{0,63}$/.test(migrationImage ?? "")) {
    throw new Error("Host standalone runtime requires a run-scoped disposable migration image.");
  }
  if (typeof sourceSha !== "string" || !/^[a-f0-9]{40}$/.test(sourceSha)) {
    throw new Error("Host standalone runtime requires an exact source commit SHA.");
  }
  return [
    `FROM ${migrationImage}`,
    "WORKDIR /app",
    `LABEL org.ktcouriers.e2e.source-sha=\"${sourceSha}\"`,
    `LABEL org.ktcouriers.e2e.linux-prisma-image=\"${migrationImage}\"`,
    "ENV NODE_ENV=production HOSTNAME=0.0.0.0 PORT=3000",
    "COPY --chown=node:node standalone-next/ ./.next/",
    "COPY --chown=node:node static/ ./.next/static/",
    "COPY --chown=node:node public/ ./public/",
    "COPY --chown=node:node catalog-media/ ./var/catalog-media/",
    "COPY --chown=node:node client-authority/ ./docs/client-authority/2026-10/",
    "COPY --chown=node:node standalone-server.js ./server.js",
    "CMD [\"node\", \"scripts/e2e-standalone-app.mjs\"]",
    "",
  ].join("\n");
}

function normalizedSpecPaths(args) {
  return args
    .map((argument) => argument.replaceAll("\\", "/"))
    .filter((argument) => /^tests\/e2e\/.+\.spec\.ts$/.test(argument));
}

export function isExactPhase2And3DirectedSelection(args) {
  const selectedSpecs = normalizedSpecPaths(args);
  if (selectedSpecs.length !== PHASE2_3_DIRECTED_SPECS.length) return false;

  const expected = new Set(PHASE2_3_DIRECTED_SPECS);
  if (new Set(selectedSpecs).size !== expected.size) return false;
  if (selectedSpecs.some((spec) => !expected.has(spec))) return false;

  return ["--project=chromium", "--retries=0", "--workers=1"].every((flag) => args.includes(flag));
}

export function playwrightTimeoutMs(args) {
  // The full Chromium project is substantially larger than a directed selection.
  // Keep the short limit for filtered/custom invocations, while allowing the
  // complete single-project suite the same bounded window as certification.
  const fullProjects = ["--project=chromium", "--project=mobile", "--project=keyboard"];
  if (args.includes("--project=chromium") && args.every((arg) => [...fullProjects, "--workers=1", "--retries=0", "--timeout=60000"].includes(arg))) {
    return PHASE1_FULL_CHROMIUM_TIMEOUT_MS;
  }
  return isExactPhase2And3DirectedSelection(args)
    ? PHASE2_3_DIRECTED_TIMEOUT_MS
    : DEFAULT_PLAYWRIGHT_TIMEOUT_MS;
}

// All disposable runners share the same explicit infrastructure classifier.
export { isTransientDockerProvisioningFailure as isTransientE2EProvisioningFailure } from "./docker-provisioning-policy.mjs";
