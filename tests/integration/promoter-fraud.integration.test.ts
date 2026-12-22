import { expect, it } from "vitest";
import { phase25HeldEarning, withDisposablePhase25Scenario } from "./phase25-scenario-support";
import { evaluatePromoterAttributionRisk, openPromoterFraudCase, reviewPromoterFraudCase, confirmPromoterFraud } from "@/lib/promoters/promoter-fraud.service";
import { releasePromoterEarning } from "@/lib/promoters/qualification-earning.service";

it("deduplicates deterministic fraud cases, invalidates attribution and blocks earning release", () => withDisposablePhase25Scenario(async (db, marker) => {
  const { attribution, account, qualification, earning } = await phase25HeldEarning(db, marker);
  const decision = evaluatePromoterAttributionRisk({ sameVerifiedEmail: true });
  expect(decision.outcome).toBe("BLOCK_ATTRIBUTION");
  const input = { promoterAccountId: account.id, attributionId: attribution.id, qualificationId: qualification.id, subjectType: "CUSTOMER", reason: "SELF_REFERRAL", decision, operationId: `${marker}-fraud` };
  const opened = await openPromoterFraudCase(db, input);
  expect((await openPromoterFraudCase(db, input)).id).toBe(opened.id);
  await reviewPromoterFraudCase(db, { reference: opened.publicReference });
  await confirmPromoterFraud(db, { reference: opened.publicReference, operationId: `${marker}-confirm` });
  expect((await db.promoterFraudCase.findUniqueOrThrow({ where: { id: opened.id } })).status).toBe("CONFIRMED");
  expect((await db.promoterAttribution.findUniqueOrThrow({ where: { id: attribution.id } })).status).toBe("INVALIDATED");
  expect((await db.promoterQualification.findUniqueOrThrow({ where: { id: qualification.id } })).status).toBe("INVALIDATED");
  await expect(releasePromoterEarning(db, { earningId: earning.id, operationId: `${marker}-release` })).rejects.toMatchObject({ code: "PROMOTER_NOT_ELIGIBLE" });
  expect((await db.promoterEarning.findUniqueOrThrow({ where: { id: earning.id } })).payableAmount.toFixed(2)).toBe("0.00");
}));
