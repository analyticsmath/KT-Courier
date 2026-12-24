import { assertStoreTerritoryAllows } from "@/lib/services/serviceability.service";
/* eslint-disable @typescript-eslint/no-explicit-any -- generated client update is intentionally deferred. */
import { resolveMarketplaceModule } from "@/lib/commercial/module-authority";
import { frozenCourierServiceScope } from "./frozen-courier-quote";
import { currentPickupMatchesFrozenAddress, hasFrozenMarketplaceAddresses, resolveMarketplaceCourierAddresses } from "./frozen-courier-addresses";
import { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { prisma } from "@/lib/db/prisma";
import { createTransactionContext } from "@/lib/db/transaction-context";
import type { CartOwner } from "@/lib/marketplace-checkout/cart.service";
import type { MarketplaceAcknowledgementRepository, MarketplaceCheckoutReviewRepository } from "@/lib/marketplace-checkout/checkout-review-persistence.service";
import type { MarketplaceCheckoutReviewResult, ReviewGroup } from "@/lib/marketplace-checkout/checkout-review.service";
import { freezeMarketplaceStoreSettlementEvidence } from "@/lib/marketplace-checkout/frozen-seller-settlement-evidence.service";
import { readReviewInventoryBindings } from "./review-inventory";
import { MarketplaceCheckoutError } from "@/lib/marketplace-checkout/errors";
import { centsToZar, parseZarToCents } from "@/lib/marketplace-checkout/policy";
import { digitalMarketplacePaymentPlan, resolveMarketplacePaymentPlan } from "./payment-plan";
import { isLocalFullFlowAllowed } from "@/lib/testing/safe-postgres-validator";
import { assertMarketplaceLegalEvidence, resolveMarketplaceLegalEvidence } from "./legal-evidence";
import { checkFirstStoreWelcomeEligibility } from "@/lib/promotions/first-store-welcome.service";
import { assertStoreCurrentlySellingLive } from "@/lib/storefront/store-live-authority";

const money = (value: any) => typeof value === "string" ? value : value?.toFixed?.(2) ?? "0.00";
const ownerWhere = (owner: CartOwner) => owner.type === "CUSTOMER" ? { customerUserId: owner.userId } : { guestAccessTokenHash: owner.guestTokenHash };
const exact = (left: string, right: string) => new Prisma.Decimal(left).add(new Prisma.Decimal(right)).toFixed(2);
const evidenceFingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function checkoutInclude(reviewVersion?: number) {
  return {
    addressSnapshot: { select: { serviceAreaReference: true } },
    cart: { select: { appliedPromotionCode: { select: { codeHmac: true } } } },
    storeGroups: {
      include: {
        lines: { where: reviewVersion ? { reviewVersion } : undefined, include: { modifiers: true } },
      },
      orderBy: { storeId: "asc" },
    },
    changes: reviewVersion ? { where: { reviewVersion }, orderBy: { createdAt: "asc" } } : undefined,
    settlementEvidence: { select: { publicReference: true, reviewVersion: true, evidenceVersion: true, sourceEvidenceFingerprint: true, checkoutStoreGroupId: true } },
  };
}

function toReviewable(row: any): any {
  return {
    ...row,
    grandTotal: money(row.grandTotal),
    addressServiceAreaReference: row.addressSnapshot?.serviceAreaReference ?? null,
    appliedCouponCode: row.cart?.appliedPromotionCode?.codeHmac ?? null,
    groups: row.storeGroups.map((group: any): ReviewGroup => ({
      storeReference: group.storeId,
      pickupLocationReference: group.pickupLocationReference ?? `loc_${group.storeId}`,
      fulfilmentMode: group.fulfilmentMode,
      ...(group.deliveryQuoteReference ? { deliveryFee: money(group.deliveryFee) } : {}),
      lines: group.lines.filter((line: any) => line.reviewVersion === row.reviewVersion).map((line: any) => ({
        lineReference: line.id,
        storeReference: group.storeId,
        offerReference: line.offerReference,
        variantReference: line.variantReference,
        productReference: line.productReference,
        productTitle: line.productTitle,
        variantTitle: line.variantTitle,
        sellingUnit: line.sellingUnit,
        quantity: line.quantity,
        priceVersion: line.priceVersion,
        publicationVersion: line.publicationVersion,
        baseUnitPrice: money(line.baseUnitPrice),
        modifierUnitTotal: money(line.modifierUnitTotal),
        lineTotal: money(line.lineTotal),
        taxTreatment: line.taxTreatment,
        includedTaxAmount: line.includedTaxAmount ? money(line.includedTaxAmount) : null,
        inventoryItemId: line.inventoryItemId,
        inventoryLocationId: line.inventoryLocationId,
        modifiers: line.modifiers.map((modifier: any) => ({ groupReference: modifier.groupReference, groupName: modifier.groupName, optionReference: modifier.optionReference, optionName: modifier.optionName, quantity: modifier.quantity, priceDelta: money(modifier.priceDelta), totalContribution: money(modifier.totalContribution), sourceVersion: modifier.sourceVersion })),
      })),
    })),
    sourceGroups: row.storeGroups.map((group: any) => ({ id: group.id, storeId: group.storeId })),
    settlementEvidenceVersions: row.settlementEvidence.filter((item: any) => item.reviewVersion === row.reviewVersion).sort((left: any, right: any) => left.checkoutStoreGroupId.localeCompare(right.checkoutStoreGroupId)).map((item: any) => `${item.publicReference}:${item.evidenceVersion}:${item.sourceEvidenceFingerprint}`),
  };
}

function publicReview(result: MarketplaceCheckoutReviewResult) {
  const safe: any = { ...result };
  delete safe.revalidatedGroups;
  // Persist the same JSON representation returned over HTTP, including exact
  // decimal strings and ISO timestamps, rather than Prisma runtime objects.
  return JSON.parse(JSON.stringify(safe));
}

export function createPrismaMarketplaceReviewRepository(database: any = prisma): MarketplaceCheckoutReviewRepository {
  const { db, run } = createTransactionContext(database);
  return Object.freeze({
    transaction: async <T>(work: () => Promise<T>) => database.$transaction((tx: any) => run(tx, work), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30000, maxWait: 10000 }),
    lockCheckout: async (reference: string, owner: CartOwner) => {
      await db.$queryRaw(Prisma.sql`SELECT "id" FROM "MarketplaceCheckout" WHERE "publicReference" = ${reference} FOR UPDATE`);
      const row = await db.marketplaceCheckout.findFirst({ where: { publicReference: reference, ...ownerWhere(owner) }, include: checkoutInclude() });
      return row ? toReviewable(row) : null;
    },
    findOperation: async (checkoutId: string, operationId: string) => {
      const row = await db.marketplaceCheckoutOperation.findUnique({ where: { checkoutId_operationId: { checkoutId, operationId } } });
      return row ? { requestHash: row.requestHash, response: row.response as MarketplaceCheckoutReviewResult } : null;
    },
    checkWelcomeEligibility: async (customerUserId: string, merchandiseSubtotalZar: string, now: Date, checkoutId?: string) => {
      return checkFirstStoreWelcomeEligibility(customerUserId, merchandiseSubtotalZar, now, db, checkoutId);
    },
    freezeSettlementEvidence: async ({ checkout, result, paymentPreference }) => {
      if (result.revalidatedGroups.length !== checkout.sourceGroups.length) throw new MarketplaceCheckoutError("SELLER_SETTLEMENT_EVIDENCE_INCOMPLETE", "Every checkout store must produce complete reviewed settlement evidence.");
      const authoritativeAt = new Date();
      const authority = await Promise.all(result.revalidatedGroups.map(async (group) => {
        const stored = checkout.sourceGroups.find((item) => item.storeId === group.storeReference);
        if (!stored) throw new MarketplaceCheckoutError("SELLER_SETTLEMENT_EVIDENCE_INCOMPLETE", "A reviewed store group no longer has canonical identity.");
        const store = await db.store.findUnique({ where: { id: stored.storeId }, select: { id: true, slug: true, status: true } });
        if (!store || store.status !== "ACTIVE") throw new MarketplaceCheckoutError("SELLER_IDENTITY_INCOMPLETE", "The reviewed store is not an active seller authority.");
        const isolatedFullFlow = isLocalFullFlowAllowed();
        // Bind the settlement snapshot to the exact agreement the live store
        // authority selected, including independent approval and any entitlement.
        const approvedPlanId = isolatedFullFlow ? null
          : await assertStoreCurrentlySellingLive(db, store.id, authoritativeAt, "CHECKOUT_REVIEW_REQUIRED");
        let identity = await db.storeSellerLegalIdentity.findFirst({ where: { storeId: store.id, status: "APPROVED", effectiveFrom: { lte: authoritativeAt }, OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: authoritativeAt } }] }, orderBy: [{ effectiveFrom: "desc" }, { id: "asc" }] });
        if (!identity && isolatedFullFlow) {
          identity = await db.storeSellerLegalIdentity.create({
            data: {
              storeId: store.id,
              publicReference: `SID-${store.id}`,
              identityVersion: "v1",
              legalName: store.name ?? "Store Legal Entity",
              tradingName: store.name,
              vatRegistrationStatus: "NOT_REGISTERED",
              status: "APPROVED",
              effectiveFrom: new Date("2026-01-01T00:00:00.000Z"),
            },
          });
        }
        if (!identity) throw new MarketplaceCheckoutError("SELLER_IDENTITY_INCOMPLETE", "The reviewed store has no approved legal seller identity.");
        let plan;
        if (!isolatedFullFlow) {
          if (!approvedPlanId) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "No current approved commission agreement is available. Please refresh before paying.");
          plan = await db.commissionPlan.findUnique({
            where: { id: approvedPlanId, subjectType: "MARKETPLACE_STORE_ORDER",
              scopeKey: `STORE:${store.id}`, currency: "ZAR", status: "ACTIVE" },
            include: { rules: { orderBy: { priority: "asc" } } },
          });
          if (!plan) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED",
            "The store's approved commission agreement changed during review. Please refresh before paying.");
        } else {
          // Disconnected full-flow fixtures may use synthetic agreements, but
          // a production checkout must never enter this branch.
          const entitlement = await db.subscriptionEntitlementGrant.findFirst({ where: { storeId: store.id, status: "ACTIVE", effectiveFrom: { lte: authoritativeAt }, effectiveUntil: { gt: authoritativeAt }, billingCycle: { status: "PAID" }, contract: { status: { in: ["ACTIVE", "PAUSED", "CANCELLATION_SCHEDULED"] } }, benefitDefinition: { benefitType: "APPROVED_COMMISSION_PLAN_ELIGIBILITY", permittedConsumingPhase: "CHECKOUT_REVIEW" } }, include: { benefitDefinition: true, billingCycle: true, contract: true }, orderBy: { effectiveUntil: "asc" } });
          const entitlementPolicy = entitlement?.benefitDefinition.eligibilityConditions as Record<string, unknown> | null;
          const eligiblePlanReference = typeof entitlementPolicy?.approvedCommissionPlanReference === "string" ? entitlementPolicy.approvedCommissionPlanReference : null;
          const eligiblePlanVersion = typeof entitlementPolicy?.approvedCommissionPlanVersion === "number" ? entitlementPolicy.approvedCommissionPlanVersion : null;
          plan = await db.commissionPlan.findFirst({ where: { subjectType: "MARKETPLACE_STORE_ORDER", scopeKey: `STORE:${store.id}`, currency: "ZAR", status: "ACTIVE", approvedAt: { not: null }, effectiveFrom: { lte: authoritativeAt }, OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: authoritativeAt } }], ...(entitlement ? { publicReference: eligiblePlanReference ?? "__SUBSCRIPTION_ENTITLEMENT_PLAN_MISSING__", ...(eligiblePlanVersion !== null ? { versionNumber: eligiblePlanVersion } : {}) } : {}) }, include: { rules: { orderBy: { priority: "asc" } } }, orderBy: [{ versionNumber: "desc" }, { id: "asc" }] });
        }
        if (!plan && isolatedFullFlow) {
          const adminUser = await db.user.findFirst({ where: { role: "ADMIN" } });
          const adminId = adminUser?.id ?? store.ownerUserId ?? store.id;
          plan = await db.commissionPlan.create({
            data: {
              publicReference: `CP-${store.id}-v1`,
              subjectType: "MARKETPLACE_STORE_ORDER",
              scopeKey: `STORE:${store.id}`,
              currency: "ZAR",
              versionNumber: 1,
              status: "ACTIVE",
              basisType: "ORDER_SUBTOTAL",
              effectiveFrom: new Date("2026-01-01T00:00:00.000Z"),
              calculationVersion: "v1",
              createdByUserId: adminId,
              approvedByUserId: adminId,
              approvedAt: authoritativeAt,
              rules: {
                create: [
                  {
                    publicReference: `CR-${store.id}-platform`,
                    ruleCode: "PLATFORM_COMMISSION",
                    allocationType: "PLATFORM_COMMISSION_REVENUE",
                    beneficiaryType: "PLATFORM",
                    calculationMethod: "PERCENTAGE_BPS",
                    rateBasisPoints: 1000,
                    priority: 1,
                    isRequired: true,
                  },
                ],
              },
            },
            include: { rules: { orderBy: { priority: "asc" } } },
          });
        }
        if (!plan) {
          const exists = await db.commissionPlan.findFirst({ where: { subjectType: "MARKETPLACE_STORE_ORDER", scopeKey: `STORE:${store.id}`, currency: "ZAR" }, select: { id: true } });
          throw new MarketplaceCheckoutError(
            exists ? "COMMISSION_PLAN_NOT_APPROVED" : "COMMISSION_PLAN_MISSING",
            "This store is not yet approved to accept marketplace checkout payments. KT Couriers must activate its commission agreement. No payment was taken.",
          );
        }
        return { group, stored, store, identity, plan };
      }));
      const groupDiscounts = new Map<string, Prisma.Decimal>();
      const totalPromoDiscount = new Prisma.Decimal(result.promotionDiscount ?? "0.00");
      if (totalPromoDiscount.gt(0)) {
        if (result.promotionEvidence && typeof result.promotionEvidence === "object" && "allocations" in result.promotionEvidence) {
          const allocs = (result.promotionEvidence as { allocations?: readonly any[] }).allocations;
          if (Array.isArray(allocs)) {
            for (const a of allocs) {
              const ref = a.storeReference;
              if (ref) {
                const existing = groupDiscounts.get(ref) ?? new Prisma.Decimal(0);
                const amt = a.discountAmount != null ? new Prisma.Decimal(a.discountAmount) : new Prisma.Decimal(a.platformFundedDiscount ?? 0).add(a.storeFundedDiscount ?? 0);
                groupDiscounts.set(ref, existing.add(amt));
              }
            }
          }
        }
        const sumAllocated = Array.from(groupDiscounts.values()).reduce((sum, d) => sum.add(d), new Prisma.Decimal(0));
        if (!sumAllocated.equals(totalPromoDiscount)) {
          throw new MarketplaceCheckoutError("SETTLEMENT_ALLOCATION_MISMATCH", "Promotion allocations do not reconcile with the reviewed stores.");
        }
      }

      const paymentDecisions = await Promise.all(authority.map(async ({ group, stored }) => {
        const reviewedQuote = result.quotes.find(q => q.storeReference === group.storeReference);
        const quote = reviewedQuote ? await db.pricingQuote.findUnique({ where: { id: reviewedQuote.quoteReference } }) : null;
        const scope = await db.marketplaceCheckout.findUnique({ where: { id: checkout.id }, include: { addressSnapshot: true } });
        const storePickup = await db.store.findUnique({
          where: { id: stored.storeId },
          include: { defaultPickupAddress: true, savedAddresses: { where: { type: "PICKUP" } } },
        });
        const { resolveStorePickupSuburb, selectStorePickupAddress } = await import("./store-pickup-selection");
        const selectedPickup = storePickup
          ? selectStorePickupAddress(stored.storeId, storePickup.defaultPickupAddress, storePickup.savedAddresses ?? [])
          : null;
        const resolvedPickup = selectedPickup ?? storePickup?.defaultPickupAddress ?? null;
        const frozen = quote && hasFrozenMarketplaceAddresses(quote)
          ? resolveMarketplaceCourierAddresses(quote, stored.storeId, [], scope?.addressSnapshot ?? {})
          : null;
        if (quote && hasFrozenMarketplaceAddresses(quote) && (!frozen || !currentPickupMatchesFrozenAddress(selectedPickup, frozen.pickup))) {
          throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "The collection address changed during review. Request a new delivery quote.");
        }
        const riskPickup = frozen?.pickup ?? resolvedPickup;
        const riskDestination = frozen?.dropoff ?? scope?.addressSnapshot;
        // Read the current seller restriction inside the serializable review.
        // Pickup orders use the store collection locality, courier orders the
        // canonical destination confirmed by the pricing authority.
        await assertStoreTerritoryAllows(db, stored.storeId,
          group.fulfilmentMode === "STORE_PICKUP" ? riskPickup?.province : riskDestination?.province,
          (group.fulfilmentMode === "STORE_PICKUP" ? quote?.originRegionId : quote?.destinationRegionId) ?? null);
        const pickupSuburb = resolveStorePickupSuburb(riskPickup);
        const grossTotal = group.lines.reduce((sum, line) => sum.add(line.lineTotal), new Prisma.Decimal(reviewedQuote?.deliveryFee ?? 0));
        const groupDiscount = groupDiscounts.get(group.storeReference) ?? new Prisma.Decimal(0);
        const netCustomerLiability = Prisma.Decimal.max(0, grossTotal.minus(groupDiscount)).toFixed(2);

        const currentModuleId = await resolveMarketplaceModule(group.lines.map(line => line.offerReference), stored.storeId, db);
        if (group.fulfilmentMode === "COURIER_DELIVERY" && currentModuleId !== (frozenCourierServiceScope(quote).businessModuleId ?? null)) throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "The commercial module changed. Review your basket again.");
        const resolveCash = async () => {
          return resolveMarketplacePaymentPlan({
            storeId: stored.storeId,
            businessModuleId: currentModuleId,
            orderType: "STORE_MARKETPLACE",
            ...frozenCourierServiceScope(quote),
            regionId: quote?.destinationRegionId,
            originRegionId: quote?.originRegionId,
            destinationRegionId: quote?.destinationRegionId,
            originLocality: { city: riskPickup?.city, suburb: pickupSuburb, province: riskPickup?.province },
            destinationLocality: { city: riskDestination?.city, suburb: riskDestination?.suburb, province: riskDestination?.province },
            provinces: [...new Set([riskPickup?.province, riskDestination?.province].filter((p): p is string => Boolean(p)))],
            total: netCustomerLiability,
            fulfilmentMode: group.fulfilmentMode,
            groupCount: authority.length,
            promotionDiscount: result.promotionDiscount,
            isQaAcceptance: Boolean(scope?.isQaAcceptance),
          }, db);
        };
        // Preview the exact same governed plan from the server-owned reviewed
        // basket. An unavailable cash policy never blocks digital checkout.
        const cashCandidate = paymentPreference === "DEPOSIT_PLUS_COD"
          ? await resolveCash()
          : await resolveCash().catch(() => null);
        const plan = paymentPreference === "DEPOSIT_PLUS_COD" && cashCandidate
          ? cashCandidate
          : digitalMarketplacePaymentPlan(netCustomerLiability, paymentPreference === "DIGITAL_ONLY");
        if (paymentPreference === "DEPOSIT_PLUS_COD" && plan.mode !== "DEPOSIT_PLUS_COD") {
          throw new MarketplaceCheckoutError("CHECKOUT_REVIEW_REQUIRED", "Deposit and cash are unavailable for this basket, store, address or promotion. Choose pay in full online and review again.");
        }
        return { storeId: stored.storeId, plan, cashCandidate };
      }));
      const paymentPlans = paymentDecisions.map(({ storeId, plan }) => ({ storeId, plan }));
      const candidate = paymentDecisions.length === 1 ? paymentDecisions[0].cashCandidate : null;
      const expiresAt = result.quotes.length ? new Date(Math.min(...result.quotes.map(q => new Date(q.quoteExpiresAt).getTime()))).toISOString() : undefined;
      const cashEligibility = candidate?.mode === "DEPOSIT_PLUS_COD" && expiresAt
        ? { eligible: true, reason: "APPROVED_FOR_REVIEWED_BASKET",
            ...((candidate.policyEvidence as { payInFullWhenCashEligible?: boolean } | null)?.payInFullWhenCashEligible === false
              ? { payInFullWhenCashEligible: false } : {}), digitalRequired: candidate.digitalRequired, cashRequired: candidate.cashRequired, expiresAt }
        : { eligible: false, reason: "CASH_NOT_ELIGIBLE_FOR_REVIEWED_BASKET" };
      const digitalRequired = paymentPlans.reduce((sum, item) => sum.add(item.plan.digitalRequired), new Prisma.Decimal(0)).toFixed(2);
      const cashRequired = paymentPlans.reduce((sum, item) => sum.add(item.plan.cashRequired), new Prisma.Decimal(0)).toFixed(2);
      const commercialFingerprint = evidenceFingerprint({ paymentPlans, reviewedFingerprint: result.commercialFingerprint, reviewVersion: result.reviewVersion, authorities: authority.map(({ stored, identity, plan }) => ({ group: stored.id, identityReference: identity.publicReference, identityVersion: identity.identityVersion, planReference: plan.publicReference, planVersion: plan.versionNumber, calculationVersion: plan.calculationVersion })) });
      const evidence = authority.map(({ group, stored, store, identity, plan }) => {
        const quote = result.quotes.find((item) => item.storeReference === group.storeReference);
        if (!quote) throw new MarketplaceCheckoutError("SELLER_SETTLEMENT_EVIDENCE_INCOMPLETE", "The reviewed store lacks delivery quote evidence.");

        let storeFundedPromotionAmount = "0.00";
        if (result.promotionEvidence && typeof result.promotionEvidence === "object" && "allocations" in result.promotionEvidence) {
          const allocs = (result.promotionEvidence as any).allocations;
          if (Array.isArray(allocs)) {
            let sumCents = 0n;
            for (const a of allocs) {
              if (a.storeReference === group.storeReference) {
                const storeFund = new Prisma.Decimal(a.storeFundedDiscount ?? a.storeFunding ?? 0).toFixed(2);
                sumCents += BigInt(parseZarToCents(storeFund));
              }
            }
            storeFundedPromotionAmount = centsToZar(sumCents.toString());
          }
        }

        return freezeMarketplaceStoreSettlementEvidence({ checkoutReference: checkout.publicReference, reviewVersion: result.reviewVersion, commercialFingerprint, checkoutStoreGroupReference: stored.id, storeId: store.id, storeReference: store.slug, deliveryFee: quote.deliveryFee, sellerIdentity: { publicReference: identity.publicReference, identityVersion: identity.identityVersion, legalName: identity.legalName, tradingName: identity.tradingName, registrationReference: identity.registrationReference, vatRegistrationStatus: identity.vatRegistrationStatus, vatNumber: identity.vatNumber, countryCode: identity.countryCode, termsReference: identity.termsReference, invoiceClassification: identity.invoiceClassification }, commissionPlan: { publicReference: plan.publicReference, versionNumber: plan.versionNumber, calculationVersion: plan.calculationVersion, basisType: plan.basisType, subjectType: "MARKETPLACE_STORE_ORDER", scopeKey: plan.scopeKey, rules: plan.rules }, lines: group.lines, authoritativeAt: authoritativeAt.toISOString(), storeFundedPromotionAmount, frozenPromotionEvidence: result.promotionEvidence });
      });
      return Object.freeze({ commercialFingerprint, evidence: Object.freeze(evidence), paymentPlans, digitalRequired, cashRequired, cashEligibility });
    },
    persistReview: async ({ checkout, result, settlementEvidence, operationId, requestHash }) => {
      if (settlementEvidence.length !== result.revalidatedGroups.length) throw new MarketplaceCheckoutError("SELLER_SETTLEMENT_EVIDENCE_INCOMPLETE", "Every reviewed store group requires frozen settlement evidence.");
      for (const group of result.revalidatedGroups) {
        const stored = checkout.sourceGroups.find((item) => item.storeId === group.storeReference);
        const quote = result.quotes.find((item) => item.storeReference === group.storeReference);
        const evidence = stored ? settlementEvidence.find((item) => item.checkoutStoreGroupReference === stored.id) : null;
        if (!stored || !evidence || evidence.lineAllocations.length !== group.lines.length) throw new MarketplaceCheckoutError("SELLER_SETTLEMENT_EVIDENCE_INCOMPLETE", "The reviewed store group lacks complete frozen seller settlement evidence.");
        const groupMerchandise = group.lines.reduce((total, line) => exact(total, new Prisma.Decimal(line.baseUnitPrice).mul(line.quantity).toFixed(2)), "0.00");
        const groupModifiers = group.lines.reduce((total, line) => exact(total, new Prisma.Decimal(line.modifierUnitTotal).mul(line.quantity).toFixed(2)), "0.00");
        const deliveryFee = quote?.deliveryFee ?? "0.00";
        await db.marketplaceCheckoutStoreGroup.update({ where: { id: stored.id }, data: {
          merchandiseSubtotal: groupMerchandise, modifierSubtotal: groupModifiers, deliveryFee,
          groupTotal: exact(exact(groupMerchandise, groupModifiers), deliveryFee),
          paymentPlan: result.paymentPlans?.find(p => p.storeId === stored.storeId)?.plan,
          deliveryQuoteReference: quote?.quoteReference ?? null, deliveryQuoteVersion: quote?.quoteVersion ?? null, deliveryQuoteExpiresAt: quote?.quoteExpiresAt ?? null,
          serviceabilityReference: quote?.serviceabilityReference ?? null,
          status: quote ? "READY" : "NOT_SERVICEABLE",
        } });
        const bindings = await readReviewInventoryBindings(db, stored.storeId, group.lines.map(line => line.offerReference));
        const createdLines = new Map<string, any>();
        for (const line of group.lines) {
          const created = await db.marketplaceCheckoutLineSnapshot.create({ data: {
            checkoutId: checkout.id, storeGroupId: stored.id, reviewVersion: result.reviewVersion,
            productReference: line.productReference ?? line.offerReference, variantReference: line.variantReference, offerReference: line.offerReference,
            storeReference: group.storeReference, productTitle: line.productTitle ?? line.productReference ?? line.offerReference, variantTitle: line.variantTitle ?? line.variantReference,
            quantity: line.quantity, sellingUnit: line.sellingUnit ?? "EACH", publicationVersion: line.publicationVersion, priceVersion: line.priceVersion,
            baseUnitPrice: line.baseUnitPrice, modifierUnitTotal: line.modifierUnitTotal,
            effectiveUnitPrice: exact(line.baseUnitPrice, line.modifierUnitTotal), lineTotal: line.lineTotal,
            currency: "ZAR", ...bindings.get(line.offerReference)!, inventoryLocationId: line.inventoryLocationId ?? null,
            taxTreatment: line.taxTreatment ?? "SOURCE_PRICE_INCLUDES_TAX", includedTaxAmount: line.includedTaxAmount ?? null,
            modifiers: { create: (line.modifiers ?? []).map((modifier) => ({ ...modifier })) },
          } });
          createdLines.set(line.lineReference, created);
        }
        const persistedEvidence = await db.marketplaceCheckoutStoreSettlementEvidence.create({ data: {
          publicReference: `MCSE_${evidence.sourceEvidenceFingerprint.slice(0, 24)}`,
          checkoutId: checkout.id, checkoutStoreGroupId: stored.id, reviewVersion: evidence.checkoutReviewVersion,
          commercialFingerprint: evidence.commercialFingerprint, evidenceVersion: evidence.evidenceVersion,
          sellerIdentityReference: evidence.sellerIdentity.identityReference, sellerIdentityVersion: evidence.sellerIdentity.identityVersion,
          sellerIdentityEvidence: evidence.sellerIdentity, commissionPlanReference: evidence.commission.planReference,
          commissionPlanVersion: evidence.commission.planVersion, commissionCalculationVersion: evidence.commission.calculationVersion,
          commissionEvidence: evidence.commission, sellerSettlementBasisAmount: evidence.sellerSettlementBasisAmount,
          attributedCommissionAmount: evidence.attributedCommissionAmount, netStoreEarningAmount: evidence.netStoreEarningAmount,
          deliveryFeeExcludedAmount: evidence.deliveryFeeExcludedAmount, taxEvidence: evidence.taxEvidence,
          policyReferences: evidence.policyReferences, sourceEvidenceFingerprint: evidence.sourceEvidenceFingerprint,
        } });
        for (const allocation of evidence.lineAllocations) {
          const snapshot = createdLines.get(allocation.sourceLineReference);
          if (!snapshot) throw new MarketplaceCheckoutError("SETTLEMENT_ALLOCATION_MISMATCH", "Frozen settlement allocation does not map to a reviewed line.");
          await db.marketplaceCheckoutSettlementLineAllocation.create({ data: {
            settlementEvidenceId: persistedEvidence.id, checkoutLineSnapshotId: snapshot.id,
            stableOrderingKey: allocation.stableOrderingKey, merchandiseBasisAmount: allocation.merchandiseBasisAmount,
            modifierBasisAmount: allocation.modifierBasisAmount, storeFundedDiscountAmount: allocation.storeFundedDiscountAmount,
            sellerSettlementBasisAmount: allocation.sellerSettlementBasisAmount,
            attributedCommissionAmount: allocation.attributedCommissionAmount, netStoreEarningAmount: allocation.netStoreEarningAmount,
            taxEvidence: allocation.taxEvidence, allocationVersion: allocation.allocationVersion,
            roundingSequence: allocation.roundingSequence, finalCentRecipient: allocation.finalCentRecipient,
          } });
        }
      }
      if (result.changes.length) await db.marketplaceCheckoutChange.createMany({ data: result.changes.map((change) => ({ checkoutId: checkout.id, reviewVersion: result.reviewVersion, type: change.type, lineReference: change.lineReference ?? null, details: change.details })) });
      await db.marketplaceCheckout.update({ where: { id: checkout.id }, data: {
        status: result.status, reviewVersion: result.reviewVersion, merchandiseSubtotal: result.merchandiseSubtotal, modifierSubtotal: result.modifierSubtotal,
        deliveryFeeTotal: result.deliveryFeeTotal, promotionDiscount: result.promotionDiscount ?? "0.00", grandTotal: result.grandTotal, digitalRequired: result.digitalRequired ?? result.grandTotal, cashRequired: result.cashRequired ?? "0.00", commercialFingerprint: result.commercialFingerprint,
        acceptedFingerprint: null, changesAcknowledgedAt: null, reviewAcceptedAt: null, termsAcknowledgedAt: null, version: { increment: 1 },
      } });
      await db.marketplaceCheckoutOperation.create({ data: { checkoutId: checkout.id, operationId, requestHash, type: "REVIEW", response: publicReview(result) } });
    },
  });
}

export function createPrismaMarketplaceAcknowledgementRepository(database: any = prisma): MarketplaceAcknowledgementRepository {
  const { db, run } = createTransactionContext(database);
  return Object.freeze({
    transaction: async <T>(work: () => Promise<T>) => database.$transaction((tx: any) => run(tx, work), { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }),
    lockCheckout: async (reference: string, owner: CartOwner) => {
      await db.$queryRaw(Prisma.sql`SELECT "id" FROM "MarketplaceCheckout" WHERE "publicReference" = ${reference} FOR UPDATE`);
      const row = await db.marketplaceCheckout.findFirst({ where: { publicReference: reference, ...ownerWhere(owner) }, include: checkoutInclude() });
      if (!row) return null;
      const currentChanges = await db.marketplaceCheckoutChange.findMany({ where: { checkoutId: row.id, reviewVersion: row.reviewVersion }, orderBy: { createdAt: "asc" } });
      return { ...toReviewable(row), changes: currentChanges };
    },
    findOperation: async (checkoutId: string, operationId: string) => {
      const row = await db.marketplaceCheckoutOperation.findUnique({ where: { checkoutId_operationId: { checkoutId, operationId } } });
      return row ? { requestHash: row.requestHash, response: row.response as { acknowledged: true; reviewVersion: number; checkoutVersion?: number } } : null;
    },
    createAcknowledgement: async (input) => {
      // The same serializable transaction owns the checkout lock and policy check.
      // A browser-supplied or superseded legal reference cannot become evidence.
      assertMarketplaceLegalEvidence(input, await resolveMarketplaceLegalEvidence(db));
      const response = { acknowledged: true as const, reviewVersion: input.reviewVersion, checkoutVersion: input.checkoutVersion };
      await db.marketplaceCheckoutAcknowledgement.create({ data: { checkoutId: input.checkoutId, reviewVersion: input.reviewVersion, commercialFingerprint: input.commercialFingerprint, grandTotal: input.acknowledgedTotalReference, termsVersion: input.termsVersion, privacyVersion: input.privacyVersion, refundPolicyReferences: input.refundPolicyReferences, settlementEvidenceVersions: input.settlementEvidenceVersions, changeSet: input.changes } });
      await db.marketplaceCheckoutChange.updateMany({ where: { checkoutId: input.checkoutId, reviewVersion: input.reviewVersion, acknowledgedAt: null }, data: { acknowledgedAt: new Date() } });
      await db.marketplaceCheckout.update({ where: { id: input.checkoutId }, data: { status: "READY_FOR_REVIEW", acceptedFingerprint: input.commercialFingerprint, changesAcknowledgedAt: new Date(), termsAcknowledgedAt: new Date(), reviewAcceptedAt: new Date(), version: { increment: 1 } } });
      await db.marketplaceCheckoutOperation.create({ data: { checkoutId: input.checkoutId, operationId: input.operationId, requestHash: input.requestHash, type: "ACKNOWLEDGE", response } });
    },
  });
}
