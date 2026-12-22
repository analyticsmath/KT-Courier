import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { executeRetentionTarget, resolveRetentionPolicy, RetentionError } from "./privacy-retention.service";
import { evaluateRetentionHolds } from "./hold-evaluator";

type Candidate = { id: string; publicReference: string; createdAt: Date; ownerId: string; ownerType: "USER" };

async function selectUnattachedAccountMedia(cutoff: Date, now: Date, limit: number, skipKnownHolds: boolean) {
  // Select only unattached account media rather than letting active avatars,
  // compliance documents or a permanently held first page starve the sweep.
  return prisma.$queryRaw<Candidate[]>(Prisma.sql`
    SELECT m."id", m."publicReference", m."createdAt", m."ownerId", m."ownerType"
    FROM "PrivateMediaObject" m
    JOIN "User" u ON u."id" = m."ownerId"
    WHERE m."ownerType" = 'USER' AND m."purpose" = 'OTHER'
      AND m."deletedAt" IS NULL
      AND m."status" IN ('READY', 'RETAINED', 'DELETE_REQUESTED')
      AND m."createdAt" <= ${cutoff}
      AND (m."retentionUntil" IS NULL OR m."retentionUntil" <= ${now})
      AND u."avatarMediaReference" IS DISTINCT FROM m."publicReference"
      ${skipKnownHolds ? Prisma.sql`AND NOT EXISTS (
        SELECT 1 FROM "RetentionHold" h
        WHERE h."releasedAt" IS NULL AND (h."expiresAt" IS NULL OR h."expiresAt" > ${now})
          AND ((h."subjectType" IN ('User','USER') AND h."subjectReference" = m."ownerId")
             OR (h."subjectType" IN ('PrivateMediaObject','PRIVATEMEDIAOBJECT','PRIVATE_MEDIA_OBJECT') AND h."subjectReference" = m."publicReference"))
      )` : Prisma.empty}
    ORDER BY m."createdAt", m."id" LIMIT ${limit}
  `);
}

async function currentPrivateMediaPolicy() {
  try { return await resolveRetentionPolicy("PRIVATE_MEDIA"); }
  catch (error) { if (error instanceof RetentionError && error.code === "RETENTION_POLICY_NOT_FOUND") return null; throw error; }
}
const boundedLimit = (batchSize?: number) => Math.max(1, Math.min(Math.trunc(batchSize ?? 50) || 50, 200));

/** Scheduler/outbox entry point. RetentionExecution.executionKey makes each decision replayable. */
export async function runPrivacyRetentionWorker(input: { operationId: string; actorReference?: string; batchSize?: number }) {
  const activePolicy = await currentPrivateMediaPolicy();
  if (!activePolicy) return { examined: 0, outcomes: [] };
  const now = new Date();
  const media = await selectUnattachedAccountMedia(new Date(now.getTime() - Number(activePolicy.retentionDays) * 86400000), now, boundedLimit(input.batchSize), true);
  const outcomes = [];
  for (const object of media) outcomes.push(await executeRetentionTarget({ dataClass: "PRIVATE_MEDIA", resourceType: "PrivateMediaObject", resourceReference: object.publicReference, resourceCreatedAt: object.createdAt, subjectType: object.ownerType, subjectReference: object.ownerId, operationId: `${input.operationId}:${object.id}`, actorReference: input.actorReference ?? "RETENTION_WORKER" }));
  return { examined: media.length, outcomes };
}

/** Bounded read-only preview; it creates no execution claims and never accesses storage bytes. */
export async function previewPrivateMediaRetention(batchSize = 50) {
  const activePolicy = await currentPrivateMediaPolicy();
  if (!activePolicy) return { status: "NO_EFFECTIVE_POLICY", examined: 0, eligible: 0, held: 0, unknown: 0, policyReference: null, limit: boundedLimit(batchSize) };
  const now = new Date();
  const limit = boundedLimit(batchSize);
  const media = await selectUnattachedAccountMedia(new Date(now.getTime() - Number(activePolicy.retentionDays) * 86400000), now, limit, false);
  let eligible = 0, held = 0, unknown = 0;
  for (const object of media) {
    const checks = await Promise.all([
      evaluateRetentionHolds({ subjectType: "User", subjectReference: object.ownerId }),
      evaluateRetentionHolds({ subjectType: "PrivateMediaObject", subjectReference: object.publicReference }),
    ]);
    if (checks.some(check => check.activeHoldReason === "RETENTION_HOLD_LOOKUP_UNAVAILABLE")) unknown++;
    else if (checks.some(check => check.hasHold)) held++;
    else eligible++;
  }
  return { status: unknown ? "HOLD_LOOKUP_INCOMPLETE" : "PREVIEW_COMPLETE", examined: media.length, eligible, held, unknown, policyReference: String(activePolicy.publicReference), limit };
}
