# Phase 2 — operational and financial engineering closure

Baseline `ba7179e25b588ecd426ff0b109756b3b4c560a42`, main. Scope: the final three-phase developer completion plan and its functional completion matrix. This record describes engineering changes and validation, not a commercial launch authorization.

## Phase 1 follow-through

The storefront-integration job in run 49928572954 executed all 38 tests successfully (11 files); its strict qualification reader expected 37. The PostgreSQL compatibility reader, stage receipt reader, qualification documentation and evidence-reader fixture now agree on 38. No stage, test, or evidence requirement was removed. Both storefront browser and accessibility jobs on the baseline succeeded. Existing per-store certification, reservation-aware last-unit checkout, and independent admission rules are retained.

## Operational and financial fixes

| Workflow | Defect corrected | Regression coverage |
|---|---|---|
| Parcel digital booking | A new payment could begin after the 24-hour unpaid deadline while expiry work was queued; provider request admission could race with expiry. Reject new late attempts, preserve existing idempotent replay, and require an attempt still be reserved before contacting the provider. | payment subject, provider session, expiry |
| Expiry/recovery | Old unresolved payments could starve later overdue bookings; pending webhooks could be overlooked when no processor was linked. Keyset cursor with wrap-around, database-persisted only on non-dry-run; defer active/uncertain attempts and pending verified event processing. | parcel unpaid expiry, webhook-expiry-dispatch |
| COD admission | A later event could hide the original high-risk commitment; legacy full COD collection needed canonical funding verification. Preserve original commitment and deposit evidence, reject uncollected restricted cash; allow actual custody reconciliation. | courier payment readiness, COD collection funding |
| COD settlement | Standalone final remittance after partial settlement released the original obligation instead of remaining custody. Use outstanding principal, cumulative amounts and actual tranche receipt; reject conflicting operation IDs. | cash reconciliation; existing canonical PostgreSQL case extended |
| Cash proof/driver capacity | Copy-uploaded proof could be reused; approved tranches could be counted again as pending; overdue suspense was overlooked. Lock by evidence checksum, reject re-use, sum only pending allocations and include overdue under-reconciliation cash. | driver cash, capacity, existing PostgreSQL batch case extended |
| Split funding | Marketplace finalization/settlement and courier earning accrual compared the provider-only amount with total digital allocation; metadata alone was not proof of wallet consumption. Resolve the exact immutable, unreversed wallet-consumption posting with ownership, subject, amount, account, and isolation checks; carry total verified funding through finalization, settlement, store operations, promotion commitment and linked courier generation. Multi-store linked courier validates against the parent digital total. | split wallet funding positive/missing/foreign/reversed/wrong-account/wrong-amount cases, existing marketplace/earnings regressions |
| Customer tracking | A delayed GPS upload appeared newly captured; rejected GPS could poison later speed validation; permission could change before write. Use client capture time, last accepted samples, and transactional authorization. Prevent marketplace tracking updates after cancellation/rejection. | driver location evidence, marketplace delivery tracking |
| Waybill/POD recovery | An old held record could permanently occupy the recovery window. Persist and wrap an ordered cursor; issue only via existing canonical document service; dry runs do not advance. | shipment recovery cursor |

The existing canonical ledger remains authoritative. No new database migration, provider charges, payout, changes to rates or banking instructions, seller certification, or fabricated approval evidence were introduced. Cursor values use the existing SystemSetting model. The strengthened PostgreSQL scenarios retain the existing number of integration tests to satisfy the strict inventory.

## Validation and responsibilities

- The preceding exact baseline hosted run passed the storefront tests themselves, browser/accessibility checks and isolated operational/financial tests observed before this work. These are not evidence for the successor SHA.
- Local full-suite, TypeScript and certification verification results are recorded in the delivery report for this commit. PostgreSQL integration and browser acceptance remain hosted checks; the local runner has no PostgreSQL/Docker instance.
- Actual vendor details, approved commission agreements, delivery and banking inputs, provider entitlements and independent reviews belong to the corresponding operators. An absent individual approval is not evidence of a coding defect and must not block unrelated eligible records. No existing controls were bypassed.
- Phase 3 programme completion and final handover remain separate. The owner handbook is not regenerated here.
