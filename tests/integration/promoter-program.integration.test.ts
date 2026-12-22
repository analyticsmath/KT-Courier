import { expect, it } from "vitest";
import { phase25User, phase25Enrolment, withDisposablePhase25Scenario } from "./phase25-scenario-support";
import { PromoterLifecycleService } from "@/lib/promoters/lifecycle.service";

it("persists versioned ranks, requires independent approval and enrolls only against the approved reward plan", () => withDisposablePhase25Scenario(async (db, marker) => {
  const actor = await phase25User(db, `${marker}-author`, "ADMIN");
  const reviewer = await phase25User(db, `${marker}-reviewer`, "SUPER_ADMIN");
  const { account } = await phase25Enrolment(db, `${marker}-existing`);
  const code = marker.toUpperCase();
  const startsAt = new Date(Date.now() - 86400000);
  const plan = await db.commissionPlan.create({ data: { publicReference: `${marker}-plan`, subjectType: "COURIER_ORDER", scopeKey: `PROMOTER:${code}`, versionNumber: 1, basisType: "ORDER_TOTAL", effectiveFrom: startsAt, createdByUserId: actor.id, approvedByUserId: reviewer.id, approvedAt: new Date(), activatedAt: new Date(), status: "ACTIVE", calculationVersion: "phase25-test", rules: { create: [{ publicReference: `${marker}-rule`, ruleCode: "DIRECT", allocationType: "BENEFICIARY_COMMISSION_PAYABLE", beneficiaryType: "PROMOTER", calculationMethod: "PERCENTAGE_BPS", rateBasisPoints: 500, priority: 1 }] } } });
  const service = new PromoterLifecycleService(db);
  const terms = { attributionWindowDays: 30, qualifyingEventType: "CUSTOMER_FIRST_COMPLETED_SETTLED_COURIER_ORDER", qualificationHoldDays: 7, commissionPlanVersionId: plan.id, geographicPolicyVersion: "test", fraudPolicyVersion: "test", disclosurePolicyVersion: "test", reversalPolicyVersion: "test", legalTermsVersion: "test", startsAt };
  const config = { rankDefinitions: [{ code: "STARTER", displayName: "Starter", rankOrder: 0, qualificationRuleCodes: ["DIRECT"] }], qualificationRules: [{ code: "DIRECT", type: "DIRECT_REFERRAL_COUNT", configuration: { minimum: 0 }, required: true }] };
  const draft = await service.createPromoterProgramDraft({ code, name: "Disposable programme", targetType: "CUSTOMER", actorUserId: actor.id, versionTerms: terms, ...config, operationId: `${marker}-draft` });
  const ids = { programId: draft.id, programVersionId: draft.version.id };
  expect(await db.promoterRankDefinition.count({ where: { programVersionId: draft.version.id, code: "STARTER" } })).toBe(1);
  await service.submitPromoterProgram({ ...ids, actorUserId: actor.id, operationId: `${marker}-submit` });
  await expect(service.approvePromoterProgram({ ...ids, createdByUserId: actor.id, approvedByUserId: actor.id, operationId: `${marker}-selfapprove` })).rejects.toMatchObject({ code: "PROMOTER_FORBIDDEN" });
  await service.approvePromoterProgram({ ...ids, createdByUserId: actor.id, approvedByUserId: reviewer.id, operationId: `${marker}-approve` });
  await service.activatePromoterProgram({ ...ids, operationId: `${marker}-activate` });
  const enrol = await service.enrollPromoterInProgram({ promoterAccountId: account.id, programVersionId: draft.version.id, operationId: `${marker}-enroll` });
  expect((await db.promoterEnrollment.findUniqueOrThrow({ where: { id: enrol.id } })).status).toBe("ACTIVE");
  await expect(service.updatePromoterProgramDraft({ ...ids, code, name: "Changed", targetType: "CUSTOMER", versionTerms: terms, ...config, operationId: `${marker}-change` })).rejects.toMatchObject({ code: "PROMOTER_NOT_ELIGIBLE" });
  expect((await db.promoterProgramVersion.findUniqueOrThrow({ where: { id: draft.version.id } })).status).toBe("ACTIVE");
}));
