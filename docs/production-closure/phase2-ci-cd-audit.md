# Phase 2 CI/CD Modernization Audit & Contract Proof

- **Date:** 2026-12-02
- **Authority:** Phase 2 Chief Architect Directive Section 12 (`P2-CICD`)
- **Integration Branch:** `main` (direct-main workflow preserved; zero feature/PR/release branches)
- **Canonical Machine Manifest:** [docs/production-closure/phase2-required-checks.json](file:///C:/Users/ANC/Documents/valtumStudioCodebase/KT-Courier/docs/production-closure/phase2-required-checks.json)

---

## 1. Executive Summary & Root Cause of Prior `b83e7482` Certification Failure

Prior reviewed `main` commit `b83e74823493586030cdb9f93c2c37c222b1b68e` passed all 24 jobs in primary `CI` (run `46850457298`), but **failed Engineering Certification** (run `46850457531`):

1. **Failed Job:** `browser` (`3301s` / `55m01s`, step: `Exact-source bounded capacity and complete Chromium acceptance`).
2. **Root Cause (repaired & carried from `P2-CARRY`):**
   - `tests/e2e/store-product-catalog.spec.ts` uploaded a raw PNG payload that hit the server compressed-WebP 422 normalization contract (`CATALOG_MEDIA_INVALID` / loss of confirmation at `390px`), followed by fixture cleanup attempting to delete products referenced by `StorefrontCatalogProjection` (`CATALOG_EVIDENCE_IMMUTABLE` FK/trigger restriction).
   - Fixed prior to this CI/CD commit (`P2-CARRY-01`), encoding upload fixtures as verified compressed WebP and performing projection-safe teardown.
3. **Downstream Pipeline Failure Mode (fixed in `P2-CICD`):**
   - Because `phase2-automated` and `release-status` lacked `if: always()`, the `browser` failure caused both aggregator jobs to end as `skipped` (`0s`), producing no fail-closed `phase2-automated-engineering` JSON artifact for the failed run.
4. **Silent Runtime, Security, & Coverage Deficiencies Fixed in `P2-CICD`:**
   - All 4 workflows used mutable tag refs (`@v4`, `@v6`), implicit `ubuntu-latest`, and `node-version: 24` (or drifted `"22"` in `.github/workflows/email-focused-verification.yml`), producing Node 20 runner deprecation warnings on `actions/*` JS actions (`actions/download-artifact@v6` still uses `node20`).
   - `actions/checkout` did not consistently set `persist-credentials: false` across CI/Certification jobs.
   - Primary `CI` built the Next.js standalone E2E runtime redundantly across 9 separate browser jobs (totaling ~9 × 4–5 min redundant Next.js compilations inside Docker), and omitted dedicated `qa-operational-e2e` coverage.
   - `Engineering Certification` did not isolate `qa-operational` or explicit standalone `mobile` + `keyboard` browser runs as top-level required component groups, and omitted a cryptographic `quality` build manifest.
   - `scripts/github-actions-evidence.mjs` threw immediately when GitHub jobs exceeded 100 (`total_count !== jobs.length`) and neither `scripts/github-actions-evidence.mjs`, `lib/production-readiness/evidence.ts`, nor `services/release-authority/src/collectors.mjs` paginated `/actions/runs/{id}/artifacts` past 100 items.

---

## 2. Measured Baseline Telemetry (`b83e74823493586030cdb9f93c2c37c222b1b68e`)

Observed directly via GitHub Actions REST API for runs `46850457298` and `46850457531`:

### Primary `CI` (`46850457298` — 24/24 `success`)
- Longest jobs: `e2e-chromium` (`1620s`), `quality` (`574s`), `refund-e2e` (`560s`), `ledger-integration` (`532s`), `withdrawal-e2e` (`455s`), `storefront-e2e` (`414s`), `driver-earning-e2e` (`385s`), `storefront-accessibility` (`363s`), `store-earning-e2e` (`337s`), `payment-foundation-e2e` (`309s`), `docker-runtime` (`273s`), `container-build` (`218s`).
- Total browser job wall time burned rebuilding identical E2E `.next/standalone` bundles inside Docker across 9 jobs (`ledger-integration`, `payment-foundation-e2e`, `withdrawal-e2e`, `refund-e2e`, `store-earning-e2e`, `driver-earning-e2e`, `e2e-chromium`, `storefront-e2e`, `storefront-accessibility`).

### `Engineering Certification` (`46850457531` — 23 `success`, 1 `failure`, 2 `skipped`)
- `quality`: `success` (`472s`)
- `postgres` 20-job matrix (`postgres (docker:migration-smoke)` .. `postgres (docker:gate4)`): all 20 `success` (`55s`–`299s` each)
- `redis-and-recovery`: `success` (`150s`)
- `recovery`: `success` (`85s`)
- `browser`: `failure` (`3301s`, failed step: `Exact-source bounded capacity and complete Chromium acceptance`)
- `Phase 2 automated engineering verification (not live launch approval)`: `skipped` (`0s`)
- `Release authorization status (informational)`: `skipped` (`0s`)

---

## 3. Before vs. After Architecture & Preserved Authority Separation

The three distinct GitHub workflow authorities and supplemental email PR workflow remain separated:

1. **Primary `CI` (`.github/workflows/ci.yml`):** 27 jobs (was 24)
   - Added `build-e2e-candidate` (`node scripts/certification-command.mjs build:e2e-host`) producing tarball + SHA-256 checksum artifact `ci-e2e-host-standalone` (cleanly excluding workspace `.env` and provider secrets, verifying clean git source/tree SHA).
   - Added `qa-operational-e2e` running `node scripts/verify-ci-stage-receipt.mjs preflight qaOperational`, `node scripts/certification-command.mjs test:e2e:qa-operational`, and `node scripts/verify-ci-stage-receipt.mjs qaOperational` (`ci-qa-operational-e2e-receipt`).
   - All 10 compatible browser E2E jobs (`ledger-integration`, `payment-foundation-e2e`, `withdrawal-e2e`, `refund-e2e`, `store-earning-e2e`, `driver-earning-e2e`, `e2e-chromium`, `storefront-e2e`, `storefront-accessibility`, `qa-operational-e2e`) depend on `build-e2e-candidate`, verify the SHA-256 bundle checksum, extract `.next/standalone` + `.next/static` + `e2e-host-standalone-${SHA}.json`, and run with `KT_E2E_USE_HOST_STANDALONE: 'true'` inside Docker internal-only networking (`prepareHostStandaloneImage` in `scripts/e2e-test.mjs`).
   - Added `if: failure()` Playwright trace/report diagnostic artifact upload (`retention-days: 14`) on every browser job and `quality`.
   - Added fail-closed aggregator `ci-gate` (`CI Verification Aggregator (Fail-Closed)`, `if: always()`, `needs: [all 26 upstream CI jobs]`) executing `node scripts/ci-aggregate-gate.mjs` and always uploading `ci-aggregate-status`. Never defaults skipped/cancelled/missing jobs to green.

2. **`Engineering Certification` (`.github/workflows/production-certification.yml`):** 28 jobs (was 26)
   - Preserves `KT_E2E_USE_HOST_STANDALONE: undefined` on `browser`, `qa-operational`, and `browser-mobile-keyboard` so Linux certification keeps clean full Docker image builds (`npm run build` in Linux container per `production-certification-workflow.test.mjs`).
   - `quality` records `output/production-closure/quality-build-manifest.json` (`scripts/write-build-manifest.mjs`) capturing `commitSha`, `sourceTreeSha`, `nodeVersion`, `lockfileSha256`, `requiredChecksSha256`, `migrationsDigest`, and `nextBuildId`.
   - Added `qa-operational` job (`test:e2e:qa-operational`, verifying 1/1 exact-SHA case and isolated Paystack sandbox stub).
   - Added `browser-mobile-keyboard` job (`--project=mobile --project=keyboard --retries=0 --workers=1`, verifying all 6 exact-SHA responsive/keyboard cases).
   - Updated `phase2-automated` (`if: always()`) to evaluate all 7 component groups (`quality`, `postgres`, `redis-and-recovery`, `recovery`, `browser`, `qa-operational`, `browser-mobile-keyboard`), ALWAYS write `output/production-closure/phase2-automated-engineering.json` (with non-optimistic `PASS`/`FAIL`/`CANCELLED`/`SKIPPED`/`NOT_RUN` & `BLOCKED` status), and exit non-zero unless every component group is `success`.
   - Updated `release-status` (`if: always()`, `needs: [phase2-automated]`) to preserve `release-status-${{ github.run_id }}` AND fail closed if `needs.phase2-automated.result != 'success'`.

3. **`Production Release Authorization` (`.github/workflows/production-release-authorization.yml`):**
   - Retains protected `production-release` environment, `main`-only guard (`github.ref == 'refs/heads/main'`), and Ed25519 / release-authority service verification (`scripts/verify-release-authorization.mjs` updated from hardcoded `26` to manifest-derived `28` certification jobs).

4. **`Transactional email focused verification` (`.github/workflows/email-focused-verification.yml`):**
   - Supplemental PR-only check synchronized from drifted `node-version: "22"` and `ubuntu-latest` to pinned `"24.22.3"` and `ubuntu-24.04` with full SHA action pins.

```mermaid
flowchart TD
  P[Push exact commit to main] --> Q[quality + quality-build-manifest]
  P --> M[20x postgres matrix]
  P --> RR[redis-and-recovery]
  P --> RC[recovery drill]
  P --> BR[browser: Docker build + 7 Chromium stages]
  P --> QO[qa-operational: E01-E07 + stub Paystack]
  P --> MK[browser-mobile-keyboard: Pixel 5 + keyboard]
  Q --> AG[phase2-automated if:always fail-closed]
  M --> AG
  RR --> AG
  RC --> AG
  BR --> AG
  QO --> AG
  MK --> AG
  AG -->|all 7 success| RS[release-status: RELEASE_NOT_AUTHORIZED]
  AG -->|any failure/skip/cancel| FAIL[Blocked + artifact preserved]
  RS --> AUTH[Manual production-release-authorization with offline keys]
```

---

## 4. Runtime Reproducibility & Action Supply-Chain Security

Verified via GitHub API (`action.yml`) that all action targets natively specify `using: 'node24'`, eliminating Node 20 deprecation warnings on Node 24 runners:

| Component | Before | After (Pinned) | Runtime |
|---|---|---|---|
| Runner OS | `ubuntu-latest` | `ubuntu-24.04` | Ubuntu 24.04 LTS |
| Node.js | `24` / `"22"` (email workflow) | `"24.22.3"` (matches GitHub hostedtoolcache & Dockerfile base) | Node `24.22.3` |
| `actions/checkout` | `@v4` (implicit credential persistence) | `@d23441a48e516b6c34aea4fa41551a30e30af803 # v6.1.0` (`persist-credentials: false`) | `node24` |
| `actions/setup-node` | `@v4` | `@249970729cb0ef3589644e2896645e5dc5ba9c38 # v6.5.0` | `node24` |
| `actions/upload-artifact` | `@v4` | `@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.0` | `node24` |
| `actions/download-artifact` | `@v6` (was `node20`) | `@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2` | `node24` |

Permissions remain least-privilege (`contents: read` at workflow scope across all 4 workflows); no secrets exist in `ci.yml`, `production-certification.yml`, or `email-focused-verification.yml`; `continue-on-error` is prohibited everywhere.

---

## 5. Preserved Old → New Check Mapping

Every previous job in `CI` (24) and `Engineering Certification` (26) is preserved identically by name, plus explicit new mandatory coverage:

- **`CI` preserved (24):** `quality`, `container-build`, `migration-smoke`, `pricing-integration`, `dispatch-integration`, `cross-module-integration`, `ledger-integration`, `Phase 1 Release-Critical Verification (Paystack, Invariants, Security, Processors, Refunds)`, `Phase 1 PostgreSQL Webhook Concurrency Integration`, `payment-foundation-integration`, `payment-foundation-e2e`, `withdrawal-integration`, `withdrawal-e2e`, `refund-integration`, `refund-e2e`, `store-earning-integration`, `store-earning-e2e`, `driver-earning-integration`, `driver-earning-e2e`, `docker-runtime`, `e2e-chromium`, `storefront-integration`, `storefront-e2e`, `storefront-accessibility`.
- **`CI` added (3 -> total 27):** `build-e2e-candidate`, `qa-operational-e2e`, `CI Verification Aggregator (Fail-Closed)` (`ci-gate`).
- **`Engineering Certification` preserved (26):** `quality`, all 20 `postgres (...)` matrix jobs, `redis-and-recovery`, `recovery`, `browser`, `Phase 2 automated engineering verification (not live launch approval)`, `Release authorization status (informational)`.
- **`Engineering Certification` added (2 -> total 28):** `qa-operational`, `browser-mobile-keyboard`.
- **Disposable PostgreSQL closure suite (`scripts/disposable-closure-tests.mjs`):** added `tests/integration/qa-carry03-recovery-and-packaging.integration.test.ts`, `tests/integration/driver-engagement-classification.integration.test.ts`, and `tests/integration/driver-cash-batch-remittance.integration.test.ts` (`62` integration files total).

---

## 6. Deployment Guard Explanation (Observed Production State)

Live read-only inspection via Railway and Vercel APIs explains why commits after `f216c6c6bc275ac6614069abfa9844a679a66539` (`2026-11-28`) did not auto-deploy:

1. **Railway Production Services (`production`, `2226be2a-86f7-4590-a7b4-72aa54dccf52`):**
   - All 4 active application/verification services — `web` (`69b6fb14-cfab-4459-9358-a447d10d6419`), `operations` (`5b539b87-9554-4a96-a523-b0c58b64b6aa`), `query-storefront-categories` (`c67e59ed-ed47-4dec-9908-bc4f65a95592`), and `release-authority` (`d931ef12-ad8c-4188-aa79-a087ce91260d`) — are live and healthy on SHA **`f216c6c6bc275ac6614069abfa9844a679a66539`**, with no pending staged changes.
   - Each of the 4 services configures:
     - `"checkSuites": false`
     - `"watchPatterns": ["/.__kt_production_deploy_hold_20261130/**"]`
   - Because no commit touches `/.__kt_production_deploy_hold_20261130/**`, Railway marks automatic `main` push triggers (`05ee61d`..`b83e748`) as **`SKIPPED`**. This is an explicit deployment hold preventing uncertified commits from replacing `f216c6c6`.
   - When an authorized operator approves a certified SHA deployment, coordinated rollout across `web` (`preDeployCommand` executes `prisma migrate deploy`, initializers, and read-only production audit), `operations`, `query-storefront-categories`, and `release-authority` is required—never partial rollout.
2. **Vercel Public Edge (`prj_vlJrGktEcTIOCMZTAj6QTnrZEev2`):**
   - Live `READY` production alias (`dpl_DQUAfKYNTKBe91gSkbc9jmjRMwf9`) also sits on **`f216c6c6bc275ac6614069abfa9844a679a66539`**.
   - Subsequent pushes through `b83e7482` (`dpl_BCJqo63f8V8wrorYwq5SyNBvkbH1`) terminated as `CANCELED` via Vercel's **Ignored Build Step** (`https://vercel.com/docs/platform/projects#ignored-build-step`), keeping edge routing in strict SHA parity with Railway `web`.
3. **Production Health Observed:** `https://ktcouriers.com/api/infrastructure/ready` -> `{"status":"ready","database":"reachable","redis":"connected"}`.

---

## 7. Changed Files & Synchronized Verification Contract Proof

- **Manifest & Audit:**
  - `docs/production-closure/phase2-required-checks.json`
  - `docs/production-closure/phase2-ci-cd-audit.md`
- **Workflows:**
  - `.github/workflows/ci.yml`
  - `.github/workflows/production-certification.yml`
  - `.github/workflows/production-release-authorization.yml`
  - `.github/workflows/email-focused-verification.yml`
- **Scripts & Server / Service Evaluators:**
  - `scripts/ci-aggregate-gate.mjs`
  - `scripts/write-build-manifest.mjs`
  - `scripts/phase2-engineering-verification.mjs`
  - `scripts/github-actions-evidence.mjs`
  - `scripts/verify-release-authorization.mjs`
  - `scripts/certification-command.mjs`
  - `scripts/certification-output.mjs`
  - `scripts/disposable-closure-tests.mjs`
  - `scripts/e2e-runner-policy.mjs`
  - `scripts/verify-ci-stage-receipt.mjs`
  - `lib/production-readiness/evidence.ts`
  - `services/release-authority/src/collectors.mjs`
- **Synchronized Negative & Contract Tests:**
  - `scripts/ci-aggregate-gate.test.mjs`
  - `scripts/phase2-engineering-verification.test.mjs`
  - `scripts/critical-skip-closure.test.mjs` (includes >100 pagination, incomplete-page rejection, wrong-path rejection, and YAML ↔ manifest pin verification)
  - `scripts/production-certification-workflow.test.mjs`
  - `tests/production-readiness/acceptance-provenance.test.ts` (includes >100 artifact pagination and rejection of stale `26`-job counts)
  - `tests/scripts/release-authorization-composition.node-test.mjs`
  - `tests/scripts/release-authority-service.node-test.mjs`

### Risk & Rollback
- **Risk:** If `build-e2e-candidate` fails on CI, the 10 E2E browser jobs in `ci.yml` will be skipped; mitigated because `ci-gate` runs with `if: always()`, detects `skipped` conclusions on every upstream job, writes `ci-aggregate-status.json` (`status: FAIL, overallResult: SKIPPED`), and exits non-zero.
- **Rollback:** Revert the single coherent `P2-CICD` commit on `main` (without force-push or history rewrite); production remains pinned on `f216c6c6` behind the Railway watch-path hold until explicit operator deployment.
