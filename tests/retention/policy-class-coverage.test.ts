import { describe, expect, it } from "vitest";
import { RETENTION_POLICY_OPTIONS, evaluateRetentionPolicyCoverage, isReviewedEffectiveRetentionPolicy } from "@/lib/retention/retention-policy-coverage";
import { RETENTION_DATA_CLASSES } from "@/lib/retention/privacy-retention.service";

const now = new Date("2026-11-20T12:00:00Z");
const effectiveAt = new Date("2026-11-19T12:00:00Z");
function policy(option = RETENTION_POLICY_OPTIONS[0] as typeof RETENTION_POLICY_OPTIONS[number]) {
  return {
    dataClass: option.dataClass, action: option.action, status: "ACTIVE", legalReviewStatus: "APPROVED",
    retentionDays: option.minimumDays + 90, effectiveAt, version: 1, publicReference: `POL-${option.dataClass}`,
    createdByUserId: "maker", legalReviewedByUserId: "reviewer", activatedByUserId: "maker",
    legalReviewReference: "Review source", legalReviewReason: "Approved after independent review", legalReviewedAt: effectiveAt,
  };
}
describe("reviewed per-class retention coverage", () => {
  it("keeps the review inventory aligned with service validation", () => {
    expect(RETENTION_POLICY_OPTIONS.map(option => option.dataClass).sort()).toEqual([...RETENTION_DATA_CLASSES].sort());
  });
  it("never substitutes duplicate private-media approvals for missing classes", () => {
    const entry = policy(RETENTION_POLICY_OPTIONS.find(option => option.dataClass === "PRIVATE_MEDIA")!);
    const result = evaluateRetentionPolicyCoverage([entry, { ...entry, version: 2 }], now);
    expect(result.effectiveClasses).toEqual(["PRIVATE_MEDIA"]);
    expect(result.missingClasses).toHaveLength(12);
  });
  it("checks every class, while protected evidence is preservation only", () => {
    const result = evaluateRetentionPolicyCoverage(RETENTION_POLICY_OPTIONS.map(policy), now);
    expect(result.missingClasses).toEqual([]);
    expect(result.effectiveClasses).toHaveLength(13);
    for (const dataClass of ["FINANCIAL_LEDGER", "CLAIM_EVIDENCE", "POD_EVIDENCE", "PAYMENT_METADATA", "DSAR_EXPORT"]) {
      const option = RETENTION_POLICY_OPTIONS.find(p => p.dataClass === dataClass)!;
      expect(option.action).toBe("RETAIN");
      expect(option.automated).toBe(false);
      expect(isReviewedEffectiveRetentionPolicy({ ...policy(option), action: "DELETE" }, dataClass, now)).toBe(false);
    }
  });
  it("does not fall back to an earlier policy when a newer effective version is invalid", () => {
    const first = policy();
    const result = evaluateRetentionPolicyCoverage([first, { ...first, version: 2, legalReviewStatus: "REJECTED" }], now);
    expect(result.effectiveClasses).toEqual([]);
    expect(evaluateRetentionPolicyCoverage([first, { ...first, version: 2, effectiveAt: new Date(now.getTime() + 1) }], now).effectiveClasses).toEqual(["ACCOUNT_PROFILE"]);
  });
  it.each([
    { retentionDays: null }, { retentionDays: -1 }, { retentionDays: 36501 }, { retentionDays: 1.5 },
    { legalReviewReference: " " }, { legalReviewReason: "" }, { legalReviewedByUserId: "maker" },
    { createdByUserId: "" }, { activatedByUserId: "reviewer" }, { legalReviewedAt: null },
    { legalReviewedAt: new Date(now.getTime() + 1) }, { effectiveAt: null }, { status: "DRAFT" },
  ])("fails closed for invalid effective review evidence %#", patch => {
    expect(isReviewedEffectiveRetentionPolicy({ ...policy(), ...patch }, "ACCOUNT_PROFILE", now)).toBe(false);
  });
  it("requires the supported minimum for GPS disposal", () => {
    const gps = policy(RETENTION_POLICY_OPTIONS.find(option => option.dataClass === "LOCATION_DATA")!);
    expect(isReviewedEffectiveRetentionPolicy({ ...gps, retentionDays: 89 }, "LOCATION_DATA", now)).toBe(false);
    expect(isReviewedEffectiveRetentionPolicy({ ...gps, retentionDays: 90 }, "LOCATION_DATA", now)).toBe(true);
  });
});
