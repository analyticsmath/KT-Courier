import { describe, expect, it, vi } from "vitest";
import { classifyStoreCommissionReadiness, getStoreCommissionReadiness } from "@/lib/admin/store-commission-readiness";

const now = new Date("2026-10-24T12:00:00.000Z");
const active = {
  id: "policy-1", publicReference: "CP-STORE-V1", versionNumber: 1,
  status: "ACTIVE", approvedAt: new Date("2026-10-20"), effectiveFrom: new Date("2026-10-21"),
  effectiveUntil: null, subjectType: "MARKETPLACE_STORE_ORDER", scopeKey: "STORE:store-123", currency: "ZAR", basisType: "ORDER_SUBTOTAL",
  calculationVersion: "v1", createdByUserId: "maker", approvedByUserId: "checker",
  rules: [{ id: "rule", beneficiaryType: "PLATFORM", allocationType: "PLATFORM_COMMISSION_REVENUE", calculationMethod: "PERCENTAGE_BPS", rateBasisPoints: 800 }],
};

describe("marketplace store settlement readiness", () => {
  it("shows a missing plan as a commercial onboarding requirement rather than allowing checkout", () => {
    expect(classifyStoreCommissionReadiness([], null, now)).toMatchObject({ status: "MISSING", ready: false });
  });
  it("an approved draft is not sufficient until ACTIVATED", () => {
    expect(classifyStoreCommissionReadiness([{ ...active, status: "APPROVED" }], null, now))
      .toMatchObject({ status: "APPROVED_NOT_ACTIVE", ready: false, planId: "policy-1" });
  });
  it("detects inactive expired or future plans", () => {
    expect(classifyStoreCommissionReadiness([{ ...active, effectiveUntil: new Date("2026-10-22") }], null, now))
      .toMatchObject({ status: "OUTSIDE_EFFECTIVE_PERIOD", ready: false });
    expect(classifyStoreCommissionReadiness([{ ...active, effectiveFrom: new Date("2026-11-01") }], null, now))
      .toMatchObject({ status: "OUTSIDE_EFFECTIVE_PERIOD", ready: false });
  });
  it("allows only independently approved active store plans with rules", () => {
    expect(classifyStoreCommissionReadiness([active], null, now)).toMatchObject({ status: "READY", ready: true });
    expect(classifyStoreCommissionReadiness([{ ...active, approvedAt: null }], null, now).ready).toBe(false);
    expect(classifyStoreCommissionReadiness([{ ...active, rules: [] }], null, now).ready).toBe(false);
    expect(classifyStoreCommissionReadiness([{ ...active, approvedByUserId: "maker" }], null, now).ready).toBe(false);
    expect(classifyStoreCommissionReadiness([{ ...active, rules: [{ ...active.rules[0], rateBasisPoints: 1500 }] }], null, now).ready).toBe(false);
    expect(classifyStoreCommissionReadiness([active, { ...active, id: "p2", versionNumber: 2 }], null, now)).toMatchObject({ status: "AMBIGUOUS", ready: false });
  });
  it("prevents a subscribed store from silently receiving a different plan", () => {
    expect(classifyStoreCommissionReadiness([active], { planReference: "CP-OTHER", planVersion: 1 }, now))
      .toMatchObject({ status: "ENTITLEMENT_MISMATCH", ready: false });
    expect(classifyStoreCommissionReadiness([active], { planReference: "CP-STORE-V1", planVersion: 1 }, now))
      .toMatchObject({ status: "READY", ready: true });
    expect(classifyStoreCommissionReadiness([active], { planReference: null, planVersion: null }, now))
      .toMatchObject({ status: "ENTITLEMENT_MISMATCH", ready: false });
  });
  it("selects the independently approved agreement and not a newer self-approved legacy version", () => {
    const invalidNewer = { ...active, id: "self-approved", publicReference: "CP-STORE-V2", versionNumber: 2, approvedByUserId: "maker" };
    expect(classifyStoreCommissionReadiness([invalidNewer, active], null, now))
      .toMatchObject({ ready: true, planId: "policy-1", planReference: "CP-STORE-V1" });
  });
  it("reads only the specific store scope, never a global commission as fallback", async () => {
    const database = {
      commissionPlan: { findMany: vi.fn().mockResolvedValue([active]) },
      subscriptionEntitlementGrant: { findFirst: vi.fn().mockResolvedValue(null) },
    };
    const result = await getStoreCommissionReadiness("store-123", database as never, now);
    expect(result.ready).toBe(true);
    expect(database.commissionPlan.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { subjectType: "MARKETPLACE_STORE_ORDER", scopeKey: "STORE:store-123", currency: "ZAR" },
    }));
  });
});

it("flags a store plan whose period ended while still awaiting independent review", () => {
  const elapsed = { ...active, status: "UNDER_REVIEW", effectiveUntil: now, approvedAt: null, approvedByUserId: null };
  expect(classifyStoreCommissionReadiness([elapsed], null, now)).toMatchObject({
    status: "OUTSIDE_EFFECTIVE_PERIOD", ready: false, planId: elapsed.id,
  });
  expect(classifyStoreCommissionReadiness([elapsed, { ...active, id: "valid", versionNumber: 2 }], null, now))
    .toMatchObject({ ready: true, planId: "valid" });
});

it("opens an actionable replacement ahead of the expired active plan", () => {
  const expired = { ...active, effectiveUntil: now };
  for (const status of ["DRAFT", "UNDER_REVIEW", "APPROVED"]) {
    const replacement = { ...active, id: "replacement", versionNumber: 2, status };
    expect(classifyStoreCommissionReadiness([expired, replacement], null, now))
      .toMatchObject({ planId: "replacement", ready: false, status: status === "APPROVED" ? "APPROVED_NOT_ACTIVE" : "NOT_APPROVED" });
    expect(classifyStoreCommissionReadiness([replacement, active], null, now))
      .toMatchObject({ planId: active.id, ready: true });
  }
  for (const status of ["REJECTED", "RETIRED"]) {
    expect(classifyStoreCommissionReadiness([{ ...active, status }], null, now))
      .toMatchObject({ ready: false, status: "MISSING", planId: null });
  }
});
