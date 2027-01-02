import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { PlatformError } from "@/lib/client-platform/contracts";
import { getStoreDetail, setStoreStatus } from "@/lib/services/admin-stores.service";
import { reviewStoreSellerIdentity, getStoreSellerIdentityState } from "@/lib/services/store-seller-identity.service";
import { accountApprovalBlockers, accountRemedies } from "./store-account-readiness";
import { assertStoreOwnerReviewSnapshot, type StoreOwnerReviewSnapshot } from "./store-owner-review-snapshot";
import {
  approveStoreCheckoutCertification, evaluateStoreCheckoutCapabilityPreflight,
  prepareStoreCheckoutCertificationFromPreflight, requireCurrentStoreCheckoutCertification,
  StoreCertificationError, type CheckoutCapabilityPreflightOptions,
} from "./store-checkout-certification.service";
import { evaluateLiveCommerceActivation } from "@/lib/runtime/commercial-release-authority.server";
import { readPublicStoreIds } from "@/lib/storefront/sql-store-publication";
import { ListingRefreshError, refreshPublishedOfferInTx } from "./store-listing-refresh";
import { rebuildStorefrontStoreDocument } from "@/lib/services/storefront-store.service";
import { StoreSellerIdentityReviewSchema } from "@/lib/validation/store-seller-identity";

export const StoreOwnerGoLiveSchema = z.object({
  expected: z.object({
    ownerId: z.string().min(1).nullable(),
    storeRevision: z.number().int().positive(),
    globalRevision: z.number().int().positive(),
    status: z.enum(["PENDING", "ACTIVE"]),
    updatedAt: z.string().datetime(),
  }).strict(),
  reason: z.string().trim().min(12).max(240).refine(value => !/[<>\u0000-\u001f]/.test(value)),
  confirmReview: z.literal(true),
  sellerReview: StoreSellerIdentityReviewSchema.extend({ action: z.literal("APPROVE") }).optional(),
}).strict();

export type StoreOwnerGoLiveCommand = z.infer<typeof StoreOwnerGoLiveSchema>;

export type StoreOwnerGoLiveResult = {
  state: "LIVE" | "NOT_READY" | "PAYMENTS_UNAVAILABLE";
  completed: string[];
  blockers: string[];
  blockerCodes?: string[];
  coverageRegion: string | null;
  publiclyVisible: boolean | null;
};

/** This command never invents seller evidence, prices, coverage or stock.
 * Each underlying approval is durable, audited, and bound to reviewed revisions.
 * A failed later technical check leaves prior legitimate reviews intact, not a
 * falsely published store. A new click after refreshing resumes the workflow. */
export async function approveStoreAndGoLive(
  storeId: string, actorId: string, raw: StoreOwnerGoLiveCommand,
  options?: CheckoutCapabilityPreflightOptions,
): Promise<StoreOwnerGoLiveResult> {
  const command = StoreOwnerGoLiveSchema.parse(raw);
  let snapshot: StoreOwnerReviewSnapshot = command.expected;
  await assertStoreOwnerReviewSnapshot(prisma, storeId, actorId, snapshot, false);
  const completed: string[] = [];
  const result: StoreOwnerGoLiveResult = {
    state: "NOT_READY", completed, blockers: [], coverageRegion: null, publiclyVisible: null,
  };
  const store = await getStoreDetail(storeId);
  if (!store) throw new PlatformError("STORE_NOT_FOUND", "Store not found.", 404);
  const accountIssues = accountApprovalBlockers(store);
  if (accountIssues.length) return { ...result, blockerCodes: accountIssues, blockers: accountIssues.map(code => accountRemedies[code]) };

  if (command.sellerReview) {
    // A future-dated seller agreement can be reviewed in the separate identity
    // workflow, but it cannot be the basis for today's public checkout.
    const state = await getStoreSellerIdentityState(storeId, store.ownerUser?.id ?? null);
    const candidate = state.proposals.find(proposal => proposal.reference === command.sellerReview?.proposalReference);
    if (!candidate || candidate.status !== "PENDING_REVIEW" || new Date(candidate.input.effectiveFrom) > new Date()) {
      return { ...result, blockerCodes: ["UNAPPROVED_SELLER"], blockers: ["Review a current seller submission before opening the store."] };
    }
    await reviewStoreSellerIdentity(storeId, actorId, command.sellerReview, snapshot);
    completed.push("Seller identity and supporting evidence approved.");
    // The canonical review increments precisely once under the store lock.
    snapshot = { ...snapshot, storeRevision: snapshot.storeRevision + 1, updatedAt: undefined };
  }

  const preflight = await evaluateStoreCheckoutCapabilityPreflight(storeId, options);
  if (!preflight) throw new PlatformError("STORE_NOT_FOUND", "Store not found.", 404);
  result.coverageRegion = preflight.coverageRegionName;
  await assertStoreOwnerReviewSnapshot(prisma, storeId, actorId, snapshot);
  if (!preflight.preflightReady) {
    return { ...result, blockerCodes: [...preflight.capabilityBlockers], blockers: preflight.capabilityBlockers.map(code => preflight.blockerMessages[code] ?? code) };
  }
  if (snapshot.status === "PENDING") {
    const activated = await setStoreStatus(storeId, "ACTIVE", {
      actorUserId: actorId, reason: command.reason, expectedStatus: "PENDING", ownerSnapshot: snapshot,
    });
    snapshot = { ...snapshot, status: "ACTIVE", updatedAt: activated.updatedAt.toISOString() };
  }
  completed.push("Business account active.");
  const proofOptions = { ...options, ownerSnapshot: snapshot };
  try {
    const certificate = await prisma.storeCheckoutCertification.findUnique({ where: { storeId } });
    if (preflight.independentReviewerStatus !== "APPROVED_CURRENT") {
      const pendingRevision = preflight.independentReviewerStatus === "PENDING_INDEPENDENT_REVIEW" &&
        certificate?.status === "PENDING_REVIEW" ? certificate.revision : null;
      const revision = pendingRevision ?? (await prepareStoreCheckoutCertificationFromPreflight(
        storeId, actorId, undefined, proofOptions,
      )).revision;
      await approveStoreCheckoutCertification(storeId, actorId, revision, proofOptions);
    }
    // Repair a legacy missing projection using only the offer bound to the
    // current certificate. Never publish an arbitrary draft or extend a proof.
    if (!preflight.pickupAddressId || !preflight.pickupFingerprint || !preflight.coverageRegionId ||
        !preflight.serviceSignature) {
      return { ...result, blockerCodes: ["CERTIFICATION_STALE"], blockers: ["Checkout approval could not be confirmed. Refresh and retry."] };
    }
    const visible = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "Store" WHERE "id" = ${storeId} FOR UPDATE`;
      await assertStoreOwnerReviewSnapshot(tx, storeId, actorId, snapshot);
      await requireCurrentStoreCheckoutCertification(tx, storeId, {
        storeId, pickupAddressId: preflight.pickupAddressId!, pickupFingerprint: preflight.pickupFingerprint!,
        coverageRegionId: preflight.coverageRegionId!, serviceSignature: preflight.serviceSignature!,
      });
      const currentCertificate = await tx.storeCheckoutCertification.findUniqueOrThrow({ where: { storeId } });
      if (!currentCertificate.proofOfferReference) throw new StoreCertificationError("CHECKOUT_CERTIFICATION_REQUIRED", "A current checkout proof must identify an eligible offer.");
      const previouslyVisible = (await readPublicStoreIds(tx, [storeId])).has(storeId);
      if (!previouslyVisible) {
        await refreshPublishedOfferInTx(tx, storeId, currentCertificate.proofOfferReference);
        await rebuildStorefrontStoreDocument(storeId, tx);
      }
      const published = (await readPublicStoreIds(tx, [storeId])).has(storeId);
      await tx.adminActivityLog.create({ data: {
        actorUserId: actorId, action: "UPDATE", entityType: "Store", entityId: storeId,
        message: "Super Admin reviewed store for public checkout.",
        metadata: { published, previouslyVisible, reason: command.reason, certificateRevision: currentCertificate.revision },
      } });
      return published;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15000 });
    completed.push("Delivery coverage and checkout capability verified.");
    result.publiclyVisible = visible;
    if (!visible) return { ...result, blockerCodes: ["NO_SELLABLE_OFFER"], blockers: ["The public listing could not be confirmed. Review the product and checkout readiness details."] };
    completed.push("Public marketplace listing confirmed.");
    const activation = await evaluateLiveCommerceActivation(process.env).catch(() => null);
    if (!activation?.publicCheckoutExposed || !activation.storeCardAllowed) {
      return { ...result, state: "PAYMENTS_UNAVAILABLE", blockerCodes: ["MARKETPLACE_PAYMENT_PAUSED"], blockers: [
        activation ? "Marketplace card checkout is not enabled at platform level." : "Platform payment availability could not be confirmed.",
      ] };
    }
    return { ...result, state: "LIVE" };
  } catch (error) {
    // The account and seller reviews may already have committed. Return their
    // durable outcome for recoverable checkout errors instead of losing it in
    // a generic HTTP failure. Authorization/stale snapshot errors still fail closed.
    if (error instanceof StoreCertificationError) {
      return { ...result, blockerCodes: [error.code], blockers: [error.message] };
    }
    if (error instanceof ListingRefreshError) {
      return { ...result, blockerCodes: ["NO_SELLABLE_OFFER"], blockers: [error.message] };
    }
    throw error;
  }
}
