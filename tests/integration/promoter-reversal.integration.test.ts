import { expect, it } from "vitest";
import { phase25HeldEarning, withDisposablePhase25Scenario } from "./phase25-scenario-support";
import { reversePromoterEarning } from "@/lib/promoters/qualification-earning.service";

it("rejects a reversal above the immutable earning and routes a paid-out reversal to reconciliation", () => withDisposablePhase25Scenario(async (db, marker) => {
  const { earning } = await phase25HeldEarning(db, marker);
  await expect(reversePromoterEarning(db, { earningId: earning.id, amount: "5.01", operationId: `${marker}-excess` })).rejects.toMatchObject({ code: "PROMOTER_NOT_ELIGIBLE" });
  expect((await db.promoterEarning.findUniqueOrThrow({ where: { id: earning.id } })).reversedAmount.toFixed(2)).toBe("0.00");
  await db.promoterEarning.update({ where: { id: earning.id }, data: { status: "WITHDRAWN", withdrawnAmount: "5.00" } });
  await reversePromoterEarning(db, { earningId: earning.id, amount: "5.00", operationId: `${marker}-paid-reverse` });
  const row = await db.promoterEarning.findUniqueOrThrow({ where: { id: earning.id } });
  expect(row.status).toBe("RECONCILIATION_REQUIRED");
  expect(row.reversedAmount.toFixed(2)).toBe("0.00");
  expect(row.reversalLedgerJournalId).toBeNull();
  expect(await db.promoterReconciliationCase.count({ where: { earningId: earning.id, reason: "WITHDRAWAL_EVIDENCE_MISMATCH", status: "OPEN" } })).toBe(1);
}));
