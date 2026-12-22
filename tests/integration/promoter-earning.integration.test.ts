import { expect, it } from "vitest";
import { phase25HeldEarning, withDisposablePhase25Scenario } from "./phase25-scenario-support";
import { accruePromoterQualificationCommission, releasePromoterEarning, markPromoterQualificationReleasable } from "@/lib/promoters/qualification-earning.service";

it("refuses duplicate accrual and premature release; held commission creates no withdrawable balance", () => withDisposablePhase25Scenario(async (db, marker) => {
  const { account, qualification, earning } = await phase25HeldEarning(db, marker);
  await expect(accruePromoterQualificationCommission(db, { qualificationId: qualification.id, operationId: `${marker}-duplicate` })).rejects.toMatchObject({ code: "PROMOTER_NOT_ELIGIBLE" });
  expect((await markPromoterQualificationReleasable(db, { qualificationId: qualification.id, operationId: `${marker}-early` })).count).toBe(0);
  await expect(releasePromoterEarning(db, { earningId: earning.id, operationId: `${marker}-release` })).rejects.toMatchObject({ code: "PROMOTER_NOT_ELIGIBLE" });
  const stored = await db.promoterEarning.findUniqueOrThrow({ where: { id: earning.id } });
  expect(stored.grossAmount.toFixed(2)).toBe("5.00");
  expect(stored.payableAmount.toFixed(2)).toBe("0.00");
  expect(stored.releaseLedgerJournalId).toBeNull();
  expect(await db.wallet.count({ where: { ownerType: "PROMOTER", ownerId: account.id } })).toBe(0);
  expect(await db.promoterEarning.count({ where: { qualificationId: qualification.id } })).toBe(1);
}));
