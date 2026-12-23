import type { Prisma } from "@prisma/client";
import type { ResolvedMarketplaceApproval } from "./controlled-acceptance-bridge";
import { isActualProductionInstance } from "@/lib/promotions/production-lock";
import { isCommercialOperationIncluded, resolveCommercialLaunchProfile } from "@/lib/runtime/commercial-launch-profile";
import { newCommerceAdmissionBlockReason, type NewCommerceAdmissionContext } from "@/lib/runtime/new-commerce-admission.server";
import { toControlledAcceptanceCents } from "@/lib/payments/controlled-acceptance.service";

export type MarketplaceAdmissionEvidence = Readonly<{
  id: string;
  isQaAcceptance: boolean;
  customerUserId: string | null;
  grandTotal: Prisma.Decimal;
  cashRequired: Prisma.Decimal;
  storeGroups: readonly { storeId: string }[];
}>;

export function marketplaceAdmissionContext(approval: ResolvedMarketplaceApproval, checkout: { id: string; customerUserId: string | null; grandTotal: unknown }): NewCommerceAdmissionContext {
  return {
    launchScopeVersion: approval?.releaseAuthorization?.launchScopeVersion,
    controlledSubject: approval?.controlledAcceptanceApproved && checkout.customerUserId ? {
      kind: "MARKETPLACE_CHECKOUT", subjectId: checkout.id, userId: checkout.customerUserId,
      amountCents: toControlledAcceptanceCents(checkout.grandTotal),
    } : undefined,
  };
}

/** Fresh inventory/financial intent only; never gate replay or funded recovery. */
export async function marketplaceFreshAdmissionReason(
  tx: Prisma.TransactionClient,
  checkout: MarketplaceAdmissionEvidence,
  context: NewCommerceAdmissionContext | undefined,
  channel?: string,
): Promise<string | null> {
  if (checkout.isQaAcceptance) return null;
  if (checkout.cashRequired.gt(0) && !isCommercialOperationIncluded("COD")) return "COD_OUTSIDE_RELEASE_SCOPE";
  if (channel === "EFT" && !isCommercialOperationIncluded("PARCEL_EFT_CHECKOUT")) return "EFT_OUTSIDE_RELEASE_SCOPE";
  if (!isActualProductionInstance() && resolveCommercialLaunchProfile() === "CORE_PLATFORM") return null;
  const controlled = context?.controlledSubject;
  return newCommerceAdmissionBlockReason("MARKETPLACE_CHECKOUT", {
    db: tx,
    marketplaceChannel: checkout.cashRequired.gt(0) ? "COD" : channel === "EFT" ? "EFT" : undefined,
    admission: {
      launchScopeVersion: context?.launchScopeVersion,
      controlledSubject: controlled && checkout.customerUserId === controlled.userId && checkout.id === controlled.subjectId ? {
        userId: checkout.customerUserId, kind: "MARKETPLACE_CHECKOUT", subjectId: checkout.id,
        amountCents: toControlledAcceptanceCents(checkout.grandTotal),
        storeIds: checkout.storeGroups.map(group => group.storeId),
      } : undefined,
    },
  });
}
