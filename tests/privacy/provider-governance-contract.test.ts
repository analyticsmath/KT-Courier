import { describe, expect, it } from "vitest";
import { isSafeGovernanceReference, CLASS_GOVERNANCE_FIELDS, missingClassGovernanceEvidence, normalizeClassGovernanceMetadata, publicClassGovernanceMetadata, missingProviderReviewEvidence, normalizeProviderMetadata, publicProviderMetadata, PROVIDER_REVIEW_TRANSITIONS } from "@/lib/privacy/provider-governance-contract";
const complete = {
  region: "ZA", transferDecision: "LOCAL_ONLY_CONFIRMED", transferReference: "REVIEW-TRANSFER", lawfulBasisReference: "REVIEW-BASIS",
  retentionReference: "REVIEW-RETENTION", accessRule: "Authorized staff", permittedRecipients: "Payment processor",
};
describe("provider governance evidence", () => {
  it("requires a complete reviewed basis and data class inventory, not just location", () => {
    expect(missingProviderReviewEvidence({ documentationReference: "AGREEMENT", regionMetadata: complete, dataClassCount: 1 })).toEqual([]);
    expect(missingProviderReviewEvidence({ documentationReference: "", regionMetadata: { region: "ZA" }, dataClassCount: 0 })).toHaveLength(8);
    expect(missingProviderReviewEvidence({ documentationReference: "AGREEMENT", regionMetadata: { ...complete, transferDecision: "REVIEW_REQUIRED" }, dataClassCount: 1 })).toContain("Reviewed transfer decision");
  });
  it("allowlists fields instead of storing arbitrary metadata", () => {
    expect(normalizeProviderMetadata({ ...complete, unrelated: "discard me" })).toEqual(complete);
    expect(() => normalizeProviderMetadata({ ...complete, transferDecision: "UNRECOGNIZED" })).toThrow("PROVIDER_TRANSFER_DECISION_INVALID");
  });
  it.each(["sample@example.test", "Bearer synthetic-value", "password=placeholder", "https://example.test/path?token=sample", "+27000000000"])("never exposes unsafe values %s", value => {
    expect(isSafeGovernanceReference(value)).toBe(false);
    expect(() => normalizeProviderMetadata({ region: value })).toThrow("PROVIDER_METADATA_UNSAFE");
    expect(publicProviderMetadata({ region: value })).toEqual({});
  });
  it("accepts ordinary policy dates but rejects unsafe values in category-level evidence", () => {
    expect(isSafeGovernanceReference("Retention policy approved 2026-12-23")).toBe(true);
    expect(missingClassGovernanceEvidence(null)).toEqual([...CLASS_GOVERNANCE_FIELDS]);
    const metadata = Object.fromEntries(CLASS_GOVERNANCE_FIELDS.map(key => [key, key === "transferDecision" ? "LOCAL_ONLY_CONFIRMED" : "TEST-POLICY-REFERENCE"]));
    expect(missingClassGovernanceEvidence(metadata)).toEqual([]);
    expect(missingClassGovernanceEvidence({ ...metadata, transferDecision: "REVIEW_REQUIRED" })).toEqual(["transferDecision"]);
    expect(normalizeClassGovernanceMetadata({ ...metadata, unapprovedField: "discard" })).toEqual(metadata);
    expect(publicClassGovernanceMetadata({ ...metadata, sourceReference: "sample@example.test" })).toEqual({});
    expect(() => normalizeClassGovernanceMetadata({ ...metadata, transferDecision: "UNKNOWN" })).toThrow("SENSITIVE_POLICY_TRANSFER_DECISION_INVALID");
  });
  it("cannot reactivate a disabled record or edit an active version through the review state machine", () => {
    expect(PROVIDER_REVIEW_TRANSITIONS.DISABLED).toEqual([]);
    expect(PROVIDER_REVIEW_TRANSITIONS.ACTIVE).not.toContain("ACTIVE");
    expect(PROVIDER_REVIEW_TRANSITIONS.REVIEW_REQUIRED).toContain("ACTIVE");
  });
});
