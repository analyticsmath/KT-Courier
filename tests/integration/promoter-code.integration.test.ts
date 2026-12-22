import { expect, it } from "vitest";
import { phase25Enrolment, withDisposablePhase25Scenario } from "./phase25-scenario-support";
import { PromoterLifecycleService } from "@/lib/promoters/lifecycle.service";
import { generatePromoterCode, hmacPromoterCode, maskPromoterCode } from "@/lib/promoters/code-security";

it("stores only hashed code lookup values, resolves masked projection and refuses archived codes", () => withDisposablePhase25Scenario(async (db, marker) => {
  const { account, enrollment } = await phase25Enrolment(db, marker);
  const service = new PromoterLifecycleService(db);
  const code = generatePromoterCode();
  const input = { promoterAccountId: account.id, enrollmentId: enrollment.id, code, operationId: `${marker}-code` };
  const created = await service.createPromoterReferralCode(input);
  const replay = await service.createPromoterReferralCode(input);
  expect(replay.id).toBe(created.id);
  const stored = await db.promoterReferralCode.findUniqueOrThrow({ where: { id: created.id } });
  expect(stored.codeHmac).toBe(hmacPromoterCode(code));
  expect(stored.maskedDisplay).toBe(maskPromoterCode(code));
  expect(JSON.stringify(stored)).not.toContain(code);
  const resolved = await service.resolvePromoterReferralCode({ code: code.toLowerCase() });
  expect(resolved.referralCodeId).toBe(stored.id);
  expect(JSON.stringify(resolved)).not.toContain(stored.codeHmac);
  await service.archivePromoterReferralCode({ promoterAccountId: account.id, referralCodeId: stored.id, operationId: `${marker}-archive` });
  expect((await db.promoterReferralCode.findUniqueOrThrow({ where: { id: stored.id } })).status).toBe("ARCHIVED");
  await expect(service.resolvePromoterReferralCode({ code })).rejects.toMatchObject({ code: "PROMOTER_NOT_ELIGIBLE" });
}));
