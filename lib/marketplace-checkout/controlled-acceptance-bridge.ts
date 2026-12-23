import { prisma } from "@/lib/db/prisma";
import { resolveQaApprovalForCheckout } from "@/lib/qa-acceptance/access";
import {
  evaluateLiveCommerceActivation,
  resolveVerifiedCommercialReleaseAuthorization,
} from "@/lib/runtime/commercial-release-authority.server";
import type { CommercialReleaseAuthorizationSnapshot } from "@/lib/runtime/commercial-release-authority";
import { MarketplaceCheckoutError } from "@/lib/marketplace-checkout/errors";
import type { CartOwner } from "@/lib/marketplace-checkout/cart.service";
import {
  ControlledAcceptanceError,
  consumeControlledAcceptanceSlot,
  evaluateControlledAcceptanceAccess,
  toControlledAcceptanceCents,
} from "@/lib/payments/controlled-acceptance.service";

export type ResolvedMarketplaceApproval =
  | {
      approved?: true;
      qaAcceptanceApproved?: true;
      controlledAcceptanceApproved?: true;
      existingPaidLiabilityApproved?: true;
      releaseAuthorization?: CommercialReleaseAuthorizationSnapshot | null;
    }
  | undefined;

export async function resolveMarketplaceOperationApproval(input: {
  reference: string;
  owner: CartOwner;
  testApproval?: ResolvedMarketplaceApproval;
  consumeControlledSlot?: boolean;
  operationId?: string;
}): Promise<ResolvedMarketplaceApproval> {
  if (input.testApproval) return input.testApproval;

  const qaApproval = await resolveQaApprovalForCheckout(input.reference, input.owner);
  if (qaApproval) return qaApproval;

  const activation = await evaluateLiveCommerceActivation(process.env);
  if (activation.localValidationBypassActive) return undefined;
  if (activation.globalRequested && activation.runtime === "production" && activation.publicCheckoutExposed) {
    const releaseAuthorization = await resolveVerifiedCommercialReleaseAuthorization().catch(() => null);
    return releaseAuthorization ? { releaseAuthorization } : undefined;
  }

  if (input.owner.type !== "CUSTOMER") return undefined;

  type CheckoutLookupDelegate = {
    findFirst?: (args: unknown) => Promise<{
      id: string;
      publicReference: string;
      customerUserId: string | null;
      grandTotal: unknown;
      isQaAcceptance?: boolean;
      storeGroups?: Array<{ storeId: string }>;
    } | null>;
  };

  const checkoutDelegate = (prisma as unknown as { marketplaceCheckout?: CheckoutLookupDelegate })
    .marketplaceCheckout;
  if (typeof checkoutDelegate?.findFirst !== "function") {
    return undefined;
  }

  const checkout = await checkoutDelegate
    .findFirst({
      where: {
        publicReference: input.reference,
        customerUserId: input.owner.userId,
      },
      select: {
        id: true,
        publicReference: true,
        customerUserId: true,
        grandTotal: true,
        isQaAcceptance: true,
        storeGroups: { select: { storeId: true } },
      },
    })
    .catch(() => null);

  if (!checkout || checkout.isQaAcceptance || checkout.customerUserId !== input.owner.userId) {
    return undefined;
  }
  const storeIds = (checkout.storeGroups ?? []).map((g) => g.storeId).filter(Boolean);
  if (storeIds.length === 0) return undefined;

  const amountCents = toControlledAcceptanceCents(checkout.grandTotal);
  if (input.consumeControlledSlot) {
    if (amountCents <= 0) return undefined;
    try {
      await consumeControlledAcceptanceSlot({
        userId: input.owner.userId,
        storeIds,
        amountCents,
        kind: "MARKETPLACE_CHECKOUT",
        subjectId: checkout.id,
        reference: checkout.publicReference,
        operationId: input.operationId ?? `mchk:${checkout.id}`,
      });
      return { controlledAcceptanceApproved: true };
    } catch (error) {
      if (error instanceof ControlledAcceptanceError) {
        throw new MarketplaceCheckoutError("PRODUCTION_LOCKED", error.message);
      }
      throw error;
    }
  }

  const access = await evaluateControlledAcceptanceAccess({
    userId: input.owner.userId,
    storeIds,
    amountCents: amountCents > 0 ? amountCents : undefined,
    subject: { kind: "MARKETPLACE_CHECKOUT", subjectId: checkout.id },
  });
  return access.eligible && access.alreadyConsumedSubject
    ? { controlledAcceptanceApproved: true }
    : undefined;
}
