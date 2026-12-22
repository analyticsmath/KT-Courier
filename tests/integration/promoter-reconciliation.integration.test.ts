import { expect, it } from "vitest";
import { phase25Attribution, withDisposablePhase25Scenario } from "./phase25-scenario-support";
import { scanPromoterReconciliation, rescanPromoterReconciliationCase } from "@/lib/promoters/promoter-reconciliation.service";

it("retains a case during real attribution divergence and closes only after canonical evidence converges", () => withDisposablePhase25Scenario(async (db, marker) => {
  const { touch, attribution } = await phase25Attribution(db, marker);
  // Simulate a historical inconsistency in the isolated fixture, not an admin operation.
  await db.promoterTouch.update({ where: { id: touch.id }, data: { validityStatus: "INVALID" } });
  const [row] = await scanPromoterReconciliation(db, { attributionId: attribution.id, comparison: { touchValid: false }, operationId: `${marker}-scan` });
  expect(row.reason).toBe("ATTRIBUTION_WITHOUT_VALID_TOUCH");
  await rescanPromoterReconciliationCase(db, { reference: row.publicReference });
  expect((await db.promoterReconciliationCase.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("OPEN");
  await db.promoterTouch.update({ where: { id: touch.id }, data: { validityStatus: "VALID" } });
  await rescanPromoterReconciliationCase(db, { reference: row.publicReference });
  expect((await db.promoterReconciliationCase.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("RESOLVED");
}));
