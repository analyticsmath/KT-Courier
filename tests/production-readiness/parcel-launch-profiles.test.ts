import { describe, expect, it } from "vitest";
import {
  MARKETPLACE_DIGITAL_PROFILE, MARKETPLACE_DIGITAL_MANDATORY_CHECKS, MARKETPLACE_DIGITAL_EXCLUDED_CAPABILITIES, MARKETPLACE_DIGITAL_ALLOWED_OPERATIONS,
  CORE_REQUIRED_LAUNCH_SCOPE,
  CORE_OPTIONAL_CAPABILITIES,
  PARCEL_DIGITAL_PROFILE,
  PARCEL_DIGITAL_MANDATORY_CHECKS,
  PARCEL_DIGITAL_EXCLUDED_CAPABILITIES,
  PARCEL_DIGITAL_ALLOWED_OPERATIONS,
  resolveLaunchProfile,
} from "@/services/release-authority/src/launch-profiles.mjs";

function parcel() {
  return {
    version: 3,
    scope: [...PARCEL_DIGITAL_MANDATORY_CHECKS] as string[],
    excludedCapabilities: [...PARCEL_DIGITAL_EXCLUDED_CAPABILITIES] as string[],
    policies: {
      commission: "driver_commission:3",
      retention: "data_retention:2",
      launch_scope: "commercial_launch_scope:7",
    } as Record<string, string>,
  };
}

describe("explicit signed parcel launch profile", () => {
  it("permits only card, wallet and funded-liability recovery under the exact versioned scope", () => {
    expect(resolveLaunchProfile(parcel())).toEqual({
      launchProfile: PARCEL_DIGITAL_PROFILE,
      launchScopeVersion: 7,
      allowedOperations: PARCEL_DIGITAL_ALLOWED_OPERATIONS,
    });
    expect(PARCEL_DIGITAL_ALLOWED_OPERATIONS).not.toContain("STORE_CHECKOUT");
    expect(PARCEL_DIGITAL_ALLOWED_OPERATIONS).not.toContain("COD_DEPOSIT_AND_CASH");
  });

  it("keeps an absent sentinel on the complete core contract", () => {
    expect(resolveLaunchProfile({
      version: 3,
      scope: CORE_REQUIRED_LAUNCH_SCOPE,
      excludedCapabilities: CORE_OPTIONAL_CAPABILITIES,
      policies: { cod: "cod:1", commission: "commission:1", retention: "retention:1" },
    })).toEqual({ launchProfile: "CORE_PLATFORM", launchScopeVersion: null, allowedOperations: null });
    const missingSentinel = parcel();
    missingSentinel.scope = missingSentinel.scope.filter(key => key !== "parcel_digital_v1");
    expect(() => resolveLaunchProfile(missingSentinel)).toThrow();
  });

  it("preserves an explicitly approved core-compatible expanded scope version", () => {
    const expanded = { version: 3, scope: CORE_REQUIRED_LAUNCH_SCOPE, excludedCapabilities: [],
      policies: { cod: "cod:1", commission: "commission:1", retention: "retention:1", launch_scope: "commercial_launch_scope:42" } };
    expect(resolveLaunchProfile(expanded)).toEqual({ launchProfile: "CORE_PLATFORM", launchScopeVersion: 42, allowedOperations: null });
    for (const reference of ["commercial_launch_scope:0", "commercial_launch_scope:01", "unbound", "commercial_launch_scope:99999999999999999999999"]) {
      expect(() => resolveLaunchProfile({ ...expanded, policies: { ...expanded.policies, launch_scope: reference } })).toThrow();
    }
  });

  it("requires every parcel check and never accepts a hybrid core/COD scope", () => {
    for (const key of PARCEL_DIGITAL_MANDATORY_CHECKS) {
      const input = parcel();
      input.scope = input.scope.filter(value => value !== key);
      expect(() => resolveLaunchProfile(input), key).toThrow();
    }
    for (const extra of ["cod", "store_operational_policy", "parcel_digital_v2", "checkout"]) {
      const input = parcel();
      input.scope.push(extra);
      expect(() => resolveLaunchProfile(input), extra).toThrow();
    }
  });

  it("requires all ten closed capabilities without accepting duplicates or extra exclusions", () => {
    for (const capability of PARCEL_DIGITAL_EXCLUDED_CAPABILITIES) {
      const input = parcel();
      input.excludedCapabilities = input.excludedCapabilities.filter(value => value !== capability);
      expect(() => resolveLaunchProfile(input), capability).toThrow();
    }
    for (const extra of ["DRIVER_EARNINGS", "STORE_CHECKOUT"]) {
      const input = parcel();
      input.excludedCapabilities.push(extra);
      expect(() => resolveLaunchProfile(input), extra).toThrow();
    }
  });

  it.each(["commission", "retention", "launch_scope"])("does not waive the %s policy", key => {
    const input = parcel();
    delete input.policies[key];
    expect(() => resolveLaunchProfile(input)).toThrow();
  });

  it.each([
    "commercial_launch_scope:0", "commercial_launch_scope:-1", "commercial_launch_scope:01",
    "commercial_launch_scope:1.0", "commercial_launch_scope:9007199254740992", "unreviewed:7",
  ])("rejects noncanonical governance reference %s", reference => {
    const input = parcel();
    input.policies.launch_scope = reference;
    expect(() => resolveLaunchProfile(input)).toThrow();
  });

  it("never interprets a legacy v2 envelope as parcel-only authority", () => {
    const input = parcel();
    input.version = 2;
    expect(() => resolveLaunchProfile(input)).toThrow();
  });
});

describe("combined digital marketplace launch profile", () => {
  function combined() {
    return { version: 3, scope: [...MARKETPLACE_DIGITAL_MANDATORY_CHECKS] as string[],
      excludedCapabilities: [...MARKETPLACE_DIGITAL_EXCLUDED_CAPABILITIES] as string[],
      policies: { ...parcel().policies, store_operational_policy: "store_operational_policy:4" } as Record<string, string> };
  }
  it("includes both digital services without enabling COD, EFT or external transfers", () => {
    expect(resolveLaunchProfile(combined())).toEqual({ launchProfile: MARKETPLACE_DIGITAL_PROFILE, launchScopeVersion: 7, allowedOperations: MARKETPLACE_DIGITAL_ALLOWED_OPERATIONS });
    expect(MARKETPLACE_DIGITAL_ALLOWED_OPERATIONS).toContain("MARKETPLACE_CHECKOUT");
    expect(MARKETPLACE_DIGITAL_ALLOWED_OPERATIONS).not.toContain("COD");
    expect(MARKETPLACE_DIGITAL_ALLOWED_OPERATIONS).not.toContain("PARCEL_EFT_CHECKOUT");
    expect(MARKETPLACE_DIGITAL_EXCLUDED_CAPABILITIES).not.toContain("STORE_CHECKOUT");
    expect(MARKETPLACE_DIGITAL_EXCLUDED_CAPABILITIES).not.toContain("STORE_GO_LIVE_CERTIFICATION");
  });
  it("rejects omitted store policy, incomplete checks, mismatched exclusions and mixed sentinels", () => {
    for (const key of MARKETPLACE_DIGITAL_MANDATORY_CHECKS) {
      const input = combined(); input.scope = input.scope.filter(value => value !== key);
      expect(() => resolveLaunchProfile(input), key).toThrow();
    }
    const missing = combined(); delete missing.policies.store_operational_policy;
    expect(() => resolveLaunchProfile(missing)).toThrow();
    const hybrid = combined(); hybrid.scope.push("parcel_digital_v1");
    expect(() => resolveLaunchProfile(hybrid)).toThrow();
    const wrong = combined(); wrong.excludedCapabilities.push("STORE_CHECKOUT");
    expect(() => resolveLaunchProfile(wrong)).toThrow();
  });
});
