import { createHash } from "node:crypto";
import type { GovernedCommercialLaunchScopeState, GovernedCommerceControlState } from "@/lib/governance/commercial-scope";
import { classifyRuntimeEnvironment } from "./deployment-classification";
import { resolveCommerceSwitch, type EnvironmentRecord } from "./commerce-switch";
import { resolveCommercialLaunchProfile } from "./commercial-launch-profile";
import type { CommercialReleaseAuthorizationSnapshot } from "./commercial-release-authority";

// An owner may open ordinary digital orders without a demonstration purchase.
// This is deliberately separate from a signed release, COD, EFT and payouts.
export function digitalCheckoutConfig(env: EnvironmentRecord): string | null {
  const runtime = classifyRuntimeEnvironment(env);
  const profile = resolveCommercialLaunchProfile(env);
  if (!runtime.isValid || runtime.runtime !== "production" || profile === "INVALID" ||
      !resolveCommerceSwitch(env).globalRequested || env.PAYSTACK_TEMPORARY_SANDBOX_ENABLED === "true" ||
      env.PAYSTACK_MODE?.trim().toLowerCase() !== "live" || !env.PAYSTACK_SECRET_KEY?.trim().startsWith("sk_live_")) return null;
  // A normal code deployment or an unrelated email setting must not cancel
  // the owner's choice. A different payment account, site or scope must.
  return createHash("sha256").update(JSON.stringify([
    profile, env.PAYMENT_APP_ORIGIN?.trim(), env.NEXT_PUBLIC_APP_URL?.trim(),
    env.PAYSTACK_CREDENTIAL_VERSION?.trim(), env.PAYSTACK_SECRET_KEY.trim(),
  ])).digest("hex");
}

export function supportsDigitalScope(scope: GovernedCommercialLaunchScopeState, env: EnvironmentRecord): boolean {
  if (scope.readAvailable === false) return false;
  const profile = resolveCommercialLaunchProfile(env);
  if (profile === "CORE_PLATFORM") {
    // An initial proposal for optional programmes leaves the default core
    // services in effect. Do not approve that proposal or undo a revocation.
    const initialProposal = scope.status === "DRAFT_REQUESTED" && scope.version === 1;
    return scope.mode === "CORE_LAUNCH_V1" &&
      (scope.status === "DEFAULT_CORE_LAUNCH_V1" || initialProposal || scope.approved);
  }
  return profile !== "INVALID" && scope.approved && scope.mode === profile;
}

export function hasCurrentDigitalControl(control: GovernedCommerceControlState,
  scope: GovernedCommercialLaunchScopeState, env: EnvironmentRecord): boolean {
  return !control.paused && !!control.digitalCheckout && supportsDigitalScope(scope, env) &&
    control.digitalCheckout.scopeVersion === scope.version &&
    control.digitalCheckout.config === digitalCheckoutConfig(env);
}

export function supportsPersonalCod(scope: GovernedCommercialLaunchScopeState, env: EnvironmentRecord): boolean {
  return resolveCommercialLaunchProfile(env) === "CORE_PLATFORM" && supportsDigitalScope(scope, env) &&
    !scope.excludedCapabilities.includes("COD_DEPOSIT_AND_CASH");
}

export function personalCodPolicies(control: GovernedCommerceControlState, scope: GovernedCommercialLaunchScopeState, env: EnvironmentRecord) {
  return hasCurrentDigitalControl(control, scope, env) && supportsPersonalCod(scope, env)
    ? control.digitalCheckout?.personalCod?.policies ?? [] : [];
}

// Keep the server decision request-local. Neither a JSON payload nor an
// authorization error by itself constitutes permission to take a payment.
const decisions = new WeakMap<CommercialReleaseAuthorizationSnapshot, { config: string; until: number; personalCod: boolean }>();
export function bindDigitalCheckout(snapshot: CommercialReleaseAuthorizationSnapshot,
  control: GovernedCommerceControlState, scope: GovernedCommercialLaunchScopeState,
  env: EnvironmentRecord, now: Date): CommercialReleaseAuthorizationSnapshot {
  if (snapshot.reason !== "RELEASE_AUTHORIZATION_NOT_FOUND" || snapshot.revoked || snapshot.authorized ||
      !control.digitalCheckout || !hasCurrentDigitalControl(control, scope, env)) return snapshot;
  const decision = Object.freeze({
    ...snapshot,
    launchScopeVersion: scope.version,
    excludedCapabilities: [...scope.excludedCapabilities, "COD_DEPOSIT_AND_CASH", "PAYSTACK_EFT"],
  });
  // Marketplace reads excludedCapabilities. Keep cash excluded there even
  // when an owner has separately enabled only personal parcel deposits.
  decisions.set(decision, { personalCod: personalCodPolicies(control, scope, env).length > 0, config: control.digitalCheckout.config, until: now.getTime() + 30_000 });
  return decision;
}

export function hasPersonalCodDecision(snapshot: CommercialReleaseAuthorizationSnapshot | null | undefined): boolean {
  return !!snapshot && decisions.get(snapshot)?.personalCod === true;
}

export function isAdminDigitalCheckout(snapshot: CommercialReleaseAuthorizationSnapshot | null | undefined,
  source: EnvironmentRecord, now = new Date()): boolean {
  const decision = snapshot && decisions.get(snapshot);
  return !!decision && now.getTime() < decision.until && decision.config === digitalCheckoutConfig(source);
}
