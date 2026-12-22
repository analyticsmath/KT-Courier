import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { runSerializableTransaction } from "@/lib/db";
import { phase5Reference, safeOperationalText } from "@/lib/operations/phase5-repository";
import { isSafeGovernanceReference, missingClassGovernanceEvidence, missingProviderReviewEvidence, normalizeProviderMetadata, publicClassGovernanceMetadata, publicProviderMetadata, PROVIDER_REVIEW_TRANSITIONS } from "./provider-governance-contract";
import { retentionPolicyOption } from "@/lib/retention/retention-policy-coverage";
import { safeSensitiveMetadata } from "./sensitive-data.service";

export class ProviderGovernanceError extends Error {
  constructor(readonly code: string) { super(code); this.name = "ProviderGovernanceError"; }
}
const includeClasses = { dataClasses: { include: { sensitiveDataClass: { select: { id: true, code: true, status: true, updatedAt: true, classificationLevel: true, storageRequirement: true, loggingRule: true, accessAuditRequired: true, exportable: true, retentionDataClass: true, allowedPurposes: true, governanceMetadata: true, resourceMappings: { select: { id: true, resourceType: true, resourceField: true, purpose: true }, orderBy: { id: "asc" } } } } } } } as const;
type ProviderRecord = Prisma.ProviderPrivacyGovernanceGetPayload<{ include: typeof includeClasses }>;

function safeText(value: string, max: number) {
  if (!isSafeGovernanceReference(value)) throw new ProviderGovernanceError("PROVIDER_METADATA_UNSAFE");
  return safeOperationalText(value, max);
}
function metadata(value: Record<string, unknown>) {
  try { return normalizeProviderMetadata(safeSensitiveMetadata(value)); }
  catch (error) { throw new ProviderGovernanceError(error instanceof Error ? error.message : "PROVIDER_METADATA_UNSAFE"); }
}
function linkedClassGaps(record: ProviderRecord): string[] {
  return record.dataClasses.flatMap(({ sensitiveDataClass: cls }) =>
    cls.status !== "ACTIVE" || !cls.retentionDataClass || !retentionPolicyOption(cls.retentionDataClass) ||
    missingClassGovernanceEvidence(cls.governanceMetadata).length > 0 || !Array.isArray(cls.allowedPurposes) || !cls.allowedPurposes.some(value => typeof value === "string" && value.trim())
      ? [`Complete linked classification: ${cls.code}`] : []);
}
const safeReadText = (value: string | null) => value && isSafeGovernanceReference(value) ? value : null;
function linkedClassRevision(record: ProviderRecord): string {
  const revisions = record.dataClasses.map(({ sensitiveDataClass: cls }) => ({
    id: cls.id, updatedAt: cls.updatedAt.toISOString(), status: cls.status, classificationLevel: cls.classificationLevel,
    storageRequirement: cls.storageRequirement, loggingRule: cls.loggingRule, accessAuditRequired: cls.accessAuditRequired,
    exportable: cls.exportable, retentionDataClass: cls.retentionDataClass, allowedPurposes: cls.allowedPurposes,
    governanceMetadata: cls.governanceMetadata, resourceMappings: cls.resourceMappings,
  })).sort((a, b) => a.id.localeCompare(b.id));
  return createHash("sha256").update(JSON.stringify(revisions)).digest("hex");
}
function present(record: ProviderRecord) {
  const regionMetadata = publicProviderMetadata(record.regionMetadata);
  const documentationReference = safeReadText(record.documentationReference);
  const missingEvidence = missingProviderReviewEvidence({ ...record, regionMetadata, documentationReference, dataClassCount: record.dataClasses.filter(link => link.sensitiveDataClass.status === "ACTIVE").length });
  missingEvidence.push(...linkedClassGaps(record));
  const classRevision = linkedClassRevision(record);
  if (record.governanceStatus === "ACTIVE" && record.reviewClassRevision !== classRevision) {
    missingEvidence.push("Linked sensitive-data classification changed after review");
  }
  return {
    id: record.id, publicReference: record.publicReference, providerCode: safeReadText(record.providerCode) ?? "REDACTED",
    providerCategory: safeReadText(record.providerCategory) ?? "REDACTED", servicePurpose: safeReadText(record.servicePurpose) ?? "REDACTED",
    processingRole: safeReadText(record.processingRole) ?? "REDACTED", capabilityState: safeReadText(record.capabilityState) ?? "UNKNOWN",
    governanceStatus: record.governanceStatus, regionMetadata, documentationReference,
    safeNotes: safeReadText(record.safeNotes), reviewNote: safeReadText(record.reviewNote),
    effectiveVersion: record.effectiveVersion, createdByUserId: record.createdByUserId,
    reviewedByUserId: record.reviewedByUserId, reviewedAt: record.reviewedAt, updatedAt: record.updatedAt,
    dataClasses: record.dataClasses.map(({ sensitiveDataClass: cls }) => ({
      id: cls.id, code: cls.code, status: cls.status,
      retentionDataClass: cls.retentionDataClass && retentionPolicyOption(cls.retentionDataClass) ? cls.retentionDataClass : null,
      allowedPurposes: Array.isArray(cls.allowedPurposes) ? cls.allowedPurposes.filter((value): value is string => typeof value === "string" && isSafeGovernanceReference(value)) : [],
      governanceMetadata: publicClassGovernanceMetadata(cls.governanceMetadata),
      classificationLevel: safeReadText(cls.classificationLevel), storageRequirement: safeReadText(cls.storageRequirement),
      loggingRule: safeReadText(cls.loggingRule), accessAuditRequired: cls.accessAuditRequired, exportable: cls.exportable,
      resourceMappings: cls.resourceMappings.map(row => ({ id: row.id, resourceType: safeReadText(row.resourceType), resourceField: safeReadText(row.resourceField), purpose: safeReadText(row.purpose) })),
    })),
    classRevision, missingEvidence, independentlyReviewed: record.governanceStatus === "ACTIVE" && !!record.createdByUserId && !!record.reviewedByUserId &&
      record.createdByUserId !== record.reviewedByUserId && !!record.reviewedAt && !!record.reviewOperationId && !!record.reviewNote && !missingEvidence.length,
  };
}
async function lockProvider(tx: Prisma.TransactionClient, code: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`provider-governance:${code.toUpperCase()}`}))`;
}
export async function listProviderGovernance(providerCode?: string) {
  const records = await prisma.providerPrivacyGovernance.findMany({
    where: providerCode ? { providerCode: { equals: providerCode, mode: "insensitive" } } : undefined,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 200, include: includeClasses,
  });
  return records.map(present);
}
export async function getProviderGovernance(publicReference: string) {
  const record = await prisma.providerPrivacyGovernance.findUnique({ where: { publicReference }, include: includeClasses });
  if (!record) throw new ProviderGovernanceError("PROVIDER_GOVERNANCE_NOT_FOUND");
  return present(record);
}
type MetadataInput = { documentationReference?: string; safeNotes?: string; regionMetadata?: Record<string, unknown>; capabilityState?: string };
function metadataUpdate(input: MetadataInput) {
  return {
    ...(input.documentationReference !== undefined ? { documentationReference: safeText(input.documentationReference, 200) || null } : {}),
    ...(input.safeNotes !== undefined ? { safeNotes: safeText(input.safeNotes, 512) || null } : {}),
    ...(input.regionMetadata !== undefined ? { regionMetadata: metadata(input.regionMetadata) } : {}),
    ...(input.capabilityState !== undefined ? { capabilityState: safeText(input.capabilityState, 80) || "NOT_CONFIGURED" } : {}),
  };
}

export async function updateProviderGovernance(input: MetadataInput & { actorUserId: string; publicReference: string; expectedUpdatedAt: string }) {
  return runSerializableTransaction(async tx => {
    const initial = await tx.providerPrivacyGovernance.findUnique({ where: { publicReference: input.publicReference } });
    if (!initial) throw new ProviderGovernanceError("PROVIDER_GOVERNANCE_NOT_FOUND");
    await lockProvider(tx, initial.providerCode);
    const record = await tx.providerPrivacyGovernance.findUniqueOrThrow({ where: { id: initial.id } });
    if (record.createdByUserId !== input.actorUserId || record.governanceStatus !== "PENDING_REVIEW" || record.reviewedAt) throw new ProviderGovernanceError("PROVIDER_NEW_VERSION_REQUIRED");
    if (record.updatedAt.toISOString() !== input.expectedUpdatedAt) throw new ProviderGovernanceError("PROVIDER_REVIEW_STALE_VERSION");
    const updated = await tx.providerPrivacyGovernance.update({ where: { id: record.id }, data: metadataUpdate(input), include: includeClasses });
    await tx.adminActivityLog.create({ data: { actorUserId: input.actorUserId, action: "UPDATE", entityType: "ProviderPrivacyGovernance", entityId: record.id, message: "Updated pending provider governance draft" } });
    return present(updated);
  });
}

export async function registerProviderGovernance(input: MetadataInput & { actorUserId: string; providerCode: string; providerCategory: string; servicePurpose: string; processingRole: string; sensitiveDataClassIds: string[] }) {
  const code = safeText(input.providerCode, 80).toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9._-]{1,79}$/.test(code)) throw new ProviderGovernanceError("PROVIDER_CODE_INVALID");
  const required = [safeText(input.providerCategory, 80), safeText(input.servicePurpose, 80), safeText(input.processingRole, 80)];
  if (required.some(value => value.length < 2)) throw new ProviderGovernanceError("PROVIDER_METADATA_REQUIRED");
  const classIds = [...new Set(input.sensitiveDataClassIds)];
  if (classIds.length > 20) throw new ProviderGovernanceError("PROVIDER_DATA_CLASS_LIMIT");
  return runSerializableTransaction(async tx => {
    await lockProvider(tx, code);
    const current = await tx.providerPrivacyGovernance.findFirst({
      where: { providerCode: { equals: code, mode: "insensitive" } }, orderBy: { effectiveVersion: "desc" },
    });
    if (classIds.length !== await tx.sensitiveDataClass.count({ where: { id: { in: classIds }, status: "ACTIVE" } })) throw new ProviderGovernanceError("PROVIDER_DATA_CLASS_INVALID");
    const record = await tx.providerPrivacyGovernance.create({ data: {
      publicReference: phase5Reference("PPG"), providerCode: code,
      providerCategory: required[0], servicePurpose: required[1], processingRole: required[2], capabilityState: "NOT_CONFIGURED",
      ...metadataUpdate(input), createdByUserId: input.actorUserId,
      effectiveVersion: (current?.effectiveVersion ?? 0) + 1,
      dataClasses: { create: classIds.map(sensitiveDataClassId => ({ sensitiveDataClassId })) },
    }, include: includeClasses });
    await tx.adminActivityLog.create({ data: { actorUserId: input.actorUserId, action: "CREATE", entityType: "ProviderPrivacyGovernance", entityId: record.id, message: "Registered pending provider governance version", metadata: { providerCode: code, dataClassCount: classIds.length, version: record.effectiveVersion } } });
    return present(record);
  });
}

export async function transitionProviderReview(input: { actorUserId: string; publicReference: string; nextStatus: string; operationId: string; expectedUpdatedAt: string; expectedClassRevision: string; safeNote?: string; attested?: boolean }) {
  if (!/^PPGOP-[A-Z0-9-]{12,80}$/.test(input.operationId)) throw new ProviderGovernanceError("PROVIDER_REVIEW_OPERATION_INVALID");
  return runSerializableTransaction(async tx => {
    const initial = await tx.providerPrivacyGovernance.findUnique({ where: { publicReference: input.publicReference } });
    if (!initial) throw new ProviderGovernanceError("PROVIDER_GOVERNANCE_NOT_FOUND");
    await lockProvider(tx, initial.providerCode);
    const record = await tx.providerPrivacyGovernance.findUniqueOrThrow({ where: { id: initial.id }, include: includeClasses });
    const note = safeText(input.safeNote ?? "", 512);
    const requestHash = createHash("sha256").update(JSON.stringify({
      actor: input.actorUserId, reference: input.publicReference, status: input.nextStatus, note,
      expectedUpdatedAt: input.expectedUpdatedAt, expectedClassRevision: input.expectedClassRevision, attested: input.attested === true,
    })).digest("hex");
    const usedOperation = await tx.adminActivityLog.findFirst({ where: { entityType: "ProviderPrivacyGovernance", entityId: record.id, action: "STATUS_CHANGE", metadata: { path: ["operationId"], equals: input.operationId } }, select: { metadata: true } });
    if (record.reviewOperationId === input.operationId) {
      const receipt = usedOperation?.metadata;
      if (!receipt || typeof receipt !== "object" || Array.isArray(receipt) || receipt.requestHash !== requestHash ||
          record.reviewedByUserId !== input.actorUserId || record.governanceStatus !== input.nextStatus || (record.reviewNote ?? "") !== note) throw new ProviderGovernanceError("PROVIDER_REVIEW_CONFLICT");
      return present(record);
    }
    if (record.updatedAt.toISOString() !== input.expectedUpdatedAt || linkedClassRevision(record) !== input.expectedClassRevision) throw new ProviderGovernanceError("PROVIDER_REVIEW_STALE_VERSION");
    if (usedOperation) throw new ProviderGovernanceError("PROVIDER_REVIEW_CONFLICT");
    if (!PROVIDER_REVIEW_TRANSITIONS[record.governanceStatus]?.includes(input.nextStatus)) throw new ProviderGovernanceError("PROVIDER_REVIEW_REQUIRED");
    if (note.length < 20) throw new ProviderGovernanceError("PROVIDER_REVIEW_REASON_REQUIRED");
    if (input.nextStatus === "ACTIVE") {
      if (!record.createdByUserId || record.createdByUserId === input.actorUserId) throw new ProviderGovernanceError("PROVIDER_INDEPENDENT_REVIEW_REQUIRED");
      if (input.attested !== true) throw new ProviderGovernanceError("PROVIDER_REVIEW_ATTESTATION_REQUIRED");
      const latest = await tx.providerPrivacyGovernance.findFirst({ where: { providerCode: { equals: record.providerCode, mode: "insensitive" } }, orderBy: { effectiveVersion: "desc" } });
      if (latest?.id !== record.id) throw new ProviderGovernanceError("PROVIDER_REVIEW_STALE_VERSION");
      if (linkedClassGaps(record).length || missingProviderReviewEvidence({ ...record, dataClassCount: record.dataClasses.filter(link => link.sensitiveDataClass.status === "ACTIVE").length }).length) throw new ProviderGovernanceError("PROVIDER_REVIEW_EVIDENCE_INCOMPLETE");
      await tx.providerPrivacyGovernance.updateMany({ where: { providerCode: { equals: record.providerCode, mode: "insensitive" }, id: { not: record.id }, governanceStatus: "ACTIVE" }, data: { governanceStatus: "INACTIVE" } });
    }
    const updated = await tx.providerPrivacyGovernance.update({ where: { id: record.id }, data: {
      governanceStatus: input.nextStatus, reviewedAt: new Date(), reviewedByUserId: input.actorUserId,
      reviewOperationId: input.operationId, reviewClassRevision: input.nextStatus === "ACTIVE" ? input.expectedClassRevision : null, reviewNote: note,
    }, include: includeClasses });
    await tx.adminActivityLog.create({ data: { actorUserId: input.actorUserId, action: "STATUS_CHANGE", entityType: "ProviderPrivacyGovernance", entityId: record.id, message: "Recorded provider governance review", metadata: { operationId: input.operationId, nextStatus: input.nextStatus, version: record.effectiveVersion, classRevision: input.expectedClassRevision, requestHash } } });
    return present(updated);
  });
}
