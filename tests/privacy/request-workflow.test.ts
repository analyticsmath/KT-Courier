import { describe, expect, it } from "vitest";
import { allowedPrivacyTransitions, canDownloadPrivacyExport, ownPrivacyRequestDto, privacyExportExpiry, PRIVACY_EXPORT_WINDOW_MS, requiresPrivacyIdentityVerification, isGeneralPrivacyDeletionScope } from "@/lib/privacy/request-workflow";
describe("shared privacy workflow", () => {
  it("uses the same approval graph for current and historical states", () => {
    expect(allowedPrivacyTransitions("IDENTITY_VERIFICATION_REQUIRED")).toEqual(["UNDER_REVIEW", "REJECTED", "CANCELLED"]);
    expect(allowedPrivacyTransitions("IN_REVIEW")).toEqual(["APPROVED", "PARTIALLY_APPROVED", "REJECTED"]);
    expect(allowedPrivacyTransitions("APPROVED")).toEqual(["PROCESSING"]);
    expect(allowedPrivacyTransitions("FULFILMENT_IN_PROGRESS")).toEqual(["COMPLETED"]);
    expect(allowedPrivacyTransitions("COMPLETED")).toEqual([]);
    expect(allowedPrivacyTransitions("unknown")).toEqual([]);
    expect(requiresPrivacyIdentityVerification("DELETION_OR_ANONYMISATION")).toBe(true);
    expect(requiresPrivacyIdentityVerification("ACCESS")).toBe(true);
    expect(requiresPrivacyIdentityVerification("CONSENT_WITHDRAWAL")).toBe(false);
  });
  it("does not treat free-text or limited deletion scope as general account consent", () => {
    expect(isGeneralPrivacyDeletionScope([])).toBe(true);
    for (const scope of [null, undefined, ["address"], ["delete all except my profile"], ["account_profile"], ""]) {
      expect(isGeneralPrivacyDeletionScope(scope)).toBe(false);
    }
  });
  it("only allows a verified fully approved access/portability export for seven days", () => {
    const completedAt = new Date("2026-12-10T10:00:00Z");
    const request = { requestType: "ACCESS", status: "COMPLETED", identityVerificationStatus: "VERIFIED", decision: "APPROVED", completedAt };
    const expiry = new Date(completedAt.getTime() + PRIVACY_EXPORT_WINDOW_MS);
    expect(privacyExportExpiry(request)).toEqual(expiry);
    expect(canDownloadPrivacyExport(request, new Date(completedAt.getTime() - 1))).toBe(false);
    expect(canDownloadPrivacyExport(request, completedAt)).toBe(true);
    expect(canDownloadPrivacyExport(request, new Date(expiry.getTime() - 1))).toBe(true);
    expect(canDownloadPrivacyExport(request, expiry)).toBe(false);
    for (const patch of [{ decision: "PARTIALLY_APPROVED" }, { decision: null }, { completedAt: null }, { status: "PROCESSING" }, { identityVerificationStatus: "REQUIRED" }, { requestType: "CORRECTION" }]) {
      expect(canDownloadPrivacyExport({ ...request, ...patch }, completedAt)).toBe(false);
    }
  });
  it("projects the customer's lifecycle without leaking internal notes, actors or plans", () => {
    const data = ownPrivacyRequestDto({ id: "internal", publicReference: "DSAR-123", requestType: "ACCESS", status: "COMPLETED", identityVerificationStatus: "VERIFIED", createdAt: "date", decision: "APPROVED", scope: ["private"], executionPlan: { secret: "policy" }, decisionReason: "internal reviewer note", assignedUserId: "other-user" });
    expect(data).toEqual({ id: "DSAR-123", publicReference: "DSAR-123", requestType: "ACCESS", status: "COMPLETED", identityVerificationStatus: "VERIFIED", createdAt: "date", decision: "APPROVED", completedAt: null, scope: ["MANUAL_REVIEW"], exportReview: { categories: [] } });
  });
});
