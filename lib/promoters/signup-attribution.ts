import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { verifyPromoterReferralToken } from "./code-security";
import { PromoterError } from "./errors";
import { assertPromotersGovernedReady } from "./production-readiness";

export type SignupPromoterSubject = Readonly<{ type: "CUSTOMER" | "BUSINESS_CUSTOMER" | "STORE" | "DRIVER"; id: string; userId: string; createdAt: Date }>;
export const promoterSignupDestinations = {
  CUSTOMER: "CUSTOMER_REGISTRATION",
  BUSINESS_CUSTOMER: "BUSINESS_REGISTRATION",
  STORE: "STORE_APPLICATION",
  DRIVER: "DRIVER_APPLICATION",
} as const;

/** Called only inside the transaction which creates the actual new account.
 * Neither subject IDs, qualification flags, expiry nor timestamps come from HTTP input. */
export async function bindPromoterReferralAtSignup(tx: Prisma.TransactionClient, token: string, subject: SignupPromoterSubject) {
  await assertPromotersGovernedReady({ db: tx });
  const signed = verifyPromoterReferralToken(token);
  const reject = () => new PromoterError("PROMOTER_NOT_ELIGIBLE", "The promoter referral is no longer available for this account.");
  if (signed.destinationType !== promoterSignupDestinations[subject.type]) throw reject();
  const initial = await tx.promoterTouch.findUnique({ where: { publicReference: signed.touchReference }, select: { id: true, referralCodeId: true } });
  if (!initial?.referralCodeId) throw reject();
  // Serialize redemptions of the same code, including one-time touch and any
  // configured attribution cap. The row lock also prevents concurrent archival.
  await tx.$queryRaw(Prisma.sql`SELECT id FROM "PromoterReferralCode" WHERE id = ${initial.referralCodeId} FOR UPDATE`);
  const touch = await tx.promoterTouch.findUnique({ where: { id: initial.id }, include: {
    promoterAccount: true, enrollment: true, referralCode: true, programVersion: { include: { program: true } },
  } });
  const now = new Date();
  const version = touch?.programVersion;
  const code = touch?.referralCode;
  if (!touch || !version || !code || touch.validityStatus !== "VALID" || touch.destinationType !== signed.destinationType ||
      touch.occurredAt > subject.createdAt || version.publicReference !== signed.programVersionReference ||
      touch.enrollment.publicReference !== signed.enrollmentReference || touch.enrollment.programVersionId !== version.id ||
      touch.enrollment.promoterAccountId !== touch.promoterAccountId || code.enrollmentId !== touch.enrollmentId ||
      code.promoterAccountId !== touch.promoterAccountId || touch.promoterAccount.userId === subject.userId ||
      touch.promoterAccount.status !== "ACTIVE" || touch.enrollment.status !== "ACTIVE" ||
      version.status !== "ACTIVE" || version.program.status !== "ACTIVE" || version.program.targetType !== subject.type ||
      version.startsAt > now || (version.endsAt && version.endsAt <= now) ||
      code.status !== "ACTIVE" || (code.startsAt && code.startsAt > now) || (code.expiresAt && code.expiresAt <= now) ||
      !Number.isSafeInteger(version.attributionWindowDays) || version.attributionWindowDays <= 0) throw reject();
  const expiresAt = new Date(touch.occurredAt.getTime() + version.attributionWindowDays * 86_400_000);
  if (!Number.isFinite(expiresAt.getTime()) || expiresAt <= now) throw reject();
  if (await tx.promoterAttribution.findFirst({ where: { touchId: touch.id }, select: { id: true } })) throw reject();
  if (code.maximumAttributions != null && await tx.promoterAttribution.count({ where: { touch: { referralCodeId: code.id } } }) >= code.maximumAttributions) throw reject();

  const subjectKey = `${subject.type}:${subject.id}`;
  const hash = createHash("sha256").update(`${touch.id}:${subjectKey}`).digest("hex");
  const attribution = await tx.promoterAttribution.create({ data: {
    publicReference: `PAT-${randomUUID().replaceAll("-", "").toUpperCase()}`,
    promoterAccountId: touch.promoterAccountId, enrollmentId: touch.enrollmentId,
    programVersionId: version.id, touchId: touch.id, subjectType: subject.type, subjectKey,
    businessAccountId: subject.type === "BUSINESS_CUSTOMER" ? subject.id : null,
    customerUserId: subject.type === "CUSTOMER" ? subject.id : null,
    storeId: subject.type === "STORE" ? subject.id : null,
    driverProfileId: subject.type === "DRIVER" ? subject.id : null,
    attributedAt: subject.createdAt, expiresAt, operationId: `signup-promoter:${hash}`, requestHash: hash,
  } });
  await tx.promoterEventIntent.create({ data: {
    eventType: "PROMOTER_ATTRIBUTION_CREATED", aggregateReference: attribution.publicReference,
    operationId: `event:signup-promoter:${hash}`, safePayload: { source: "ACCOUNT_SIGNUP" },
  } });
  return attribution;
}
