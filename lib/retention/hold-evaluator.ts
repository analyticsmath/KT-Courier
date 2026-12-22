import { phase5Repository } from "@/lib/operations/phase5-repository";

export interface HoldEvaluationRequest {
  subjectType: string;
  subjectReference: string;
}

export interface HoldEvaluationResult {
  hasHold: boolean;
  activeHoldReason?: string;
  holdCount: number;
}

export async function evaluateRetentionHolds(request: HoldEvaluationRequest): Promise<HoldEvaluationResult> {
  // Existing holds use both enum-style (DRIVER, USER) and model-style
  // (Driver, User) subjects. A lookup outage is never permission to destroy data.
  const separated = request.subjectType.replace(/([a-z])([A-Z])/g, "$1_$2");
  const subjectTypes = [...new Set([
    request.subjectType, request.subjectType.toUpperCase(), separated.toUpperCase(),
    separated.toLowerCase().split("_").map(part => part.charAt(0).toUpperCase() + part.slice(1)).join(""),
  ])];
  const references = [request.subjectReference];
  if (request.subjectReference.includes(":")) references.push(request.subjectReference.split(":")[0]);
  try {
    const holds = await phase5Repository.retentionHold.findMany({
      where: {
        subjectType: { in: subjectTypes },
        subjectReference: { in: references },
        releasedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
      take: 5,
    });
    return holds.length > 0
      ? { hasHold: true, activeHoldReason: String(holds[0].reasonCode), holdCount: holds.length }
      : { hasHold: false, holdCount: 0 };
  } catch {
    return { hasHold: true, activeHoldReason: "RETENTION_HOLD_LOOKUP_UNAVAILABLE", holdCount: 0 };
  }
}

export async function createRetentionHold(input: {
  subjectType: string;
  subjectReference: string;
  reasonCode: string;
  actorUserId?: string;
  expiresAt?: Date;
}) {
  return phase5Repository.retentionHold.upsert({
    where: {
      subjectType_subjectReference: {
        subjectType: input.subjectType,
        subjectReference: input.subjectReference,
      },
    },
    update: {
      reasonCode: input.reasonCode,
      releasedAt: null,
      releasedByUserId: null,
      expiresAt: input.expiresAt ?? null,
    },
    create: {
      subjectType: input.subjectType,
      subjectReference: input.subjectReference,
      reasonCode: input.reasonCode,
      createdByUserId: input.actorUserId ?? null,
      expiresAt: input.expiresAt ?? null,
    },
  });
}

export async function releaseRetentionHold(input: {
  subjectType: string;
  subjectReference: string;
  actorUserId: string;
}) {
  const hold = await phase5Repository.retentionHold.findFirst({
    where: {
      subjectType: input.subjectType,
      subjectReference: input.subjectReference,
      releasedAt: null,
    },
  });
  if (!hold) return null;

  return phase5Repository.retentionHold.update({
    where: { id: String(hold.id) },
    data: {
      releasedAt: new Date(),
      releasedByUserId: input.actorUserId,
    },
  });
}
