# KT COURIERS — PHASE 1 ENGINEERING & ACCEPTANCE CLOSURE REPORT

**Directive**: KT COURIERS — PHASE 1 CHIEF ARCHITECT DIRECTIVE (`P1` — Revenue, Payment, Marketplace, Courier Custody, Ledger & Acceptance Closure)  
**Repository**: `analyticsmath/KT-Courier` (`main`)  
**Reviewed Baseline Commit**: `3a401d9b39133f63aa3c273de0bbba5e229259cc`  
**Verified Implementation Commit (`main`, local, unpushed)**: `097bf7b49ed15bd121af9c26dc4661500f6578cc`  
**Authority Date**: 2026-12-02  
**Verdict**: **PHASE 1 — ENGINEERING & ISOLATED ACCEPTANCE COMPLETE (NOT PUSHED / COMMERCIAL LIVE REMAINS GATED BY EXTERNAL CREDENTIALS & HUMAN RELEASE AUTHORIZATION)**  

---

## 1. Executive Summary

All Phase 1 engineering, integration, database invariant, security, and Chromium end-to-end work packages (`P1-00` through `P1-14`) were executed in canonical services on `main` using TDD regression tests, freshly migrated PostgreSQL 16 + Redis 7 disposable environments, host-standalone Next.js 16.4.6 builds, and Playwright Chromium runners:

- **PayFast Runtime Retirement & Paystack Authority (`P1-01`)**: Retired active PayFast checkout/callback/subscription paths (`PayfastAutoSubmitForm` removed, `app/(payments)/payments/payfast/{return,cancel}/page.tsx` hardened to `notFound()`, `buildServerPaymentCallbackUrls` rejects `"PAYFAST"`, subscription routes point exclusively to `/api/payments/paystack/webhook`, active `PAYFAST_*` env wiring removed from `compose.yml`) while preserving historical PayFast ledger/webhook read auditability via `lib/payments/reconciliation-policy.ts`.
- **Unified Customer Identity, Cookies, Origins & Saved Address Prefill (`P1-02`, `DEF-03`, `DEF-04`)**: Preserved single session identity across parcel and marketplace flows (`/login` redirects already-authenticated users to their canonical destination, `requireRole` avoids spurious `/login` bounces, `MarketingFooter` uses `usePublicAccountRoute`, `kt_public_quote` honors `USE_HOST_COOKIE`, `request-origin` pairs apex and `www` origins cleanly, `store/new-delivery` & `PublicDeliveryQuoteForm` use `resolveStorePickupSuburb`, and `CheckoutExperience` restores `selectedSavedAddressId` while invalidating stale `savedAddressId` coords on manual edits via `checkoutSavedAddressEvidence`).
- **Quotation Parity, Coverage & High-Risk Locality Governance (`P1-03`, `DEF-06`)**: Added `lib/maps/seeded-regions.ts` wired into `prisma/seed.ts` with explicit `displayOrder` and separated Johannesburg Metro (`35 km`) and Pretoria Metro (`35 km`) radii plus bounded `maxDistanceKm`, updated `lib/maps/delivery-zone.service.ts` to resolve overlapping radius regions deterministically by `displayOrder` then nearest Haversine center (eliminating PostgreSQL MVCC tuple-order ambiguity), applied `activeCommercialSurcharges` uniformly in marketplace courier tariffs (`matrix-quote.service.ts`, `courier-tariff-calculation.ts`), and added structured `HighRiskAreasEditor` to Admin Settings (`delivery.high_risk_areas`).
- **Store Trading Hours & Zero-Friction Sole-Trader Onboarding (`P1-04`, `DEF-05`, `DEF-10`)**: Exposed `Store.operatingHours` and `scheduleStatus` in canonical storefront catalog queries (`lib/services/storefront-catalog.service.ts`) and public surfaces (`MarketplaceLanding.tsx`, `StoreCinema.tsx`); made `identityVersion` optional in `StoreSellerIdentityProposalSchema` with deterministic server-side monotonic allocation (`_V1`, `_V2`, ...) while keeping `StoreSellerIdentityForm` fields visible and free of manual `PMO-...` placeholders.
- **Unpaid Expiry Deferral, Webhook Batch Isolation & Dispatch Funding Gate (`P1-05`–`P1-07`, `DEF-07`, `DEF-08`)**: Protected pending/actionable parcel checkouts with pending webhooks or unexpired QA/SANDBOX intents from premature expiry (`lib/services/parcel-unpaid-expiry.service.ts`); carried `environment` and `signatureVerified` on `ClaimedWebhookEvent` and deferred unconfigured `SANDBOX` webhook events cleanly via `excludeUnconfiguredSandbox` (`lib/services/paystack-webhook-application.service.ts`); enforced the uniform dispatch funding gate across all delivery types in `lib/services/dispatch-assignment.service.ts` (removing the `PARCEL_DOCUMENT` carve-out); updated `production-closure.integration.test.ts` (`CLIENT_CLOSURE` valid `pricingPolicy` + cleanup) and `phase-b-commerce-closure-postgres.integration.test.ts` (`READY_FOR_COLLECTION` COD test state).
- **Admin & SuperAdmin System Alert Inbox (`P1-11`, `DEF-11`)**: Spread `SELF_NOTIFICATION_PERMISSION_KEYS` into `ROLE_DEFAULT_PERMISSION_KEYS[ADMIN]` and `[SUPER_ADMIN]` without polluting `DEFAULT_ADMIN_PERMISSION_KEYS` (`lib/auth/permission-keys.ts`), materialized deduplicated `NotificationInboxItem` records for all active `ADMIN`/`SUPER_ADMIN` users inside `recordAdminAlertIntentInTx` (`lib/notifications/admin-alert-dispatch.service.ts`), mounted `NotificationCentre` cleanly on `/admin/notifications`, and added `/admin/notifications/inbox`.

---

## 2. Controlled Local Commits (Not Pushed)

| Order | Commit SHA | Summary |
|---|---|---|
| Baseline | `3a401d9b39133f63aa3c273de0bbba5e229259cc` | Reviewed main baseline (`2026-11-30`) |
| 1 | `b18641fc` | `fix(phase1): close P1-01..P1-11 revenue, identity, quoting, custody, ledger and alert gaps` |
| 2 | `a173dc20` | `fix(maps): resolve overlapping delivery zones deterministically by displayOrder and nearest center` |
| 3 | `097bf7b49ed15bd121af9c26dc4661500f6578cc` | `fix(store): keep optional identityVersion visible by default in seller identity form` |
| 4 (this commit) | `<follows 097bf7b4>` | Documentation/evidence closeout (`PHASE_1_CHIEF_ARCHITECT_COMPLETION.{md,json}` only; zero code diff vs `097bf7b4`) |

Production (`https://ktcouriers.com`) was queried **strictly read-only**:
- `GET https://ktcouriers.com/api/health` -> `200 {"status":"ok","service":"kt-couriers"}`
- `GET https://ktcouriers.com/api/ready` -> `200 {"status":"ready","database":"reachable","redis":{"configured":true,"connected":true,"status":"HEALTHY"}}`
- Zero live mutations, charges, refunds, transfers, seeds, or pushes were executed.

---

## 3. Defect & Work-Package Traceability

| ID | Summary | Canonical Files Changed / Verified | Verification Evidence |
|---|---|---|---|
| `P1-01` | PayFast runtime retirement & Paystack authority | `lib/payments/{return-url-policy.ts,reconciliation-policy.ts}`, `lib/services/payment-reconciliation.service.ts`, `lib/subscriptions/composition-root.ts`, `app/(payments)/payments/payfast/{return,cancel}/page.tsx`, `app/api/{store/subscription,subscriptions/customer}/prepare-payment/route.ts`, `app/(admin)/admin/payment-webhooks/{page,[id]/page}.tsx`, `compose.yml`, `docs/operations/deployment-runbook.md` | `tests/payments/payfast-retirement-guard.test.ts`, `test:paystack:contract` (`24/24`), `test:paystack:invariants` (`23/23`), `test:payments` (`82/82`), `tests/r22/protected-cross-role-qa.test.ts` |
| `P1-02` / `DEF-03` / `DEF-04` | Unified session, redirects, cookie/origin & saved address prefill | `app/(auth)/login/page.tsx`, `lib/auth/guards.ts`, `components/public-v3/redesign/MarketingFooter.tsx`, `lib/client-platform/delivery.service.ts`, `lib/security/request-origin.ts`, `app/(store)/store/new-delivery/page.tsx`, `components/forms/PublicDeliveryQuoteForm.tsx`, `lib/marketplace-checkout/customer-checkout-prefill.ts`, `components/public-v2/commerce/CheckoutExperience.tsx` | `tests/auth/p1-02-identity-address-continuity.test.ts`, `customer-identity-lifecycle.spec.ts` (`1440px`, `390px`), `checkout-saved-address-l01.spec.ts` (`1440px`, `390px`, `320px`) |
| `P1-03` / `DEF-06` | Quoting surcharge parity, seeded Jhb/Pta coverage, deterministic zone match, high-risk editor | `lib/maps/{seeded-regions.ts,delivery-zone.service.ts}`, `prisma/seed.ts`, `lib/marketplace-checkout/{courier-tariff-calculation.ts,matrix-quote.service.ts}`, `components/admin/{HighRiskAreasEditor.tsx,SettingsManager.tsx}` | `tests/marketplace-checkout/p1-03-quoting-coverage-risk.test.ts`, `tests/maps/province-delivery-zone.test.ts` (`11/11`), `l01-l02-coverage-and-suburb.integration.test.ts`, `anonymous-courier-quote.spec.ts`, `store-parcel-quote.spec.ts` |
| `P1-04` / `DEF-05` / `DEF-10` | Storefront operating hours & zero-friction unregistered seller onboarding | `lib/services/{storefront-catalog.service.ts,store-seller-identity.service.ts}`, `lib/validation/store-seller-identity.ts`, `components/public-v2/marketplace/{MarketplaceLanding.tsx,StoreCinema.tsx}`, `components/store/StoreSellerIdentityForm.tsx` | `tests/client-platform/p1-04-store-readiness-seller-identity.test.ts`, `vendor-onboarding-v001-v004-closure.integration.test.ts`, `vendor-onboarding-v005-v008.spec.ts` (`2/2`) |
| `P1-05`..`P1-07` / `DEF-01` / `DEF-02` / `DEF-07` / `DEF-08` | Unpaid expiry deferral, webhook worker sandbox guard, uniform dispatch funding gate | `lib/services/{parcel-unpaid-expiry.service.ts,paystack-webhook-application.service.ts,dispatch-assignment.service.ts}` | `tests/payments/p1-05-to-07-webhook-expiry-dispatch.test.ts`, `tests/dispatch/parcel-dispatch-funding-gate.test.ts`, `courier-payment-acceptance-alerts.spec.ts`, `marketplace-checkout-{customer,payment}.spec.ts`, `phase2-canonical` (`43/43`) |
| `P1-08`..`P1-10` / `DEF-09` | Custody, PDFs/waybill/POD, COD deposit-backed core & ledger invariants | Verified canonical custody, PDF, tracking, COD deposit/shortage and double-entry ledger paths (`tests/shipment-documents`, `p0-shipment-documents-and-tracking-postgres`, `courier-payment-cod-expiry-closure`, `phase-b-commerce-closure-postgres`) | `driver-canonical-delivery.spec.ts`, `cod-custody-remittance.spec.ts`, `cod-physical-exception.spec.ts`, `phase2-canonical` (`43/43`), `recovery:drill` (`PASS`) |
| `P1-11` / `DEF-11` | Admin & SuperAdmin system alert inbox | `lib/auth/permission-keys.ts`, `lib/notifications/admin-alert-dispatch.service.ts`, `components/protected-v2/notification-admin/NotificationAdministrationPage.tsx`, `app/(admin)/admin/notifications/{page.tsx,inbox/page.tsx}` | `tests/notifications/p1-11-admin-alert-inbox.test.ts`, `tests/phase25/permission.test.ts` (`5/5`), `courier-payment-acceptance-alerts.spec.ts`, `transactional-notifications.spec.ts` |

---

## 4. Direct Verification Ledger

### 4.1 Verified Strictly After Final Implementation Commit (`097bf7b4`)

| Suite / Command | Scope & Environment | Exact Result |
|---|---|---|
| `$env:NODE_OPTIONS="--no-experimental-webstorage"; npm run test:coverage` | All unit/component/policy/source-audit suites (`vitest.config.ts`) | **PASS**: `1208 / 1208` test files, `6077 / 6077` tests passed (`55.69%` stmts, `51.24%` branch, `56.04%` funcs, `58.86%` lines) |
| `npm run test:payments` | Payment unit & invariant suites | **PASS**: `82 / 82` test files passed |
| `npm run test:integration:closure:host` | 59 isolated PostgreSQL 16 integration suites (137 migrations deployed) | **PASS**: `59 / 59` files (`118` Vitest suites), `326 / 326` tests passed, `0` failed, `0` skipped (`output/production-closure/postgres-host.json`) |
| `node scripts/new-phase1-command.mjs docker:migration-smoke` | Fresh empty Docker DB -> 137 migrations -> 2x seed -> schema diff | **PASS** (exit `0`) |
| `node scripts/new-phase1-command.mjs test:integration:pricing` | Isolated PostgreSQL pricing concurrency & quote invariants | **PASS**: `2 / 2` files, `3 / 3` tests |
| `npm run migrations:check` | Migration safety linter | **PASS**: baseline + `136` incremental + `8` archived |
| `npm run typecheck` | `next typegen && tsc --noEmit` | **PASS** (exit `0`) |
| `npm run lint` | ESLint across repo | **PASS** (exit `0`) |
| `node --test scripts/critical-skip-closure.test.mjs scripts/production-certification-workflow.test.mjs` | Release-critical crosswalk & CI workflow tests | **PASS**: `25 / 25` tests passed |
| `$env:KT_E2E_HOST_HEAP_MB="4096"; npm run build:e2e-host` | Sanitized host Next.js 16.4.6 standalone build | **PASS**: `buildId=9cmLO19dw6zWZ_5yUItme`, `558` routes (`e2e-host-standalone-097bf7b49ed15bd121af9c26dc4661500f6578cc.json`) |
| `$env:KT_E2E_USE_HOST_STANDALONE="true"; PLAYWRIGHT_BROWSER_CHANNEL="chromium"; npm run test:e2e -- --phase1-catalog` | Isolated Compose (PostgreSQL 16 + Redis 7 + network-egress-blocked app container + Chromium 149) 7-stage plan | **PASS**: `storefront-variant-target` (`1/1`), `storefront-product-detail` (`5/5`), `catalog-1440` (`3/3`), `catalog-both` (`6/6`), `employee-1440` (`1/1`), `employee-both` (`2/2`), `full-chromium` (`174/174`) — `0` failed, `0` skipped, `0` flaky (`output/production-closure/phase1-browser-stages.json`) |
| `npm run test:e2e -- --phase2-canonical` | Isolated HTTP + PostgreSQL canonical checkout/refund/driver/COD suite | **PASS**: `20 / 20` files (`38` suites), `43 / 43` tests passed (`output/production-closure/phase2-canonical-vitest.json`) |
| `npm run test:e2e -- --project=mobile --project=keyboard` | Playwright mobile (`Pixel 5`) & keyboard accessibility projects | **PASS**: `6 / 6` tests passed (`e2e-runtime-1796181719746-4700.json`) |

### 4.2 Verified Earlier on Clean Disposable Containers (Modules Unchanged in `a173dc20`/`097bf7b4`)

- `npm run test:integration:redis-rate-limit`: `1` file, `7 / 7` passed (real Redis 7 fail-closed distributed rate limits)
- `npm run test:integration:bola-authority`: `1` file, `10 / 10` passed (real PostgreSQL BOLA matrix)
- `node scripts/new-phase1-command.mjs docker:gate4`: `11 / 11` Gate 4 suites (`13` scenarios, `32` tests, schema drift = 0)
- `node scripts/new-phase1-command.mjs recovery:drill`: `PASS` (`dumpRestore: PASS`, `historicalUpgrade: PASS`, `fixtureCountsAndHashes: MATCH`, `ledgerInvariants: PASS`)
- `node scripts/new-phase1-command.mjs test:integration:{migration-upgrade,catalog,storefront,marketplace-checkout,store-orders,auth,permissions,orders,dispatch,cross-module,driver-operations,ledger,payment-foundation,refunds,withdrawals,webhook-concurrency,driver-earnings,store-earnings}`: All exit `0`
- `npm run test:refunds`, `npm run test:security:bola`, `npm run test:processors`: All passed (exit `0`)

### 4.3 Non-Passed / Gated Items Reported Honestly

- **`npm run test:e2e -- --project=qa-operational`**: Exited `1` in `compose.e2e.yml` because `QA_ACCEPTANCE_LANE_ENABLED` defaults to disabled in standard E2E builds (`QA_CONFIG_UNAVAILABLE`). Underlying PostgreSQL QA acceptance suites (`qa-acceptance-lane-postgres.integration.test.ts` and `qa-closeout-e01-e07-postgres.integration.test.ts`) passed cleanly inside `test:integration:closure:host`.
- **External & Human Release Boundaries (`BLOCKED_EXTERNAL` / `NOT_RUN_EXTERNAL`)**:
  - Live Paystack secret keys, live webhook signature verification against real Paystack, real card R10/live settlement, and Paystack Transfers approval for withdrawals.
  - External Google Maps production quota / Resend transactional email delivery to operator/admin recipients.
  - Independent two-person operator/finance reviews, commercial COD & delivery-policy approvals, least-privilege read-only audit against live production DB, and authorized `git push` / production deployment.
