import { prisma } from "@/lib/db/prisma";
import { runSerializableTransaction } from "@/lib/db";
import { safeOperationalText } from "@/lib/operations/phase5-repository";
import { isSafeGovernanceReference, normalizeClassGovernanceMetadata, publicClassGovernanceMetadata, missingClassGovernanceEvidence } from "./provider-governance-contract";
import { retentionPolicyOption } from "@/lib/retention/retention-policy-coverage";

export const SENSITIVE_DATA_CODES = ["IDENTITY_DOCUMENT", "PASSPORT_OR_ID_NUMBER", "DRIVER_LICENCE", "VEHICLE_REGISTRATION_DOCUMENT", "INSURANCE_DOCUMENT", "BANK_OR_PAYOUT_DATA", "PAYMENT_METADATA", "PRECISE_LOCATION", "CLAIM_EVIDENCE", "POD_EVIDENCE", "PRIVATE_MEDIA", "AUTHENTICATION_SECURITY_DATA", "DSAR_EXPORT", "ACCOUNT_PROFILE", "CONTACT_AND_RECIPIENT", "CUSTOMER_ADDRESS", "ORDER_AND_FINANCIAL_RECORD", "DEVICE_AND_SESSION", "CHAT_AND_SUPPORT", "MARKETING_AND_ANALYTICS", "ADVERTISING_AND_PROMOTIONS", "LEGAL_ACCEPTANCE_EVIDENCE"] as const;
export function maskSensitiveValue(value: string, visible = 4) { const text = value.trim(); return text.length <= visible ? "*".repeat(text.length) : `${"*".repeat(Math.max(4, text.length - visible))}${text.slice(-visible)}`; }
export function safeSensitiveMetadata(value: Record<string, unknown>) { return Object.fromEntries(Object.entries(value).filter(([key]) => !/(secret|token|password|private.?key|api.?key|storage.?key|key|auth|credential|passphrase|signed.?url|id.?number|licen[cs]e.?number|bank)/i.test(key))); }
export class SensitiveDataPolicyError extends Error {
  constructor(readonly code: string) { super(code); this.name = "SensitiveDataPolicyError"; }
}
function safeText(value: string, maximum: number) {
  if (!isSafeGovernanceReference(value)) throw new SensitiveDataPolicyError("SENSITIVE_POLICY_METADATA_UNSAFE");
  const text = safeOperationalText(value, maximum);
  if (text.length < 2) throw new SensitiveDataPolicyError("SENSITIVE_POLICY_METADATA_REQUIRED");
  return text;
}
const identifier = /^[A-Za-z][A-Za-z0-9_.-]{1,79}$/;
const safeRead = (value: string) => isSafeGovernanceReference(value) ? value : "REDACTED";

export async function listSensitiveDataClasses() {
  const records = await prisma.sensitiveDataClass.findMany({ orderBy: { code: "asc" }, take: 100, include: { resourceMappings: { orderBy: [{ resourceType: "asc" }, { resourceField: "asc" }], take: 200 } } });
  return records.map(record => ({
    id: record.id, code: record.code, updatedAt: record.updatedAt.toISOString(), classificationLevel: safeRead(record.classificationLevel), storageRequirement: safeRead(record.storageRequirement),
    loggingRule: safeRead(record.loggingRule), retentionDataClass: record.retentionDataClass && retentionPolicyOption(record.retentionDataClass) ? record.retentionDataClass : null,
    accessAuditRequired: record.accessAuditRequired, exportable: record.exportable, status: record.status,
    allowedPurposes: Array.isArray(record.allowedPurposes) ? record.allowedPurposes.filter((v): v is string => typeof v === "string" && isSafeGovernanceReference(v)) : [],
    governanceMetadata: publicClassGovernanceMetadata(record.governanceMetadata), missingGovernanceEvidence: missingClassGovernanceEvidence(record.governanceMetadata),
    resourceMappings: record.resourceMappings.map(row => ({ id: row.id, resourceType: safeRead(row.resourceType), resourceField: row.resourceField ? safeRead(row.resourceField) : null, purpose: safeRead(row.purpose) })),
  }));
}
export async function registerSensitiveDataClass(input: { actorUserId: string; code: typeof SENSITIVE_DATA_CODES[number]; classificationLevel: string; storageRequirement: "PRIVATE_MEDIA" | "DATABASE_RESTRICTED" | "REDACTED_LOG_ONLY"; loggingRule: string; retentionDataClass?: string; accessAuditRequired?: boolean; exportable?: boolean; allowedPurposes: string[]; governanceMetadata?: Record<string, unknown>; expectedUpdatedAt?: string }) {
  if (!SENSITIVE_DATA_CODES.includes(input.code) || !["PRIVATE_MEDIA", "DATABASE_RESTRICTED", "REDACTED_LOG_ONLY"].includes(input.storageRequirement)) throw new SensitiveDataPolicyError("SENSITIVE_POLICY_CLASS_INVALID");
  if (input.retentionDataClass && !retentionPolicyOption(input.retentionDataClass)) throw new SensitiveDataPolicyError("SENSITIVE_POLICY_RETENTION_CLASS_INVALID");
  if (!input.allowedPurposes.length || input.allowedPurposes.length > 20) throw new SensitiveDataPolicyError("SENSITIVE_POLICY_PURPOSE_REQUIRED");
  let reviewedMetadata;
  try { reviewedMetadata = input.governanceMetadata === undefined ? undefined : normalizeClassGovernanceMetadata(input.governanceMetadata); }
  catch (error) { throw new SensitiveDataPolicyError(error instanceof Error ? error.message : "SENSITIVE_POLICY_METADATA_UNSAFE"); }
  const data = {
    classificationLevel: safeText(input.classificationLevel, 40), storageRequirement: input.storageRequirement,
    loggingRule: safeText(input.loggingRule, 80), retentionDataClass: input.retentionDataClass ?? null,
    accessAuditRequired: !!input.accessAuditRequired, exportable: !!input.exportable,
    allowedPurposes: [...new Set(input.allowedPurposes.map(purpose => safeText(purpose, 80)))],
    ...(reviewedMetadata !== undefined ? { governanceMetadata: reviewedMetadata } : {}),
  };
  return runSerializableTransaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`sensitive-class:${input.code}`}))`;
    const existing = await tx.sensitiveDataClass.findUnique({ where: { code: input.code } });
    if (existing && existing.classificationLevel === data.classificationLevel && existing.storageRequirement === data.storageRequirement &&
      existing.loggingRule === data.loggingRule && existing.retentionDataClass === data.retentionDataClass &&
      existing.accessAuditRequired === data.accessAuditRequired && existing.exportable === data.exportable &&
      (reviewedMetadata === undefined || JSON.stringify(publicClassGovernanceMetadata(existing.governanceMetadata)) === JSON.stringify(reviewedMetadata)) &&
      Array.isArray(existing.allowedPurposes) && JSON.stringify([...existing.allowedPurposes].sort()) === JSON.stringify([...data.allowedPurposes].sort())) return existing;
    if (existing && existing.updatedAt.toISOString() !== input.expectedUpdatedAt) throw new SensitiveDataPolicyError("SENSITIVE_POLICY_STALE_VERSION");
    if (!existing && input.expectedUpdatedAt) throw new SensitiveDataPolicyError("SENSITIVE_POLICY_STALE_VERSION");
    const record = await tx.sensitiveDataClass.upsert({ where: { code: input.code }, update: data, create: { code: input.code, ...data } });
    await tx.adminActivityLog.create({ data: { actorUserId: input.actorUserId, action: existing ? "UPDATE" : "CREATE", entityType: "SensitiveDataClass", entityId: record.id, message: "Recorded sensitive-data policy metadata", metadata: { code: record.code, retentionDataClass: record.retentionDataClass } } });
    return record;
  });
}

export async function mapSensitiveResource(input: { actorUserId: string; resourceType: string; resourceField?: string; sensitiveDataClassId: string; purpose: string }) {
  const resourceType = input.resourceType.trim();
  const resourceField = input.resourceField?.trim() || null;
  if (!identifier.test(resourceType) || (resourceField && !identifier.test(resourceField))) throw new SensitiveDataPolicyError("SENSITIVE_RESOURCE_IDENTIFIER_INVALID");
  const purpose = safeText(input.purpose, 80);
  return runSerializableTransaction(async tx => {
    const initial = await tx.sensitiveDataClass.findUnique({ where: { id: input.sensitiveDataClassId } });
    if (!initial || initial.status !== "ACTIVE") throw new SensitiveDataPolicyError("SENSITIVE_POLICY_CLASS_INVALID");
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`sensitive-class:${initial.code}`}))`;
    const cls = await tx.sensitiveDataClass.findUniqueOrThrow({ where: { id: initial.id } });
    if (cls.status !== "ACTIVE" || !Array.isArray(cls.allowedPurposes) || !cls.allowedPurposes.includes(purpose)) throw new SensitiveDataPolicyError("SENSITIVE_RESOURCE_PURPOSE_NOT_ALLOWED");
    const where = { resourceType, resourceField, sensitiveDataClassId: cls.id };
    // PostgreSQL permits multiple NULL values in a unique index; use the
    // class-specific transaction lock and an explicit lookup for resource-wide mappings.
    const existing = await tx.sensitiveDataResourceMapping.findFirst({ where, orderBy: { id: "asc" } });
    if (existing?.purpose === purpose) return existing;
    const mapping = existing ? await tx.sensitiveDataResourceMapping.update({ where: { id: existing.id }, data: { purpose } }) : await tx.sensitiveDataResourceMapping.create({ data: { ...where, purpose } });
    // A linked provider review must be re-evaluated following a classification change.
    await tx.sensitiveDataClass.update({ where: { id: cls.id }, data: { updatedAt: new Date() } });
    await tx.adminActivityLog.create({ data: { actorUserId: input.actorUserId, action: existing ? "UPDATE" : "CREATE", entityType: "SensitiveDataResourceMapping", entityId: mapping.id, message: "Mapped a sensitive-resource class", metadata: { resourceType, purpose } } });
    return mapping;
  });
}
