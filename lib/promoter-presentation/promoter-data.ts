/* eslint-disable @typescript-eslint/no-explicit-any -- the generated promoter delegates are intentionally deferred in this repository. */
import { prisma } from "@/lib/db/prisma";
import { getPublishedPromoterRewardTerms, type PublishedPromoterRewardTerms } from "@/lib/promoters/published-programme-terms";
import { getPromoterProgrammeProgress } from "@/lib/promoters/team-qualification.service";
import { hasPermission } from "@/lib/auth/permissions";
import type { UserRole } from "@/types/db";

type DbRow = Record<string, any>;

export type PromoterAccountProjection = {
  id: string;
  publicReference: string;
  displayName: string | null;
  status: string;
  identityStatus: string;
  taxProfileStatus: string;
  payoutReadinessStatus: string;
  agreementStatus: string;
  approvedAt: Date | null;
  activatedAt: Date | null;
  suspendedAt: Date | null;
  createdAt: Date;
};

export type PromoterReferralRecord = {
  id: string;
  publicReference: string;
  status: string;
  attributedAt: Date;
  createdAt: Date;
  expiresAt: Date;
  qualification: null | { publicReference: string; status: string; holdUntil: Date | null; qualifiedAt: Date | null; releasedAt: Date | null; createdAt: Date };
  touch: null | { publicReference: string; occurredAt: Date; destinationType: string };
};

export type PromoterEarningRecord = {
  id: string;
  publicReference: string;
  status: string;
  currency: string;
  grossAmount: unknown;
  payableAmount: unknown;
  reversedAmount: unknown;
  withdrawnAmount: unknown;
  holdUntil: Date;
  accruedAt: Date | null;
  releasedAt: Date | null;
  reversedAt: Date | null;
  createdAt: Date;
  qualificationReference: string | null;
  rewardKind?: string;
};

export type PromoterWithdrawalRecord = {
  id: string;
  publicReference: string;
  status: string;
  currency: string;
  amount: unknown;
  createdAt: Date;
  completedAt: Date | null;
  destination: string | null;
};

function asAccount(row: DbRow | null): PromoterAccountProjection | null {
  if (!row) return null;
  return {
    id: row.id,
    publicReference: row.publicReference,
    displayName: row.displayName ?? null,
    status: row.status,
    identityStatus: row.identityStatus,
    taxProfileStatus: row.taxProfileStatus,
    payoutReadinessStatus: row.payoutReadinessStatus,
    agreementStatus: row.agreementStatus,
    approvedAt: row.approvedAt ?? null,
    activatedAt: row.activatedAt ?? null,
    suspendedAt: row.suspendedAt ?? null,
    createdAt: row.createdAt,
  };
}

export async function getPromoterAccountProjection(userId: string): Promise<PromoterAccountProjection | null> {
  const row = await (prisma as any).promoterAccount.findFirst({
    where: { userId },
    select: {
      id: true, publicReference: true, displayName: true, status: true,
      identityStatus: true, taxProfileStatus: true, payoutReadinessStatus: true, agreementStatus: true,
      approvedAt: true, activatedAt: true, suspendedAt: true, createdAt: true,
    },
  });
  return asAccount(row);
}

/** Mirrors the existing promoter read-policy boundary before selecting route data. */
export async function getPromoterPresentationContext(args: { userId: string; role: UserRole; permission: string }): Promise<{ account: PromoterAccountProjection | null; canReadRecords: boolean }> {
  const account = await getPromoterAccountProjection(args.userId);
  if (!account || args.role !== "PROMOTER") return { account, canReadRecords: false };
  const permitted = await hasPermission({ userId: args.userId, role: args.role, permissionKey: args.permission });
  return { account, canReadRecords: permitted && !["SUSPENDED", "TERMINATED"].includes(account.status) };
}

export async function getPromoterReferralRecords(accountId: string, take?: number): Promise<PromoterReferralRecord[]> {
  const rows = await (prisma as any).promoterAttribution.findMany({
    where: { promoterAccountId: accountId },
    select: {
      publicReference: true, status: true, attributedAt: true, createdAt: true, expiresAt: true,
      qualifications: { select: { publicReference: true, status: true, holdUntil: true, qualifiedAt: true, releasedAt: true, createdAt: true }, orderBy: { createdAt: "desc" }, take: 1 },
      touch: { select: { publicReference: true, occurredAt: true, destinationType: true } },
    },
    orderBy: [{ attributedAt: "desc" }, { id: "asc" }],
    ...(take ? { take } : {}),
  });
  return rows.map((row: DbRow) => ({
    id: row.publicReference,
    publicReference: row.publicReference,
    status: row.status,
    attributedAt: row.attributedAt,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    qualification: row.qualifications[0] ?? null,
    touch: row.touch ?? null,
  }));
}

export async function getPromoterReferralRecord(accountId: string, reference: string): Promise<PromoterReferralRecord | null> {
  const row = await (prisma as any).promoterAttribution.findFirst({
    where: { promoterAccountId: accountId, publicReference: reference },
    select: {
      publicReference: true, status: true, attributedAt: true, createdAt: true, expiresAt: true,
      qualifications: { select: { publicReference: true, status: true, holdUntil: true, qualifiedAt: true, releasedAt: true, createdAt: true }, orderBy: { createdAt: "desc" }, take: 1 },
      touch: { select: { publicReference: true, occurredAt: true, destinationType: true } },
    },
  });
  if (!row) return null;
  return {
    id: row.publicReference, publicReference: row.publicReference, status: row.status,
    attributedAt: row.attributedAt, createdAt: row.createdAt, expiresAt: row.expiresAt,
    qualification: row.qualifications[0] ?? null, touch: row.touch ?? null,
  };
}

export async function getPromoterEarningRecords(accountId: string, take?: number): Promise<PromoterEarningRecord[]> {
  const rows = await (prisma as any).promoterEarning.findMany({
    where: { promoterAccountId: accountId },
    select: {
      publicReference: true, status: true, currency: true, grossAmount: true, payableAmount: true,
      reversedAmount: true, withdrawnAmount: true, holdUntil: true, accruedAt: true, releasedAt: true,
      reversedAt: true, createdAt: true, rewardKind: true, qualification: { select: { publicReference: true } },
    },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    ...(take ? { take } : {}),
  });
  return rows.map((row: DbRow) => ({
    id: row.publicReference, publicReference: row.publicReference, status: row.status, currency: row.currency,
    grossAmount: row.grossAmount, payableAmount: row.payableAmount, reversedAmount: row.reversedAmount,
    withdrawnAmount: row.withdrawnAmount, holdUntil: row.holdUntil, accruedAt: row.accruedAt ?? null,
    releasedAt: row.releasedAt ?? null, reversedAt: row.reversedAt ?? null, createdAt: row.createdAt,
    qualificationReference: row.qualification?.publicReference ?? null, rewardKind: row.rewardKind ?? "DIRECT",
  }));
}

export async function getPromoterEarningRecord(accountId: string, reference: string): Promise<PromoterEarningRecord | null> {
  const row = await (prisma as any).promoterEarning.findFirst({
    where: { promoterAccountId: accountId, publicReference: reference },
    select: {
      publicReference: true, status: true, currency: true, grossAmount: true, payableAmount: true,
      reversedAmount: true, withdrawnAmount: true, holdUntil: true, accruedAt: true, releasedAt: true,
      reversedAt: true, createdAt: true, rewardKind: true, qualification: { select: { publicReference: true } },
    },
  });
  if (!row) return null;
  return {
    id: row.publicReference, publicReference: row.publicReference, status: row.status, currency: row.currency,
    grossAmount: row.grossAmount, payableAmount: row.payableAmount, reversedAmount: row.reversedAmount,
    withdrawnAmount: row.withdrawnAmount, holdUntil: row.holdUntil, accruedAt: row.accruedAt ?? null,
    releasedAt: row.releasedAt ?? null, reversedAt: row.reversedAt ?? null, createdAt: row.createdAt,
    qualificationReference: row.qualification?.publicReference ?? null, rewardKind: row.rewardKind ?? "DIRECT",
  };
}

export async function getPromoterWithdrawalRecords(accountId: string): Promise<PromoterWithdrawalRecord[]> {
  const rows = await (prisma as any).withdrawalRequest.findMany({
    where: { ownerType: "PROMOTER", ownerId: accountId },
    select: {
      publicReference: true, status: true, currency: true, amount: true, createdAt: true, completedAt: true,
      payoutDestination: { select: { maskedLabel: true } },
    },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
  });
  return rows.map((row: DbRow) => ({
    id: row.publicReference, publicReference: row.publicReference, status: row.status, currency: row.currency,
    amount: row.amount, createdAt: row.createdAt, completedAt: row.completedAt ?? null,
    destination: row.payoutDestination?.maskedLabel ?? null,
  }));
}

export async function getPromoterWalletProjection(accountId: string): Promise<null | { availableBalance: unknown; pendingBalance: unknown; lockedBalance: unknown; currency: string; status: string }> {
  const wallet = await prisma.wallet.findUnique({
    where: { ownerType_ownerId_currency: { ownerType: "PROMOTER", ownerId: accountId, currency: "ZAR" } },
    select: { currency: true, status: true, isQaIsolated: true, accounts: { where: { status: "ACTIVE", purpose: { in: ["OWNER_WITHDRAWABLE", "COMMISSION_PAYABLE", "WITHDRAWAL_HELD"] } }, select: { purpose: true, currentBalance: true } } },
  });
  if (!wallet || wallet.isQaIsolated) return null;
  const balance = (purpose: string) => wallet.accounts.find(row => row.purpose === purpose)?.currentBalance.toFixed(2) ?? "0.00";
  return { currency: wallet.currency, status: wallet.status, availableBalance: balance("OWNER_WITHDRAWABLE"), pendingBalance: balance("COMMISSION_PAYABLE"), lockedBalance: balance("WITHDRAWAL_HELD") };
}

export async function getPromoterOverviewSummary(accountId: string): Promise<{ pendingQualificationCount: number; activeCodeCount: number; heldEarnings: unknown; pendingWithdrawalCount: number }> {
  const [pendingQualificationCount, activeCodeCount, heldEarnings, pendingWithdrawalCount] = await Promise.all([
    (prisma as any).promoterQualification.count({ where: { attribution: { promoterAccountId: accountId }, status: { in: ["PENDING", "EVIDENCE_OBSERVED", "QUALIFIED_HELD", "RELEASABLE"] } } }),
    (prisma as any).promoterReferralCode.count({ where: { promoterAccountId: accountId, status: "ACTIVE" } }),
    (prisma as any).promoterEarning.aggregate({ where: { promoterAccountId: accountId, status: "ACCRUED_HELD" }, _sum: { grossAmount: true } }),
    (prisma as any).withdrawalRequest.count({ where: { ownerType: "PROMOTER", ownerId: accountId, status: { in: ["REQUESTED", "UNDER_REVIEW", "APPROVED", "PROCESSING"] } } }),
  ]);
  return { pendingQualificationCount, activeCodeCount, heldEarnings: heldEarnings._sum.grossAmount ?? "0", pendingWithdrawalCount };
}

export async function getPromoterReferralCodes(accountId: string): Promise<Array<{ id: string; publicReference: string; maskedDisplay: string; status: string; startsAt: Date | null; expiresAt: Date | null; createdAt: Date; channelName: string | null }>> {
  const rows = await (prisma as any).promoterReferralCode.findMany({
    where: { promoterAccountId: accountId },
    select: { publicReference: true, maskedDisplay: true, status: true, startsAt: true, expiresAt: true, createdAt: true, channel: { select: { name: true } } },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
  });
  return rows.map((row: DbRow) => ({ id: row.publicReference, publicReference: row.publicReference, maskedDisplay: row.maskedDisplay, status: row.status, startsAt: row.startsAt ?? null, expiresAt: row.expiresAt ?? null, createdAt: row.createdAt, channelName: row.channel?.name ?? null }));
}

export type PromoterProgramRecord = {
  id: string; publicReference: string; name: string; targetType: string; status: string;
  enrollmentStatus: string | null; startsAt: Date; endsAt: Date | null;
  rewardTerms?: PublishedPromoterRewardTerms;
};

export async function getPromoterProgramRecords(accountId: string): Promise<PromoterProgramRecord[]> {
  const rows = await prisma.promoterProgramVersion.findMany({
    where: { status: "ACTIVE", program: { status: "ACTIVE" }, startsAt: { lte: new Date() }, OR: [{ endsAt: null }, { endsAt: { gt: new Date() } }] },
    select: { publicReference: true, status: true, startsAt: true, endsAt: true, program: { select: { name: true, targetType: true } }, enrollments: { where: { promoterAccountId: accountId }, select: { status: true }, take: 1 } },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
  });
  const terms = await getPublishedPromoterRewardTerms(rows.map(row => row.publicReference));
  return rows.map(row => ({ id: row.publicReference, publicReference: row.publicReference, name: row.program.name, targetType: row.program.targetType, status: row.status, enrollmentStatus: row.enrollments[0]?.status ?? null, startsAt: row.startsAt, endsAt: row.endsAt ?? null, rewardTerms: terms.get(row.publicReference) }));
}

export async function getPromoterProgramRecord(accountId: string, reference: string) {
  return (await getPromoterProgramRecords(accountId)).find((program) => program.publicReference === reference) ?? null;
}

export async function getPromoterAssets(accountId: string, now = new Date()): Promise<Array<{ id: string; publicReference: string; title: string; description: string | null; status: string; requiredDisclosure: string; approvedAt: Date | null }>> {
  const rows = await prisma.promoterMarketingAsset.findMany({
    where: {
      status: "APPROVED",
      approvedAt: { not: null, lte: now },
      OR: [
        { programVersionId: null },
        { programVersion: {
          status: "ACTIVE", startsAt: { lte: now },
          OR: [{ endsAt: null }, { endsAt: { gt: now } }],
          enrollments: { some: { promoterAccountId: accountId, status: "ACTIVE" } },
        } },
      ],
    },
    select: { publicReference: true, title: true, description: true, status: true, requiredDisclosure: true, approvedAt: true },
    orderBy: [{ approvedAt: "desc" }, { id: "asc" }],
  });
  return rows.map((row) => ({ id: row.publicReference, publicReference: row.publicReference, title: row.title, description: row.description ?? null, status: row.status, requiredDisclosure: row.requiredDisclosure, approvedAt: row.approvedAt ?? null }));
}

export async function getPromoterDisputes(accountId: string): Promise<Array<{ id: string; publicReference: string; category: string; status: string; safeResolution: string | null; createdAt: Date; updatedAt: Date }>> {
  const rows = await (prisma as any).promoterDispute.findMany({
    where: { promoterAccountId: accountId },
    select: { publicReference: true, category: true, status: true, safeResolution: true, createdAt: true, updatedAt: true },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
  });
  return rows.map((row: DbRow) => ({ id: row.publicReference, publicReference: row.publicReference, category: row.category, status: row.status, safeResolution: row.safeResolution ?? null, createdAt: row.createdAt, updatedAt: row.updatedAt }));
}

export async function getPromoterDispute(accountId: string, reference: string) {
  return (await getPromoterDisputes(accountId)).find((dispute) => dispute.publicReference === reference) ?? null;
}

export async function getPromoterNotifications(userId: string): Promise<Array<{ id: string; title: string; body: string; state: string; createdAt: Date; actionRoute: string | null }>> {
  const rows = await (prisma as any).notificationInboxItem.findMany({
    where: { ownerUserId: userId, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
    select: { publicReference: true, title: true, body: true, state: true, createdAt: true, actionRoute: true },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    take: 50,
  });
  return rows.map((row: DbRow) => ({ id: row.publicReference, title: row.title, body: row.body, state: row.state, createdAt: row.createdAt, actionRoute: row.actionRoute ?? null }));
}

export async function canMutatePromoter(user: { id: string; role: UserRole }, permission: string) {
  const { resolvePromotersGovernedReady } = await import("@/lib/promoters/production-readiness");
  return await hasPermission({ userId: user.id, role: user.role, permissionKey: permission }) && await resolvePromotersGovernedReady();
}

export async function getPromoterActiveEnrollments(accountId: string) {
  const rows = await prisma.promoterEnrollment.findMany({ where: { promoterAccountId: accountId, status: "ACTIVE", programVersion: { status: "ACTIVE", program: { status: "ACTIVE" }, startsAt: { lte: new Date() }, OR: [{ endsAt: null }, { endsAt: { gt: new Date() } }] } }, select: { publicReference: true, programVersion: { select: { program: { select: { name: true } } } } } });
  return rows.map(row => ({ publicReference: row.publicReference, name: row.programVersion.program.name }));
}

export async function getCurrentPromoterAgreement(accountId: string) {
  const row = await prisma.promoterAgreementVersion.findFirst({ where: { status: "ACTIVE", effectiveFrom: { lte: new Date() }, OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: new Date() } }] }, orderBy: { versionNumber: "desc" }, select: { publicReference: true, title: true, versionNumber: true, termsContent: true, disclosureRequirements: true, prohibitedConduct: true, privacyTerms: true, taxNotice: true, terminationPolicy: true, acceptances: { where: { promoterAccountId: accountId }, select: { acceptedAt: true } } } });
  return row ? { ...row, accepted: row.acceptances.length > 0 } : null;
}

export async function getPromoterPerformance(accountId: string) {
  const [visits, validTouches, attributed, qualified, pending, programmes] = await Promise.all([
    prisma.promoterTouch.count({ where: { promoterAccountId: accountId } }),
    prisma.promoterTouch.count({ where: { promoterAccountId: accountId, validityStatus: "VALID" } }),
    prisma.promoterAttribution.count({ where: { promoterAccountId: accountId, status: { in: ["ATTRIBUTED", "PENDING_QUALIFICATION", "QUALIFIED"] } } }),
    prisma.promoterQualification.count({ where: { attribution: { promoterAccountId: accountId }, status: { in: ["QUALIFIED_HELD", "RELEASABLE", "RELEASED"] } } }),
    prisma.promoterQualification.count({ where: { attribution: { promoterAccountId: accountId }, status: { in: ["PENDING", "EVIDENCE_OBSERVED"] } } }),
    getPromoterProgrammeProgress(prisma, accountId),
  ]);
  return { visits, validTouches, attributed, qualified, pending, programmes };
}
