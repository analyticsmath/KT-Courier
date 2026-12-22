import { expect, it } from "vitest";
import { phase25Enrolment, phase25User, withDisposablePhase25Scenario } from "./phase25-scenario-support";
import { PromoterLifecycleService } from "@/lib/promoters/lifecycle.service";
import { bindPromoterReferralAtSignup } from "@/lib/promoters/signup-attribution";
import { generatePromoterCode } from "@/lib/promoters/code-security";

it("binds the actual signup once, refuses token reuse and self-referral", () => withDisposablePhase25Scenario(async (db, marker) => {
  const { user, account, version, enrollment } = await phase25Enrolment(db, marker);
  const service = new PromoterLifecycleService(db);
  const code = generatePromoterCode();
  await service.createPromoterReferralCode({ promoterAccountId: account.id, enrollmentId: enrollment.id, code, operationId: `${marker}-code` });
  const tokenFor = async (suffix: string) => {
    const touch = await service.recordPromoterTouch({ code, programVersionId: version.id, destinationType: "CUSTOMER_REGISTRATION", operationId: `${marker}-${suffix}` });
    return service.createSignedReferralToken({ touchReference: touch.publicReference, programVersionReference: version.publicReference, enrollmentReference: enrollment.publicReference, destinationType: "CUSTOMER_REGISTRATION" });
  };
  const token = await tokenFor("touch");
  const customer = await phase25User(db, `${marker}-customer`, "CUSTOMER");
  const subject = { type: "CUSTOMER" as const, id: customer.id, userId: customer.id, createdAt: customer.createdAt };
  const attribution = await bindPromoterReferralAtSignup(db, token, subject);
  expect((await db.promoterAttribution.findUniqueOrThrow({ where: { id: attribution.id } })).customerUserId).toBe(customer.id);
  expect(await db.promoterEventIntent.count({ where: { aggregateReference: attribution.publicReference, eventType: "PROMOTER_ATTRIBUTION_CREATED" } })).toBe(1);
  await expect(bindPromoterReferralAtSignup(db, token, subject)).rejects.toMatchObject({ code: "PROMOTER_NOT_ELIGIBLE" });
  const selfToken = await tokenFor("self-touch");
  await expect(bindPromoterReferralAtSignup(db, selfToken, { type: "CUSTOMER", id: user.id, userId: user.id, createdAt: new Date() })).rejects.toMatchObject({ code: "PROMOTER_NOT_ELIGIBLE" });
  expect(await db.promoterAttribution.count({ where: { promoterAccountId: account.id } })).toBe(1);
}));
