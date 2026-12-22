import { assertPrivacyDisposableDatabase } from "./privacy-disposable-guard";
import { randomUUID } from "node:crypto";
import { getOperationsBacklogSnapshot } from "@/lib/services/operations-backlog.service";
import { beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db/prisma";
import { UserRole, UserStatus } from "@/types/db";
import { registerSensitiveDataClass, maskSensitiveValue, mapSensitiveResource } from "@/lib/privacy/sensitive-data.service";
import { registerProviderGovernance, transitionProviderReview, updateProviderGovernance, getProviderGovernance } from "@/lib/privacy/provider-governance.service";
import { createLegalDocumentDraft, getCurrentPolicy, publishLegalDocumentVersion } from "@/lib/services/legal-documents.service";
const marker = `PPC${randomUUID().replaceAll("-", "").replace(/[0-9]/g, digit => String.fromCharCode(71 + Number(digit))).toUpperCase()}`;
let admin = ""; let reviewer = "";
beforeAll(async () => {
  await assertPrivacyDisposableDatabase();
  [admin, reviewer] = await Promise.all(["maker", "reviewer"].map(async suffix => (await prisma.user.create({
    data: { email: `${marker.toLowerCase()}-${suffix}@example.test`, name: "Isolated policy proof", role: UserRole.ADMIN, status: UserStatus.ACTIVE },
  })).id));
});
describe("Phase B privacy policy PostgreSQL production-service proof", () => {
  it("links safe evidence, excludes self-review, preserves exact versions and invalidates changed classifications", async () => {
    const input = { actorUserId: admin, code: "PAYMENT_METADATA" as const, classificationLevel: "HIGH", storageRequirement: "DATABASE_RESTRICTED" as const, loggingRule: "REDACT", allowedPurposes: ["PAYMENTS"], retentionDataClass: "PAYMENT_METADATA", governanceMetadata: { sourceReference: "TEST-source", lawfulBasisReference: "TEST-basis", permittedRecipients: "TEST-recipient category", accessRule: "TEST-access rule", storageProviderReference: "TEST-provider", processingRegion: "ZA", transferDecision: "LOCAL_ONLY_CONFIRMED", transferReference: "TEST-transfer assessment", disposalRule: "TEST-disposal rule" } };
    const existingClass = await prisma.sensitiveDataClass.findUnique({ where: { code: input.code } });
    const cls = await registerSensitiveDataClass({ ...input, expectedUpdatedAt: existingClass?.updatedAt.toISOString() });
    await expect(registerSensitiveDataClass({ ...input, classificationLevel: "REVISED", expectedUpdatedAt: new Date(0).toISOString() })).rejects.toMatchObject({ code: "SENSITIVE_POLICY_STALE_VERSION" });
    const metadata = { region: "ZA", transferDecision: "LOCAL_ONLY_CONFIRMED", transferReference: "TEST-TRANSFER-DECISION", lawfulBasisReference: "TEST-BASIS", retentionReference: "TEST-RETENTION", accessRule: "Restricted staff only", permittedRecipients: "Payment processor", unrelatedMetadata: "synthetic-unknown-field" };
    const base = { actorUserId: admin, providerCode: `${marker}-PAYMENTS`, providerCategory: "PAYMENTS", servicePurpose: "PAYMENTS", processingRole: "PROCESSOR", sensitiveDataClassIds: [cls.id] };
    const provider = await registerProviderGovernance({ ...base, documentationReference: "TEST-CONTRACT", regionMetadata: metadata });
    expect(provider.governanceStatus).toBe("PENDING_REVIEW");
    expect(provider.regionMetadata).not.toHaveProperty("unrelatedMetadata");
    const approve = { publicReference: provider.publicReference, nextStatus: "ACTIVE", operationId: `PPGOP-${marker}-ACTIVE`, expectedUpdatedAt: provider.updatedAt.toISOString(), expectedClassRevision: provider.classRevision, safeNote: "Independent review of the disposable supporting policy.", attested: true };
    await expect(transitionProviderReview({ ...approve, actorUserId: admin })).rejects.toMatchObject({ code: "PROVIDER_INDEPENDENT_REVIEW_REQUIRED" });
    await expect(transitionProviderReview({ ...approve, actorUserId: reviewer, attested: false })).rejects.toMatchObject({ code: "PROVIDER_REVIEW_ATTESTATION_REQUIRED" });
    await expect(updateProviderGovernance({ actorUserId: admin, publicReference: provider.publicReference, expectedUpdatedAt: new Date(0).toISOString(), documentationReference: "STALE" })).rejects.toMatchObject({ code: "PROVIDER_REVIEW_STALE_VERSION" });
    const amended = await updateProviderGovernance({ actorUserId: admin, publicReference: provider.publicReference, expectedUpdatedAt: provider.updatedAt.toISOString(), documentationReference: "TEST-CONTRACT-REVISED" });
    await expect(transitionProviderReview({ ...approve, actorUserId: reviewer, expectedUpdatedAt: new Date(0).toISOString() })).rejects.toMatchObject({ code: "PROVIDER_REVIEW_STALE_VERSION" });
    const reviewed = await transitionProviderReview({ ...approve, actorUserId: reviewer, expectedUpdatedAt: amended.updatedAt.toISOString() });
    expect(reviewed).toMatchObject({ governanceStatus: "ACTIVE", independentlyReviewed: true });
    expect(await transitionProviderReview({ ...approve, actorUserId: reviewer, expectedUpdatedAt: amended.updatedAt.toISOString() })).toMatchObject({ id: reviewed.id, independentlyReviewed: true });
    await expect(transitionProviderReview({ ...approve, actorUserId: reviewer, expectedUpdatedAt: amended.updatedAt.toISOString(), attested: false })).rejects.toMatchObject({ code: "PROVIDER_REVIEW_CONFLICT" });
    await expect(transitionProviderReview({ ...approve, actorUserId: reviewer, expectedUpdatedAt: amended.updatedAt.toISOString(), expectedClassRevision: "0".repeat(64) })).rejects.toMatchObject({ code: "PROVIDER_REVIEW_CONFLICT" });
    await expect(updateProviderGovernance({ actorUserId: admin, publicReference: provider.publicReference, expectedUpdatedAt: reviewed.updatedAt.toISOString(), documentationReference: "OTHER" })).rejects.toMatchObject({ code: "PROVIDER_NEW_VERSION_REQUIRED" });
    // Documented classification updates and resource-wide mappings are atomic and idempotent.
    const resourceType = `PaymentEvidence_${marker.slice(0, 12)}`;
    const mapping = { actorUserId: admin, resourceType, sensitiveDataClassId: cls.id, purpose: "PAYMENTS" };
    const first = await mapSensitiveResource(mapping);
    expect(first.resourceField).toBeNull();
    expect((await mapSensitiveResource(mapping)).id).toBe(first.id);
    await expect(mapSensitiveResource({ ...mapping, purpose: "UNAPPROVED" })).rejects.toMatchObject({ code: "SENSITIVE_RESOURCE_PURPOSE_NOT_ALLOWED" });
    expect((await getProviderGovernance(reviewed.publicReference)).independentlyReviewed).toBe(false);
    const staleDraft = await registerProviderGovernance({ ...base, documentationReference: "TEST-CONTRACT-V2", regionMetadata: metadata });
    const next = await registerProviderGovernance({ ...base, documentationReference: "TEST-CONTRACT-V3", regionMetadata: metadata });
    await expect(transitionProviderReview({ ...approve, actorUserId: reviewer, publicReference: staleDraft.publicReference, expectedUpdatedAt: staleDraft.updatedAt.toISOString(), expectedClassRevision: staleDraft.classRevision, operationId: `PPGOP-${marker}-STALE` })).rejects.toMatchObject({ code: "PROVIDER_REVIEW_STALE_VERSION" });
    await expect(transitionProviderReview({ ...approve, actorUserId: reviewer, publicReference: next.publicReference, expectedUpdatedAt: next.updatedAt.toISOString(), expectedClassRevision: "0".repeat(64), operationId: `PPGOP-${marker}-CLASS` })).rejects.toMatchObject({ code: "PROVIDER_REVIEW_STALE_VERSION" });
    const nextReview = await transitionProviderReview({ ...approve, actorUserId: reviewer, publicReference: next.publicReference, expectedUpdatedAt: next.updatedAt.toISOString(), expectedClassRevision: next.classRevision, operationId: `PPGOP-${marker}-NEW` });
    expect(nextReview.independentlyReviewed).toBe(true);
    expect((await getProviderGovernance(reviewed.publicReference)).governanceStatus).toBe("INACTIVE");
    expect(maskSensitiveValue("1234567890")).toBe("******7890");
  });
  it("does not approve a provider with missing transfer and lawful basis evidence", async () => {
    const draft = await registerProviderGovernance({ actorUserId: admin, providerCode: `${marker}-INCOMPLETE`, providerCategory: "STORAGE", servicePurpose: "STORAGE", processingRole: "PROCESSOR", sensitiveDataClassIds: [] });
    expect(draft.missingEvidence.length).toBeGreaterThan(0);
    await expect(transitionProviderReview({ actorUserId: reviewer, publicReference: draft.publicReference, nextStatus: "ACTIVE", operationId: `PPGOP-${marker}-MISSING`, expectedUpdatedAt: draft.updatedAt.toISOString(), expectedClassRevision: draft.classRevision, safeNote: "Synthetic assessment requires missing evidence.", attested: true })).rejects.toMatchObject({ code: "PROVIDER_REVIEW_EVIDENCE_INCOMPLETE" });
  });
  it("reads actual source-backed operations backlog aggregates in the disposable database", async () => {
    const now = new Date();
    const deadlineAt = new Date(now.getTime() - 3_600_000);
    const baseline = await getOperationsBacklogSnapshot(now);
    const prior = baseline.rows.find(row => row.id === "privacy");
    expect(prior?.count).not.toBeNull();
    expect(baseline.rows.filter(row => row.state === "UNAVAILABLE")).toEqual([]);
    const request = await prisma.privacyRequest.create({ data: { publicReference: `${marker}-BACKLOG`, requesterUserId: admin,
      requestType: "ACCESS", status: "UNDER_REVIEW", deadlineAt, operationId: `${marker}-BACKLOG-OP` } });
    try {
      const observed = await getOperationsBacklogSnapshot(now);
      const row = observed.rows.find(item => item.id === "privacy");
      expect(row?.count).toBeGreaterThanOrEqual((prior?.count ?? 0) + 1);
      expect(row?.state).toBe("ATTENTION");
      expect(row?.oldestAgeSeconds).toBeGreaterThanOrEqual(3600);
      expect(observed.rows.filter(item => item.state === "UNAVAILABLE")).toEqual([]);
    } finally {
      // The beforeAll guard verifies this is a disposable integration database.
      await prisma.privacyRequest.delete({ where: { id: request.id } });
    }
  });
  it("publishes effective immutable refund policy separately from runtime text", async () => { const doc = await createLegalDocumentDraft({ actorUserId: admin, documentType: "REFUND_POLICY", version: "1", jurisdiction: "ZA", content: "Refund policy text is not executable configuration." }); await publishLegalDocumentVersion({ actorUserId: admin, publicReference: String(doc.publicReference), operationId: `${marker}-PUBLISH` }); expect((await getCurrentPolicy("REFUND_POLICY", { jurisdiction: "ZA" }))?.version).toBe("1"); });
});
