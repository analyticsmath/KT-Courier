import { hasCurrentDigitalControl, personalCodPolicies } from "./digital-checkout";
import { isScopedDigitalProfile } from "@/services/release-authority/src/launch-profiles.mjs";
import { GOVERNED_COMMERCE_CONTROL_KEY, GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY, readGovernedCommerceControlState, readGovernedCommercialLaunchScope, readOptionalModuleActivation } from "@/lib/governance/commercial-scope";
import type { ActivationDbClient } from "@/lib/governance/module-activation";
import type { Prisma } from "@prisma/client";
import { classifyRuntimeEnvironment } from "@/lib/runtime/deployment-classification";
import { isCommercialOperationIncluded, resolveCommercialLaunchProfile, type CommercialOperation } from "@/lib/runtime/commercial-launch-profile";
import type { EnvironmentRecord } from "@/lib/runtime/commerce-switch";

import { CONTROLLED_ACCEPTANCE_SETTING_KEY, evaluateControlledAcceptanceAccess } from "@/lib/payments/controlled-acceptance.service";

export type NewCommerceAdmissionContext = Readonly<{
  launchScopeVersion?: number | null;
  controlledSubject?: Readonly<{
    userId: string;
    kind: "COURIER_ORDER" | "MARKETPLACE_CHECKOUT";
    subjectId: string;
    amountCents: number;
    storeIds?: readonly string[];
  }>;
}>;

type AdmissionDb = ActivationDbClient & Partial<Pick<Prisma.TransactionClient, "$executeRaw">>;

/** Checks fresh admission only. Receipts, refunds and funded recovery never use this gate. */
export async function newCommerceAdmissionBlockReason(
  operation: CommercialOperation,
  options: Readonly<{
    db: AdmissionDb;
    env?: EnvironmentRecord;
    isQaAcceptance?: boolean;
    expectedScopeVersion?: number | null;
    marketplaceChannel?: "EFT" | "COD";
    personalParcel?: { stage: "booking" } | { stage: "funding"; pricingSnapshot: unknown; transaction: Prisma.TransactionClient };
    admission?: NewCommerceAdmissionContext;
  }>,
): Promise<string | null> {
  if (operation === "FUNDED_LIABILITY_RECOVERY" || options.isQaAcceptance === true) return null;
  const env = options.env ?? process.env;
  if (!isCommercialOperationIncluded(operation, env)) return "COMMERCIAL_OPERATION_OUTSIDE_RELEASE_SCOPE";
  const classification = classifyRuntimeEnvironment(env);
  if (!classification.isValid) return "RUNTIME_CLASSIFICATION_INVALID";
  if (classification.runtime !== "production") return null;
  // Controlled reservations take the window lock before the emergency-control
  // lock. Keep the same order when funding an already reserved bounded subject.
  const controlled = options.admission?.controlledSubject;
  let controlledApproved = false;
  if (controlled) {
    if (typeof options.db.$executeRaw === "function") {
      await options.db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${CONTROLLED_ACCEPTANCE_SETTING_KEY}))`;
      await options.db.$executeRaw`SELECT "key" FROM "SystemSetting" WHERE "key" = ${CONTROLLED_ACCEPTANCE_SETTING_KEY} FOR UPDATE`;
    }
    const access = await evaluateControlledAcceptanceAccess({
      userId: controlled.userId,
      subject: { kind: controlled.kind, subjectId: controlled.subjectId },
      amountCents: controlled.amountCents,
      storeIds: controlled.storeIds,
    }, { db: options.db as never, env });
    if (!access.eligible || !access.alreadyConsumedSubject) return access.reason;
    controlledApproved = true;
  }
  if (typeof options.db.$executeRaw === "function") {
    await options.db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${GOVERNED_COMMERCE_CONTROL_KEY}))`;
    await options.db.$executeRaw`SELECT "key" FROM "SystemSetting" WHERE "key" = ${GOVERNED_COMMERCE_CONTROL_KEY} FOR UPDATE`;
  }
  const control = await readGovernedCommerceControlState({ db: options.db });
  if (control.paused) return "COMMERCIAL_ACTIVATION_PAUSED";
  const profile = resolveCommercialLaunchProfile(env);
  // CORE_PLATFORM must also re-read the scope. An operator can request a
  // narrower digital launch after the request's operating lease was verified.
  // Preserve the same lock order for both profiles and for controlled access.
  if (typeof options.db.$executeRaw === "function") {
    await options.db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY}))`;
    // A Serializable transaction may already have read payment/order rows.
    // Locking the existing approval row forces an obsolete snapshot to abort
    // and retry; an advisory lock alone would not refresh that snapshot.
    await options.db.$executeRaw`SELECT "key" FROM "SystemSetting" WHERE "key" = ${GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY} FOR UPDATE`;
  }
  const scope = await readGovernedCommercialLaunchScope({ db: options.db });
  if (scope.readAvailable === false) return "RELEASE_AUTHORIZATION_SCOPE_UNAVAILABLE";
  const requestedScope = options.admission?.launchScopeVersion ?? options.expectedScopeVersion;
  if (control.digitalCheckout && requestedScope === control.digitalCheckout.scopeVersion &&
      requestedScope !== scope.version) return "RELEASE_AUTHORIZATION_SCOPE_MISMATCH";
  if (control.digitalCheckout && scope.version === control.digitalCheckout.scopeVersion) {
    if (!hasCurrentDigitalControl(control, scope, env)) return "DIGITAL_CONFIG_CHANGED";
    if (operation === "COD") {
      const policies = personalCodPolicies(control, scope, env);
      const parcel = options.personalParcel;
      if (!policies.length || !parcel || options.marketplaceChannel || controlledApproved)
        return "COMMERCIAL_OPERATION_OUTSIDE_RELEASE_SCOPE";
      // Booking resolves the exact policy below this lock. At payment, bind
      // the saved split to the same still-effective, independently reviewed version.
      if (parcel.stage === "funding") {
        const saved = (parcel.pricingSnapshot as { paymentPolicy?: { mode?: string; id?: string; version?: number } } | null)?.paymentPolicy;
        if (saved?.mode !== "DEPOSIT_PLUS_COD" || !saved.id || !Number.isInteger(saved.version))
          return "COD_POLICY_INELIGIBLE";
        const key = saved.id + ":" + saved.version;
        if (!policies.includes(key)) return "COD_POLICY_INELIGIBLE";
        const { currentHalfDepositPolicies } = await import("@/lib/production-readiness/parcel-cod.server");
        if (!(await currentHalfDepositPolicies(parcel.transaction, new Date())).includes(key))
          return "COD_POLICY_INELIGIBLE";
      }
    }
    if (options.marketplaceChannel || operation === "PARCEL_EFT_CHECKOUT" ||
        operation === "ADVERTISING_CHECKOUT") return "COMMERCIAL_OPERATION_OUTSIDE_RELEASE_SCOPE";
  }
  if (operation === "ADVERTISING_CHECKOUT") {
    if (!scope.approved || scope.excludedCapabilities.includes("ADVERTISING")) return "ADVERTISING_OUTSIDE_RELEASE_SCOPE";
    const expectedVersion = options.admission?.launchScopeVersion ?? options.expectedScopeVersion;
    if (expectedVersion !== scope.version) return "RELEASE_AUTHORIZATION_SCOPE_MISMATCH";
    const activation = await readOptionalModuleActivation("ADVERTISING", { db: options.db, env });
    if (!activation.active) return activation.blockerCode ?? "ADVERTISING_MODULE_NOT_ACTIVE";
  }
  if (profile === "CORE_PLATFORM" && isScopedDigitalProfile(scope.mode)) {
    return "RELEASE_AUTHORIZATION_SCOPE_MISMATCH";
  }
  if (isScopedDigitalProfile(profile)) {
    if (!scope.approved || scope.mode !== profile) {
      return "RELEASE_AUTHORIZATION_SCOPE_APPROVAL_REQUIRED";
    }
    const expectedVersion = options.admission?.launchScopeVersion ?? options.expectedScopeVersion;
    if (!controlledApproved && (!Number.isSafeInteger(expectedVersion) || (expectedVersion ?? 0) < 1 || expectedVersion !== scope.version)) {
      return "RELEASE_AUTHORIZATION_SCOPE_MISMATCH";
    }
  }
  return null;
}
