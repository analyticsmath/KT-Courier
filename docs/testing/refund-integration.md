# Refund Integration Validation

The deterministic refund integration and browser suites are mandatory CI jobs. They use isolated fixtures and a non-networked provider; they do not exercise a live processor or claim a real refund occurred.

scripts/refund-integration-test.mjs requires KT_REFUND_INTEGRATION_APPROVED=true. The fixture additionally requires a uniquely named kt-couriers-refund-* Compose project and a test/refund-marked database URL. The canonical database volume must never be used. The internal opt-in confirms disposable test scope; it is not a workflow or release bypass. The provider is deterministic and makes no external payment request.

The PostgreSQL scenarios cover full/partial/multiple/final-cent refunds, one-cent over-refund, concurrent row-lock behavior, same-key replay and changed-payload conflict, platform/beneficiary commission clawback, downstream-release blocking, exact cancellation/rejection release, wallet completion and rollback, provider success/failure/unknown/query, duplicate evidence and ID conflicts, insufficient cash, maker-checker, immutable data, no payment/order mutation, no fee, no banking data, and the production lock.

The browser scaffolds cover customer wallet/refund headings, balances, transaction history, full/partial request validation, lock explanation, cancellation, status privacy, finance review/approval/separate processing, provider fixture, reconciliation, funding breakdown, explicit DENY, and absence of banking, credentials, amount editing, and mark-success controls. Mandatory CI runs the supported Chromium selection without external banking; the repository Playwright configuration retains failure-only traces.

Any focused local run must use the disposable runner. Results are exact-source execution evidence only; they do not represent an actual processor refund or commercial approval.
