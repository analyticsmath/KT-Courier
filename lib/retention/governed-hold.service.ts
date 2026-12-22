import type { Prisma } from "@prisma/client";
import { runSerializableTransaction } from "@/lib/db";
import { prisma } from "@/lib/db/prisma";
import { evaluateRetentionHolds } from "@/lib/retention/hold-evaluator";

import type { HoldSubjectType } from "./hold-subjects";
export { HOLD_SUBJECT_TYPES } from "./hold-subjects";
export class GovernedHoldError extends Error { constructor(readonly code: string) { super(code); } }
type HoldClient = Pick<Prisma.TransactionClient, "user" | "order" | "driverProfile" | "store" | "vehicle" | "claim" | "contactMessage" | "privateMediaObject" | "driverLocationEvidence" | "operationalIncident">;

async function canonicalReference(tx: HoldClient, type: HoldSubjectType, reference: string): Promise<string> {
  // Never identify a person by their name, email or phone. The canonical
  // resource id is used by the retention executors, even when entered by a
  // support-facing order number or document reference.
  let result: { id: string } | null;
  switch (type) {
    case "User":
      result = await tx.user.findUnique({ where: { id: reference }, select: { id: true } }); break;
    case "Order":
      result = await tx.order.findUnique({ where: { orderNumber: reference }, select: { id: true } }) ?? await tx.order.findUnique({ where: { id: reference }, select: { id: true } }); break;
    case "Driver":
      result = await tx.driverProfile.findUnique({ where: { driverCode: reference }, select: { id: true } }) ?? await tx.driverProfile.findUnique({ where: { id: reference }, select: { id: true } }); break;
    case "Store":
      result = await tx.store.findUnique({ where: { id: reference }, select: { id: true } }) ?? await tx.store.findUnique({ where: { slug: reference }, select: { id: true } }); break;
    case "Vehicle":
      result = await tx.vehicle.findUnique({ where: { publicReference: reference }, select: { id: true } }) ?? await tx.vehicle.findUnique({ where: { id: reference }, select: { id: true } }); break;
    case "Claim":
      result = await tx.claim.findUnique({ where: { publicReference: reference }, select: { id: true } }) ?? await tx.claim.findUnique({ where: { id: reference }, select: { id: true } }); break;
    case "ContactMessage":
      result = await tx.contactMessage.findUnique({ where: { id: reference }, select: { id: true } }); break;
    case "PrivateMediaObject": {
      const media = await tx.privateMediaObject.findUnique({ where: { publicReference: reference }, select: { publicReference: true, deletedAt: true } });
      if (!media || media.deletedAt) throw new GovernedHoldError("HOLD_RESOURCE_UNAVAILABLE");
      return media.publicReference;
    }
    case "DriverLocationEvidence": {
      const location = await tx.driverLocationEvidence.findUnique({ where: { publicReference: reference }, select: { publicReference: true } });
      if (!location) throw new GovernedHoldError("HOLD_RESOURCE_UNAVAILABLE");
      return location.publicReference;
    }
    case "Incident":
      result = await tx.operationalIncident.findUnique({ where: { publicReference: reference }, select: { id: true } }) ?? await tx.operationalIncident.findUnique({ where: { id: reference }, select: { id: true } }); break;
  }
  if (!result) throw new GovernedHoldError("HOLD_RESOURCE_UNAVAILABLE");
  return result.id;
}
const safeReference = /^[A-Za-z0-9][A-Za-z0-9._:/#-]{2,159}$/;
const safeReason = /^[A-Z][A-Z0-9_]{1,79}$/;
export function listGovernedRetentionHolds() {
  return prisma.retentionHold.findMany({ orderBy: [{ releasedAt: { sort: "asc", nulls: "first" } }, { updatedAt: "desc" }], take: 200 });
}
export async function createGovernedRetentionHold(input: { actorUserId: string; subjectType: HoldSubjectType; subjectReference: string; reasonCode: string }) {
  if (!safeReference.test(input.subjectReference) || !safeReason.test(input.reasonCode)) throw new GovernedHoldError("HOLD_VALIDATION_FAILED");
  const reference = await canonicalReference(prisma, input.subjectType, input.subjectReference);
  const existing = await evaluateRetentionHolds({ subjectType: input.subjectType, subjectReference: reference });
  if (existing.hasHold) throw new GovernedHoldError(existing.activeHoldReason === "RETENTION_HOLD_LOOKUP_UNAVAILABLE" ? "HOLD_LOOKUP_UNAVAILABLE" : "HOLD_ALREADY_ACTIVE");
  return runSerializableTransaction(async tx => {
    if (await canonicalReference(tx, input.subjectType, input.subjectReference) !== reference) throw new GovernedHoldError("HOLD_RESOURCE_CHANGED");
    const previous = await tx.retentionHold.findUnique({ where: { subjectType_subjectReference: { subjectType: input.subjectType, subjectReference: reference } } });
    if (previous && !previous.releasedAt && (!previous.expiresAt || previous.expiresAt > new Date())) throw new GovernedHoldError("HOLD_ALREADY_ACTIVE");
    const hold = await tx.retentionHold.upsert({
      where: { subjectType_subjectReference: { subjectType: input.subjectType, subjectReference: reference } },
      create: { subjectType: input.subjectType, subjectReference: reference, reasonCode: input.reasonCode, createdByUserId: input.actorUserId },
      update: { reasonCode: input.reasonCode, createdByUserId: input.actorUserId, releasedAt: null, expiresAt: null, releasedByUserId: null },
    });
    await tx.adminActivityLog.create({ data: { actorUserId: input.actorUserId, action: "CREATE", entityType: "RetentionHold", entityId: hold.id, message: "Created a preservation hold for a verified resource.", metadata: { subjectType: hold.subjectType, subjectReference: hold.subjectReference, reasonCode: hold.reasonCode } } });
    return hold;
  }, { operationName: "create_governed_retention_hold" });
}
export async function releaseGovernedRetentionHold(input: { actorUserId: string; subjectType: string; subjectReference: string; expectedUpdatedAt: Date; releaseReference: string }) {
  if (!safeReference.test(input.releaseReference) || !Number.isFinite(input.expectedUpdatedAt.getTime())) throw new GovernedHoldError("HOLD_RELEASE_VALIDATION_FAILED");
  return runSerializableTransaction(async tx => {
    const existing = await tx.retentionHold.findUnique({ where: { subjectType_subjectReference: { subjectType: input.subjectType, subjectReference: input.subjectReference } } });
    if (!existing) throw new GovernedHoldError("HOLD_NOT_FOUND");
    if (existing.releasedAt || existing.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()) throw new GovernedHoldError("HOLD_CHANGED_REFRESH");
    if (existing.reasonCode.startsWith("SECURITY_INCIDENT:")) {
      const incident = await tx.operationalIncident.findUnique({ where: { publicReference: existing.reasonCode.slice("SECURITY_INCIDENT:".length) }, select: { status: true } });
      if (incident?.status !== "CLOSED") throw new GovernedHoldError("HOLD_INCIDENT_NOT_CLOSED");
    }
    const changed = await tx.retentionHold.updateMany({ where: { id: existing.id, updatedAt: input.expectedUpdatedAt, releasedAt: null }, data: { releasedAt: new Date(), releasedByUserId: input.actorUserId } });
    if (changed.count !== 1) throw new GovernedHoldError("HOLD_CHANGED_REFRESH");
    const hold = await tx.retentionHold.findUniqueOrThrow({ where: { id: existing.id } });
    await tx.adminActivityLog.create({ data: { actorUserId: input.actorUserId, action: "STATUS_CHANGE", entityType: "RetentionHold", entityId: hold.id, message: "Released a preservation hold against a recorded decision.", metadata: { subjectType: hold.subjectType, subjectReference: hold.subjectReference, releaseReference: input.releaseReference } } });
    return hold;
  }, { operationName: "release_governed_retention_hold" });
}
