# Driver earning integration validation

The gated runner creates a unique Compose project, disposable database, shadow database, credentials, port and volume namespace; it refuses the canonical project, disables external network access, deploys migrations, seeds structural permissions only, runs the dedicated Vitest config serially, and removes the disposable volume.

Seven PostgreSQL files encode all 40 numbered scenarios across accrual/assignment/handoff, concurrency/idempotency/rollback, release, refunds/final cents, reversal/commission coordination, scanner behavior and cross-module/production-lock invariants. The two Chromium files cover driver ownership/privacy and finance evidence/explicit-DENY/control absence at the required responsive viewports. CI runs both files explicitly with a preflight and exact receipt; Chromium retains traces/screenshots/video only on failure through the repository Playwright config. The disposable runner's internal opt-in is a safety boundary, not a release bypass.

Do not run these against a canonical database. Deep validation must include Prisma generation/drift/typecheck, clean bootstrap, live assignment/POD compatibility, concurrent store-plus-driver attribution, refund/release races, Phase 13 transfer and browser flows.
