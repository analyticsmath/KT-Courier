# KT Courier — CI Qualification & Release Truth Matrix

## Mandatory CI on main

.github/workflows/ci.yml defines 24 jobs. Every job checks out the exact event SHA; workflow permissions are read-only; provider calls are disabled and email uses the console provider. The 14 supported domain jobs below are unconditional. ENABLE_DEFERRED_* variables do not control current CI execution.

| Area | Required jobs |
| :--- | :--- |
| Payment foundation | payment-foundation-integration, payment-foundation-e2e |
| Withdrawal | withdrawal-integration, withdrawal-e2e |
| Refund | refund-integration, refund-e2e |
| Store earnings | store-earning-integration, store-earning-e2e |
| Driver earnings | driver-earning-integration, driver-earning-e2e |
| Storefront | e2e-chromium, storefront-integration, storefront-e2e, storefront-accessibility |

Payment foundation, driver earnings, storefront accessibility, keyboard navigation, and the full Chromium/mobile/keyboard run use explicit selectors, a --list preflight, exact reviewed case counts, a zero skip/flaky check, and a source-bound receipt. The list and execution receipts are separate by stage.

Storefront integration uses an ephemeral PostgreSQL 16 service, a loopback-only disposable database URL, explicit Prisma generation and migrations, the safe Postgres runner, and an exact-source receipt. It does not use a production database or provider credentials.

PostgreSQL 18 compatibility is exercised separately in the same CI inventory: payment foundation keeps its PostgreSQL 16 baseline and repeats the suite on PostgreSQL 18 using the version-specific `/var/lib/postgresql` volume mount; storefront preserves its PostgreSQL 16 result and runs the same 37-test/11-file suite against a separate PostgreSQL 18 service. Exact-source receipts include the applied migration history, required `btree_gist`/`pg_trgm`/`unaccent` extensions, Prisma client/engine versions, and actual test file/title inventory. These isolated runs are compatibility evidence only, not proof against either production database.

PayFast positive-path jobs and their controls are retired. Paystack is the supported provider. Historical PayFast rows remain available to read-only history and integrity checks.

## Certification and release authority

The primary readiness collector retains its existing 10-job named subset for compatibility with historical receipts. It also requires a completed successful CI run for the exact main SHA. Since all current CI jobs are unconditional, a failure in any of the 24 jobs makes the run ineligible. Engineering Certification remains a separate 26-job workflow with its own PostgreSQL, browser, recovery, and artifact evidence.

A green CI run proves the recorded engineering checks passed. It does not authorize commercial operation, publish provider credentials, accept live payments, or satisfy production backup/restore and independent business acceptance.

The PostgreSQL 16 and PostgreSQL 18 results remain separate evidence. Neither isolated version is represented as a test against a production database.
