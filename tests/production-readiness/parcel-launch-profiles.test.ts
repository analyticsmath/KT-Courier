import { describe, expect, it } from "vitest";
import {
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
