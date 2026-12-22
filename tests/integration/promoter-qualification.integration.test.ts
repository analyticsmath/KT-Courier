import { expect, it } from "vitest";
import { phase25Attribution, withDisposablePhase25Scenario } from "./phase25-scenario-support";
import { observePromoterQualificationEvidence, confirmPromoterQualification } from "@/lib/promoters/qualification-earning.service";

it("refuses asserted success flags without real settled receipt and quarantines an unsubstantiated observed event", () => withDisposablePhase25Scenario(async (db, marker) => {
  const { attribution, version } = await phase25Attribution(db, marker);
  const input = { attributionId: attribution.id, subjectType: "CUSTOMER", qualifyingEventType: version.qualifyingEventType, paymentSucceeded: true, paymentSettled: true, fulfilmentCompleted: true, courierOrderId: `${marker}-absent-order`, operationId: `${marker}-observe` };
  await expect(observePromoterQualificationEvidence(db, input)).rejects.toMatchObject({ code: "PROMOTER_NOT_ELIGIBLE" });
  expect(await db.promoterQualification.count({ where: { attributionId: attribution.id } })).toBe(0);
  const observed = await db.promoterQualification.create({ data: { publicReference: `${marker}-q`, attributionId: attribution.id, programVersionId: version.id, status: "EVIDENCE_OBSERVED", qualifyingEventType: version.qualifyingEventType, evidenceFingerprint: marker, operationId: `${marker}-q`, requestHash: marker } });
  await confirmPromoterQualification(db, { qualificationId: observed.id, requireCanonicalEvidence: true, operationId: `${marker}-confirm` });
  expect((await db.promoterQualification.findUniqueOrThrow({ where: { id: observed.id } })).status).toBe("RECONCILIATION_REQUIRED");
  expect(await db.promoterReconciliationCase.count({ where: { qualificationId: observed.id, reason: "QUALIFYING_EVENT_MISMATCH", status: "OPEN" } })).toBe(1);
}));
