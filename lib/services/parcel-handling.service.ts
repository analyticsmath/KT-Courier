import { isDisposableBrowserValidationAllowed, isSafeLocalTestDatabaseUrl } from "@/lib/testing/safe-postgres-validator";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { PricingError } from "@/lib/pricing/errors";
import { PARCEL_HANDLING_POLICY_KEY, parcelClassifications, type ParcelHandlingDeclaration, type ParcelHandlingPolicy } from "@/lib/commercial/parcel-handling-contract";
import { assertPackageDeclarationCompliesWithPolicy, ShippingObligationError } from "@/lib/services/shipping-obligations.service";
import { phase5Reference, safeOperationalText } from "@/lib/operations/phase5-repository";

/** Legacy payment-only synthetic fixtures are not commercial bookings. Never
 * bypass mandatory handling in any connected or production environment. */
export function allowSyntheticParcelPolicyFixture(env = process.env) {
  return isDisposableBrowserValidationAllowed(env) ||
    (env.NODE_ENV === "test" && env.KT_ALLOW_ISOLATED_POSTGRES_TESTS === "1" &&
     env.KT_NETWORK_DISABLED === "true" && isSafeLocalTestDatabaseUrl(env.DATABASE_URL));
}
export async function effectiveParcelHandlingPolicy(database: Pick<typeof prisma, "shippingPackagePolicyVersion"> = prisma, at = new Date()) {
  return database.shippingPackagePolicyVersion.findFirst({
    where: { stableKey: PARCEL_HANDLING_POLICY_KEY, status: "ACTIVE", effectiveFrom: { lte: at }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: at } }] },
    orderBy: { versionNumber: "desc" },
  });
}
export function publicParcelHandlingPolicy(policy: NonNullable<Awaited<ReturnType<typeof effectiveParcelHandlingPolicy>>>): ParcelHandlingPolicy {
  const packaging = policy.packagingRequirements;
  return {
    versionNumber: policy.versionNumber,
    allowedClassifications: parcelClassifications(packaging),
    prohibitedClassifications: Array.isArray(policy.prohibitedClassifications) ? policy.prohibitedClassifications.filter((x): x is string => typeof x === "string") : [],
    fragileHandlingRequired: policy.fragileHandlingRequired,
    highValueDeclarationRequired: policy.highValueDeclarationRequired,
    declaredValueMinimum: policy.declaredValueMinimum?.toString() ?? null,
    declaredValueMaximum: policy.declaredValueMaximum?.toString() ?? null,
    insuranceMode: policy.insuranceMode,
    insuranceCoverageLimit: policy.insuranceCoverageLimit?.toString() ?? null,
    packagingInstructions: packaging && typeof packaging === "object" && !Array.isArray(packaging) && typeof packaging.instructions === "string" ? packaging.instructions : null,
  };
}
export async function prepareParcelHandlingDeclaration(
  tx: Prisma.TransactionClient, input: ParcelHandlingDeclaration | undefined, at?: Date,
) {
  // The same transaction pins the current effective policy and creates the
  // immutable declaration with the booking. No caller-selected weaker policy.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${"shipping-package-policy:" + PARCEL_HANDLING_POLICY_KEY}))`;
  const acceptedAt = at ?? new Date();
  const policy = await effectiveParcelHandlingPolicy(tx, acceptedAt);
  if (!policy && !input && allowSyntheticParcelPolicyFixture()) return null;
  if (!policy || !parcelClassifications(policy.packagingRequirements).length) throw new PricingError("PARCEL_HANDLING_POLICY_UNAVAILABLE", "Parcel booking requires an approved package handling policy and permitted categories. Please contact operations.", 503);
  if (!policy || !input || input.policyVersion !== policy.versionNumber) throw new PricingError("PARCEL_HANDLING_POLICY_CHANGED", "Review the current package handling rules before booking. Refresh the page and complete the declaration.", 409);
  const classification = safeOperationalText(input.classification, 80);
  if (classification.length < 2) throw new PricingError("PACKAGE_CLASSIFICATION_REQUIRED", "Declare the package contents.", 422);
  let amount: Prisma.Decimal | null;
  try {
    amount = assertPackageDeclarationCompliesWithPolicy(policy, { ...input, classification });
    if (!parcelClassifications(policy.packagingRequirements).some(c => c.id === classification)) throw new ShippingObligationError("PACKAGE_CLASSIFICATION_REVIEW_REQUIRED");
    if (input.insuranceRequested && policy.insuranceMode === "CLIENT_VALUE_REQUIRED" && (!amount || amount.lte(0))) throw new ShippingObligationError("PACKAGE_DECLARED_VALUE_REQUIRED");
  } catch (error) {
    if (error instanceof ShippingObligationError) {
      const reasons: Record<string, string> = {
        PACKAGE_CLASSIFICATION_REVIEW_REQUIRED: "Choose an approved contents category. If none applies or you are unsure, contact operations before booking.",
        PACKAGE_CLASSIFICATION_PROHIBITED: "This contents classification is prohibited by the current parcel policy. Contact support before attempting to send it.",
        PACKAGE_PACKAGING_CONFIRMATION_REQUIRED: "Confirm that the parcel is securely packaged according to the current rules.",
        PACKAGE_DECLARED_VALUE_REQUIRED: "Enter a positive declared value for this parcel or insurance request.",
        PACKAGE_DECLARED_VALUE_BELOW_POLICY: "The declared value is below the minimum for this service.",
        PACKAGE_DECLARED_VALUE_ABOVE_POLICY: "The declared value exceeds the maximum for this service. Contact support before booking.",
        PACKAGE_INSURANCE_UNAVAILABLE: "Insurance is unavailable under this policy. Remove the request or contact support.",
      };
      throw new PricingError(error.code, reasons[error.code] ?? "Review the package declaration or contact support before booking.", 422);
    }
    throw error;
  }
  return {
    policyVersionId: policy.id, declaredValue: amount, currency: amount ? "ZAR" : null, classification,
    fragile: input.fragile, highValue: input.highValue, packagingConfirmed: true,
    insuranceRequested: input.insuranceRequested,
    policySnapshot: { ...publicParcelHandlingPolicy(policy), stableKey: policy.stableKey, versionNumber: policy.versionNumber, claimsEvidenceRequired: policy.claimsEvidenceRequired, acceptedAt: acceptedAt.toISOString() },
  };
}
export async function persistParcelHandlingDeclaration(
  tx: Prisma.TransactionClient, data: NonNullable<Awaited<ReturnType<typeof prepareParcelHandlingDeclaration>>>, orderId: string, actorUserId: string,
) {
  return tx.shipmentPackagePolicyDeclaration.create({
    data: { ...data, publicReference: phase5Reference("PKG"), orderId, acceptedByUserId: actorUserId, operationId: "PKGOP-BOOK-" + orderId.toUpperCase() },
  });
}
