import { expect, it } from "vitest";
import { phase25Attribution, withDisposablePhase25Scenario } from "./phase25-scenario-support";
import { scanPromoterReconciliation, rescanPromoterReconciliationCase } from "@/lib/promoters/promoter-reconciliation.service";
import { openPromoterFraudCase, confirmPromoterFraud, evaluatePromoterAttributionRisk } from "@/lib/promoters/promoter-fraud.service";

it("retains a case during real attribution divergence and closes only after canonical evidence converges", () => withDisposablePhase25Scenario(async (db, marker) => {
  const first = await phase25Attribution(db, marker);
  // Distinct programme versions can contain conflicting claims on one customer.
  const duplicate = await phase25Attribution(db, `${marker}-duplicate`, { existingCustomer: first.customer });
  const [row] = await scanPromoterReconciliation(db, { attributionId: first.attribution.id, comparison: { touchValid: true, duplicateAttribution: true }, operationId: `${marker}-scan` });
  expect(row.reason).toBe("DUPLICATE_ATTRIBUTION");
  await rescanPromoterReconciliationCase(db, { reference: row.publicReference });
  expect((await db.promoterReconciliationCase.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("OPEN");
  const fraudCase = await openPromoterFraudCase(db, {
    promoterAccountId: duplicate.account.id, attributionId: duplicate.attribution.id,
    subjectType: "CUSTOMER", reason: "SELF_REFERRAL",
    decision: evaluatePromoterAttributionRisk({ sameVerifiedEmail: true }),
    operationId: `${marker}-fraud`,
  });
  await confirmPromoterFraud(db, { reference: fraudCase.publicReference, operationId: `${marker}-confirm` });
  await rescanPromoterReconciliationCase(db, { reference: row.publicReference });
  expect((await db.promoterReconciliationCase.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("RESOLVED");
}));

it("retains a case for immutable invalid touch evidence and refuses to rewrite that evidence", () => withDisposablePhase25Scenario(async (db, marker) => {
  const { touch, attribution } = await phase25Attribution(db, marker, { validityStatus: "INVALID" });
  const [row] = await scanPromoterReconciliation(db, { attributionId: attribution.id, comparison: { touchValid: false }, operationId: `${marker}-scan` });
  expect(row.reason).toBe("ATTRIBUTION_WITHOUT_VALID_TOUCH");
  await expect(db.$transaction(async (tx) => tx.promoterTouch.update({ where: { id: touch.id }, data: { validityStatus: "VALID" } }))).rejects.toThrow(/immutable record cannot be changed/i);
  await rescanPromoterReconciliationCase(db, { reference: row.publicReference });
  expect((await db.promoterReconciliationCase.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("OPEN");
}));
