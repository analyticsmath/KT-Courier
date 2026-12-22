import { describe, expect, it } from "vitest";
import { buildCapabilityMatrix } from "@/lib/production-readiness/capability-matrix.service";
import { RETENTION_POLICY_OPTIONS } from "@/lib/retention/retention-policy-coverage";

describe("privacy capability matrix", () => {
  it("reports missing class coverage separately from storage configuration", () => {
    const matrix = buildCapabilityMatrix({
      now: new Date("2026-11-20T12:00:00Z"),
      releaseSha: null,
      capabilities: [{ key: "private_media_storage", status: "READY", reasonCode: "CONFIGURED", severity: "INFO", safeSummary: "Storage configured", owner: "ENGINEERING" }],
      paystack: { configured: false, active: false } as Parameters<typeof buildCapabilityMatrix>[0]["paystack"],
      acceptanceRecords: [], heartbeat: null,
      activePrivacyPolicyClasses: ["PRIVATE_MEDIA", "PRIVATE_MEDIA"],
      env: {},
    });
    expect(matrix.find(row => row.key === "PRIVACY_AND_RETENTION")).toMatchObject({
      label: "Privacy & retention policy review (1/13 classes)",
      adminPolicyEffective: false, eligibleForLiveUse: false,
      lastBlockerCode: "INDEPENDENTLY_REVIEWED_RETENTION_CLASS_COVERAGE_REQUIRED",
    });
  });
  it("reports reviewed complete policy coverage, not blanket launch approval", () => {
    const matrix = buildCapabilityMatrix({
      now: new Date("2026-11-20T12:00:00Z"),
      releaseSha: null, capabilities: [],
      paystack: { configured: false, active: false } as Parameters<typeof buildCapabilityMatrix>[0]["paystack"],
      acceptanceRecords: [], heartbeat: null,
      activePrivacyPolicyClasses: RETENTION_POLICY_OPTIONS.map(option => option.dataClass), env: {},
    });
    expect(matrix.find(row => row.key === "PRIVACY_AND_RETENTION")).toMatchObject({
      label: "Privacy & retention policy review (13/13 classes)",
      adminPolicyEffective: true, eligibleForLiveUse: false,
    });
  });
});
