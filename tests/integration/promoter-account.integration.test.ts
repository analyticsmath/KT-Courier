import { expect, it } from "vitest";
import { phase25User, withDisposablePhase25Scenario } from "./phase25-scenario-support";
import { PromoterLifecycleService } from "@/lib/promoters/lifecycle.service";
import { createPromoterAgreementVersion, approvePromoterAgreementVersion, activatePromoterAgreementVersion } from "@/lib/promoters/promoter-agreement.service";

it("persists application, independent compliance review, signed agreement and account lifecycle", () => withDisposablePhase25Scenario(async (db, marker) => {
  const user = await phase25User(db, marker);
  const admin = await phase25User(db, `${marker}-admin`, "ADMIN");
  const service = new PromoterLifecycleService(db);
  const account = await service.submitPromoterApplication({ userId: user.id, legalName: "Disposable account", operationId: `${marker}-apply` });
  expect((await db.promoterAccount.findUniqueOrThrow({ where: { id: account.id } })).status).toBe("APPLIED");
  await service.reviewPromoterApplication({ promoterAccountId: account.id, approved: true, operationId: `${marker}-review` });
  await expect(service.activatePromoterAccount({ promoterAccountId: account.id, operationId: `${marker}-early` })).rejects.toMatchObject({ code: "PROMOTER_NOT_ELIGIBLE" });
  const agreement = await createPromoterAgreementVersion(db, { operationId: `${marker}-agreement`, title: "Disposable agreement", termsContent: "Disposable programme terms", disclosureRequirements: "Test disclosure requirements", prohibitedConduct: "Test prohibited conduct", privacyTerms: "Disposable privacy terms", taxNotice: "Disposable tax notice", terminationPolicy: "Test termination policy", effectiveFrom: new Date(Date.now() - 1000) });
  await approvePromoterAgreementVersion(db, { reference: agreement.publicReference, approvedByUserId: admin.id, operationId: `${marker}-approve` });
  await activatePromoterAgreementVersion(db, { reference: agreement.publicReference, operationId: `${marker}-publish` });
  await service.acceptPromoterAgreement({ promoterAccountId: account.id, agreementVersionId: agreement.id, operationId: `${marker}-accept` });
  await service.updatePromoterCompliance({ promoterAccountId: account.id, actorUserId: admin.id, identityStatus: "VERIFIED", taxProfileStatus: "READY", payoutReadinessStatus: "READY", evidenceReference: `${marker}-review`, operationId: `${marker}-compliance` });
  await service.activatePromoterAccount({ promoterAccountId: account.id, operationId: `${marker}-activate` });
  expect(await db.promoterAgreementAcceptance.count({ where: { promoterAccountId: account.id, agreementVersionId: agreement.id } })).toBe(1);
  expect((await db.promoterAccount.findUniqueOrThrow({ where: { id: account.id } })).status).toBe("ACTIVE");
  await service.suspendPromoterAccount({ promoterAccountId: account.id, operationId: `${marker}-suspend` });
  await service.terminatePromoterAccount({ promoterAccountId: account.id, operationId: `${marker}-terminate` });
  expect((await db.promoterAccount.findUniqueOrThrow({ where: { id: account.id } })).status).toBe("TERMINATED");
  expect((await db.promoterEventIntent.findMany({ where: { aggregateReference: account.publicReference }, select: { eventType: true } })).map(row => row.eventType)).toEqual(expect.arrayContaining(["PROMOTER_APPLICATION_SUBMITTED", "PROMOTER_APPROVED", "PROMOTER_ACTIVATED", "PROMOTER_SUSPENDED", "PROMOTER_TERMINATED"]));
}));
