/** The provider register holds policy references, not credentials or personal data. */
export const PROVIDER_TRANSFER_DECISIONS = ["REVIEW_REQUIRED", "LOCAL_ONLY_CONFIRMED", "CROSS_BORDER_REVIEWED"] as const;
export const PROVIDER_METADATA_FIELDS = [
  "region", "transferDecision", "transferReference", "lawfulBasisReference",
  "retentionReference", "accessRule", "permittedRecipients",
] as const;
export type ProviderGovernanceMetadata = Partial<Record<typeof PROVIDER_METADATA_FIELDS[number], string>>;
const nonBlank = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

export function isSafeGovernanceReference(value: string): boolean {
  const withoutDates = value.replace(/\b\d{4}-\d{2}-\d{2}\b/g, "DATE");
  return !/[\r\n\0]/.test(value) && !/(?:\b(?:sk|pk)_(?:live|test)_|\bBearer\s+|-----BEGIN |\b(?:password|client.secret|api.key|access.token)\s*[:=]|https?:\/\/[^\s]*[?#]|\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b|(?:\+?\d[\d ()-]{7,}\d))/i.test(withoutDates);
}

export function normalizeProviderMetadata(value: Record<string, unknown>): ProviderGovernanceMetadata {
  const result: ProviderGovernanceMetadata = {};
  for (const field of PROVIDER_METADATA_FIELDS) {
    const text = value[field];
    if (!nonBlank(text)) continue;
    if (text.length > 160 || !isSafeGovernanceReference(text)) throw new Error("PROVIDER_METADATA_UNSAFE");
    result[field] = text.trim();
  }
  if (result.transferDecision && !PROVIDER_TRANSFER_DECISIONS.includes(result.transferDecision as typeof PROVIDER_TRANSFER_DECISIONS[number])) throw new Error("PROVIDER_TRANSFER_DECISION_INVALID");
  return result;
}

/** Exclude unknown or unsafe legacy values from read responses. */
export function publicProviderMetadata(value: unknown): ProviderGovernanceMetadata {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  try { return normalizeProviderMetadata(value as Record<string, unknown>); }
  catch { return {}; }
}

export function missingProviderReviewEvidence(input: {
  documentationReference: unknown; regionMetadata: unknown; dataClassCount: number;
}): string[] {
  const metadata = publicProviderMetadata(input.regionMetadata);
  const missing: string[] = [];
  if (!nonBlank(input.documentationReference) || !isSafeGovernanceReference(input.documentationReference)) missing.push("Provider agreement or assessment reference");
  if (!input.dataClassCount) missing.push("Classified data");
  if (!nonBlank(metadata.region)) missing.push("Processing region");
  if (!metadata.transferDecision || metadata.transferDecision === "REVIEW_REQUIRED") missing.push("Reviewed transfer decision");
  for (const [key, label] of [
    ["transferReference", "Transfer assessment reference"], ["lawfulBasisReference", "Lawful basis reference"],
    ["retentionReference", "Retention policy reference"], ["accessRule", "Access rule"], ["permittedRecipients", "Permitted recipient categories"],
  ] as const) if (!nonBlank(metadata[key])) missing.push(label);
  return missing;
}
export const PROVIDER_REVIEW_TRANSITIONS: Readonly<Record<string, readonly string[]>> = {
  PENDING_REVIEW: ["ACTIVE", "DISABLED", "REVIEW_REQUIRED"],
  REVIEW_REQUIRED: ["ACTIVE", "DISABLED"],
  ACTIVE: ["INACTIVE", "REVIEW_REQUIRED", "DISABLED"],
  INACTIVE: ["ACTIVE", "DISABLED"], DISABLED: [],
};

export type ProviderGovernanceView = {
  id: string; publicReference: string; providerCode: string; providerCategory: string; servicePurpose: string; processingRole: string;
  governanceStatus: string; capabilityState: string; regionMetadata: ProviderGovernanceMetadata;
  documentationReference: string | null; safeNotes: string | null; reviewNote: string | null;
  effectiveVersion: number; createdByUserId: string | null; reviewedByUserId: string | null; reviewedAt: string | null; updatedAt: string;
  dataClasses: { id: string; code: string; status: string; retentionDataClass: string | null; allowedPurposes: string[]; governanceMetadata: ClassGovernanceMetadata; classificationLevel: string | null; storageRequirement: string | null; loggingRule: string | null; accessAuditRequired: boolean; exportable: boolean; resourceMappings: { id: string; resourceType: string | null; resourceField: string | null; purpose: string | null }[] }[];
  classRevision: string; missingEvidence: string[]; independentlyReviewed: boolean;
};

/** Category-level inventory covers internal processing as well as external providers. */
export const CLASS_GOVERNANCE_FIELDS = [
  "sourceReference", "lawfulBasisReference", "permittedRecipients", "accessRule",
  "storageProviderReference", "processingRegion", "transferDecision", "transferReference", "disposalRule",
] as const;
export type ClassGovernanceMetadata = Partial<Record<typeof CLASS_GOVERNANCE_FIELDS[number], string>>;
export function normalizeClassGovernanceMetadata(value: Record<string, unknown>): ClassGovernanceMetadata {
  const result: ClassGovernanceMetadata = {};
  for (const key of CLASS_GOVERNANCE_FIELDS) {
    const text = value[key];
    if (text == null || text === "") continue;
    if (typeof text !== "string" || text.length > 160 || !isSafeGovernanceReference(text)) throw new Error("SENSITIVE_POLICY_METADATA_UNSAFE");
    if (text.trim()) result[key] = text.trim();
  }
  if (result.transferDecision && !PROVIDER_TRANSFER_DECISIONS.includes(result.transferDecision as typeof PROVIDER_TRANSFER_DECISIONS[number])) throw new Error("SENSITIVE_POLICY_TRANSFER_DECISION_INVALID");
  return result;
}
export function publicClassGovernanceMetadata(value: unknown): ClassGovernanceMetadata {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  try { return normalizeClassGovernanceMetadata(value as Record<string, unknown>); }
  catch { return {}; }
}
export function missingClassGovernanceEvidence(value: unknown): string[] {
  const metadata = publicClassGovernanceMetadata(value);
  return CLASS_GOVERNANCE_FIELDS.filter(key => !metadata[key] || (key === "transferDecision" && metadata[key] === "REVIEW_REQUIRED"));
}
