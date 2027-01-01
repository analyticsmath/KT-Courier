import { PACKAGE_HOLD_PREFIX } from "@/lib/catalog/packaging-keys";
import { Prisma } from "@prisma/client";

/** Match parseStoreOperatingHours for historic JSON as well as newly validated
 * writes. Missing timezone defaults to SAST; explicit JSON null is invalid. */
export const storeOperatingHoursConfiguredSql = Prisma.sql`
  jsonb_typeof(store."operatingHours") = 'object'
  AND (store."operatingHours"->'timezone' IS NULL OR store."operatingHours"->>'timezone' = 'Africa/Johannesburg')
  AND (store."operatingHours"->'collectionWindowNote' IS NULL OR (
    jsonb_typeof(store."operatingHours"->'collectionWindowNote') = 'string'
    AND char_length(regexp_replace(store."operatingHours"->>'collectionWindowNote', '^[[:space:]]+|[[:space:]]+$', '', 'g')) <= 240
  ))
  AND jsonb_typeof(store."operatingHours"->'days') = 'object'
  AND NOT EXISTS (
    SELECT 1 FROM (VALUES ('monday'), ('tuesday'), ('wednesday'), ('thursday'), ('friday'), ('saturday'), ('sunday')) expected(day)
    CROSS JOIN LATERAL (SELECT store."operatingHours"->'days'->expected.day AS slot) hours
    WHERE jsonb_typeof(hours.slot) IS DISTINCT FROM 'object'
      OR jsonb_typeof(hours.slot->'closed') IS DISTINCT FROM 'boolean'
      OR (hours.slot->'open' IS NOT NULL AND (jsonb_typeof(hours.slot->'open') IS DISTINCT FROM 'string' OR hours.slot->>'open' !~ '^(0[0-9]|1[0-9]|2[0-3]):[0-5][0-9]$'))
      OR (hours.slot->'close' IS NOT NULL AND (jsonb_typeof(hours.slot->'close') IS DISTINCT FROM 'string' OR hours.slot->>'close' !~ '^(0[0-9]|1[0-9]|2[0-3]):[0-5][0-9]$'))
      OR (hours.slot->>'closed' = 'false' AND (
        hours.slot->>'open' IS NULL OR hours.slot->>'close' IS NULL OR hours.slot->>'open' = hours.slot->>'close'
      ))
  )
  AND EXISTS (
    SELECT 1 FROM (VALUES ('monday'), ('tuesday'), ('wednesday'), ('thursday'), ('friday'), ('saturday'), ('sunday')) expected(day)
    WHERE store."operatingHours"->'days'->expected.day->>'closed' = 'false'
  )
`;

/** A stored ACTIVE projection may be stale after a certificate expires.
 * Re-check the real Store and independently approved operational receipt
 * on every public query. Never infer spendability from cached catalogue rows.
 * Correlations use the source table's fixed, quoted SQL identifiers.
 */
export const storeBusinessContactConfiguredSql = Prisma.sql`
  char_length(regexp_replace(COALESCE(store."contactName", ''), '^[[:space:]]+|[[:space:]]+$', '', 'g')) >= 2
  AND regexp_replace(COALESCE(store."contactEmail", ''), '^[[:space:]]+|[[:space:]]+$', '', 'g') ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'
  AND regexp_replace(COALESCE(store."contactPhone", ''), '^[[:space:]]+|[[:space:]]+$', '', 'g') ~ '^[+()0-9 .-]+$'
  AND regexp_replace(COALESCE(store."contactPhone", ''), '[^0-9]', '', 'g') ~ '^[0-9]{7,15}$'
`;

// All counts and eligibility checks must apply to the SAME linked offer.
// A searchable document and an unrelated stocked offer cannot open a store.
const offerEvidenceJoins = Prisma.sql`
    LEFT JOIN "StoreOfferPriceVersion" price ON price."id" = offer."currentPriceVersionId"
    INNER JOIN "CatalogProduct" product ON product."id" = offer."productId"
    INNER JOIN "CatalogCategory" category ON category."id" = product."primaryCategoryId"
    LEFT JOIN "BusinessModule" module ON module."id" = category."businessModuleId"
    LEFT JOIN "CatalogInventoryItem" inv ON inv."offerId" = offer."id"
`;

const publishedOffer = Prisma.sql`offer."status" = 'ACTIVE' AND offer."publicationStatus" = 'PUBLISHED'`;
const currentPublishedOffer = Prisma.sql`(
      ${publishedOffer}
      AND (offer."fulfilmentMode" = 'STORE_PICKUP' OR NOT EXISTS (
        SELECT 1 FROM "SystemSetting" withdrawn
        WHERE withdrawn."key" = ${PACKAGE_HOLD_PREFIX} || offer."publicReference"
      ))
      AND price."offerId" = offer."id"
      AND (category."businessModuleId" IS NULL OR
        (module."enabled" = true AND module."publicEnabled" = true AND module."archivedAt" IS NULL AND module."kind" IN ('MARKETPLACE', 'HYBRID')))
      AND price."status" = 'ACTIVE'
      AND price."effectiveFrom" <= CURRENT_TIMESTAMP
      AND (price."effectiveUntil" IS NULL OR price."effectiveUntil" > CURRENT_TIMESTAMP)
)`;
// Read sales rules with each public document. A mode label in an old projection
// alone cannot make an offer purchasable. Bind the item, store and approved price.
export const storefrontOrderTermsSql = Prisma.sql`(
  SELECT jsonb_build_object(
    'minimumQuantity', offer."minimumQuantity",
    'quantityStep', offer."quantityStep",
    'acceptsOrdersWithoutStockCount', (
      inv."trackingMode" IN ('UNTRACKED', 'MADE_TO_ORDER')
      AND inv."trackingMode" = offer."inventoryTrackingMode"
      AND inv."trackingMode"::text = "StorefrontProductDocument"."availabilityState"::text
      AND price."currency" = 'ZAR' AND price."amount" > 0
      AND price."amount" = "StorefrontProductDocument"."priceAmount"
    )
  )
  FROM "StoreCatalogOffer" offer
  ${offerEvidenceJoins}
  WHERE offer."id" = "StorefrontProductDocument"."offerId"
    AND offer."storeId" = "StorefrontProductDocument"."storeId"
    AND offer."currentPriceVersionId" = "StorefrontProductDocument"."priceVersionId"
    AND ${currentPublishedOffer}
)`;

const minimumAvailableStock = Prisma.sql`(
        (inv."trackingMode" = offer."inventoryTrackingMode" AND inv."trackingMode" IN ('UNTRACKED', 'MADE_TO_ORDER'))
        OR EXISTS (
          SELECT 1
          FROM "CatalogInventoryLevel" lvl
          INNER JOIN "InventoryLocation" loc ON loc."id" = lvl."locationId"
          WHERE lvl."inventoryItemId" = inv."id"
            AND loc."status" = 'ACTIVE'
            AND lvl."available" >= GREATEST(1, CEIL(offer."minimumQuantity")::int)
        )
)`;

export type StoreOfferCounts = Readonly<{ published: number; searchable: number; current: number; sellable: number }>;
export const noStoreOffers: StoreOfferCounts = Object.freeze({ published: 0, searchable: 0, current: 0, sellable: 0 });

export async function readStoreOfferCounts(db: Pick<Prisma.TransactionClient, "$queryRaw">, storeIds: readonly string[]) {
  if (!storeIds.length) return new Map<string, StoreOfferCounts>();
  const rows = await db.$queryRaw<Array<StoreOfferCounts & { storeId: string }>>(Prisma.sql`
    SELECT "storeId",
      (COUNT(DISTINCT "offerId") FILTER (WHERE published))::int AS "published",
      COUNT(DISTINCT "documentId")::int AS "searchable",
      (COUNT(DISTINCT "offerId") FILTER (WHERE linked))::int AS "current",
      (COUNT(DISTINCT "offerId") FILTER (WHERE linked AND stocked))::int AS "sellable"
    FROM (
      SELECT offer."storeId", offer."id" AS "offerId", doc."id" AS "documentId",
        (${publishedOffer}) AS published,
        (doc."priceVersionId" = offer."currentPriceVersionId" AND ${currentPublishedOffer}) AS linked,
        ${minimumAvailableStock} AS stocked
      FROM "StoreCatalogOffer" offer
      ${offerEvidenceJoins}
      LEFT JOIN "StorefrontProductDocument" doc
        ON doc."offerId" = offer."id" AND doc."storeId" = offer."storeId"
        AND doc."status" = 'ACTIVE' AND doc."searchable" = true
      WHERE offer."storeId" IN (${Prisma.join([...storeIds])})
    ) evidence GROUP BY "storeId"
  `);
  return new Map(rows.map(({ storeId, ...counts }) => [storeId, counts]));
}

export function projectionOfferRows(storeId: string) {
  return Prisma.sql`
    SELECT doc."offerId", doc."priceVersionId", doc."categoryPublicReference", doc."fulfilmentMode", ${minimumAvailableStock} AS stocked
    FROM "StorefrontProductDocument" doc
    JOIN "StoreCatalogOffer" offer ON offer."id" = doc."offerId" AND offer."storeId" = doc."storeId"
    ${offerEvidenceJoins}
    WHERE doc."storeId" = ${storeId} AND doc."status" = 'ACTIVE' AND doc."searchable" = true
      AND doc."priceVersionId" = offer."currentPriceVersionId"
      AND ${currentPublishedOffer}
  `;
}

const approvedCheckoutEvidence = Prisma.sql`
  BTRIM(store."name") <> ''
  AND (${storeBusinessContactConfiguredSql})
  AND (${storeOperatingHoursConfiguredSql})
  AND cert."status" = 'APPROVED'
  AND cert."expiresAt" > CURRENT_TIMESTAMP
  AND cert."approvedAt" IS NOT NULL
  AND cert."approvedAt" <= CURRENT_TIMESTAMP
  AND cert."approvedByUserId" IS NOT NULL
  AND (cert."approvedByUserId" <> cert."preparedByUserId" OR cert."ownerApproved" = TRUE)
  AND cert."routeEvidenceDigest" ~ '^[a-f0-9]{64}$'
  AND cert."checkoutEvidenceDigest" ~ '^[a-f0-9]{64}$'
  AND cert."evidenceType" = 'REAL_STORE_CATALOG_CHECKOUT_CAPABILITY_PROOF'
  AND cert."engineProofDigest" ~ '^[a-f0-9]{64}$'
  AND COALESCE(cert."proofOfferReference", '') ~ '[^[:space:]]'
  AND COALESCE(cert."proofPriceVersionReference", '') ~ '[^[:space:]]'
  AND cert."sourceCommerceReadinessRevision" = store."commerceReadinessRevision"
  AND cert."globalPolicyRevision" = COALESCE(
    (
      SELECT (setting."value"->>'version')::int
      FROM "SystemSetting" setting
      WHERE setting."key" = 'platform.commerce_readiness_revision'
    ),
    1
  )
  AND 1 = (
    SELECT COUNT(*)
    FROM "CommissionPlan" plan
    WHERE plan."subjectType" = 'MARKETPLACE_STORE_ORDER'
      AND plan."scopeKey" = 'STORE:' || store."id"
      AND plan."currency" = 'ZAR'
      AND plan."basisType" = 'ORDER_SUBTOTAL'
      AND plan."status" = 'ACTIVE'
      AND plan."approvedAt" IS NOT NULL
      AND plan."approvedAt" <= CURRENT_TIMESTAMP
      AND plan."approvedByUserId" IS NOT NULL
      AND (plan."approvedByUserId" <> plan."createdByUserId" OR plan."ownerApproved" = TRUE)
      AND BTRIM(plan."calculationVersion") <> ''
      AND EXISTS (SELECT 1 FROM "CommissionPolicyRule" rule WHERE rule."planId" = plan."id")
      AND plan."effectiveFrom" <= CURRENT_TIMESTAMP
      AND (plan."effectiveUntil" IS NULL OR plan."effectiveUntil" > CURRENT_TIMESTAMP)
  )
  AND EXISTS (
    SELECT 1
    FROM "StorefrontProductDocument" doc
    INNER JOIN "StoreCatalogOffer" offer ON offer."id" = doc."offerId"
    ${offerEvidenceJoins}
    WHERE doc."storeId" = store."id"
      AND doc."status" = 'ACTIVE'
      AND doc."searchable" = true
      AND offer."storeId" = store."id"
      AND doc."priceVersionId" = offer."currentPriceVersionId"
      AND ${currentPublishedOffer}
      AND ${minimumAvailableStock}
  )
  AND EXISTS (
    SELECT 1 FROM "Address" pickup
    WHERE pickup."id" = cert."pickupAddressId"
      AND pickup."storeId" = store."id"
      AND pickup."type" = 'PICKUP'
      -- The certificate binds a verified, store-owned PICKUP by exact ID and
      -- fingerprint. A stale legacy default pointer cannot invalidate a
      -- separately certified complete saved pickup (see selectStorePickupCandidate).
      AND CHAR_LENGTH(BTRIM(COALESCE(pickup."line1", ''))) >= 3
      AND (
        CHAR_LENGTH(BTRIM(pickup."suburb")) >= 2
        OR (
          NULLIF(BTRIM(pickup."suburb"), '') IS NULL
          AND CHAR_LENGTH(BTRIM(COALESCE(pickup."line2", ''))) >= 2
          AND BTRIM(pickup."line2") !~* '^(?:unit|apt|apartment|suite|ste|shop|flat|room|rm|floor|fl|level|lvl|block|blk|building|bldg|stand|erf|lot|no\.?)(?:\\s|$)'
          AND BTRIM(pickup."line2") !~* '^[0-9]+[a-z]?$'
        )
      )
      AND CHAR_LENGTH(BTRIM(COALESCE(pickup."city", ''))) >= 2
      AND CHAR_LENGTH(BTRIM(COALESCE(pickup."province", ''))) >= 2
      AND BTRIM(COALESCE(pickup."postalCode", '')) ~ '^[0-9]{4}$'
      AND UPPER(regexp_replace(BTRIM(COALESCE(pickup."country", '')), '[[:space:]]+', ' ', 'g')) IN ('ZA', 'ZAF', 'RSA', 'SOUTH AFRICA')
      AND pickup."latitude" IS NOT NULL
      AND pickup."latitude" BETWEEN -35 AND -22
      AND pickup."longitude" IS NOT NULL
      AND pickup."longitude" BETWEEN 16 AND 33
      AND encode(
        sha256(
          convert_to(
            concat(
              '{"storeId":', to_json(pickup."storeId")::text,
              ',"addressId":', to_json(pickup."id")::text,
              ',"street":', to_json(lower(regexp_replace(btrim(coalesce(pickup."line1", '')), '[[:space:]]+', ' ', 'g')))::text,
              ',"suburb":', to_json(lower(regexp_replace(btrim(coalesce(NULLIF(btrim(pickup."suburb"), ''), pickup."line2", '')), '[[:space:]]+', ' ', 'g')))::text,
              ',"city":', to_json(lower(regexp_replace(btrim(coalesce(pickup."city", '')), '[[:space:]]+', ' ', 'g')))::text,
              ',"province":', to_json(lower(regexp_replace(btrim(coalesce(pickup."province", '')), '[[:space:]]+', ' ', 'g')))::text,
              ',"postcode":', to_json(lower(regexp_replace(btrim(coalesce(pickup."postalCode", '')), '[[:space:]]+', ' ', 'g')))::text,
              ',"country":', to_json(lower(regexp_replace(btrim(coalesce(pickup."country", '')), '[[:space:]]+', ' ', 'g')))::text,
              ',"lat":', to_json(to_char(pickup."latitude"::numeric, 'FM990.0000000'))::text,
              ',"lng":', to_json(to_char(pickup."longitude"::numeric, 'FM990.0000000'))::text,
              ',"placeId":', to_json(lower(regexp_replace(btrim(coalesce(pickup."placeId", '')), '[[:space:]]+', ' ', 'g')))::text,
              '}'
            ),
            'UTF8'
          )
        ),
        'hex'
      ) = cert."pickupFingerprint"
  )
  AND EXISTS (
    SELECT 1 FROM "StoreSellerLegalIdentity" identity
    WHERE identity."storeId" = store."id"
      AND identity."status" = 'APPROVED'
      AND identity."effectiveFrom" <= CURRENT_TIMESTAMP
      AND (identity."effectiveUntil" IS NULL OR identity."effectiveUntil" > CURRENT_TIMESTAMP)
  )
  AND EXISTS (
    SELECT 1 FROM "StoreOrderOperationalPolicy" policy
    WHERE policy."status" = 'ACTIVE'
      AND policy."effectiveFrom" <= CURRENT_TIMESTAMP
      AND (policy."effectiveUntil" IS NULL OR policy."effectiveUntil" > CURRENT_TIMESTAMP)
  )
`;

/** Public catalogue authority must also respect the exact negotiated seller
 * agreement and the current paid subscription restriction. The common proof
 * above handles the independently approved plan count; these additional
 * conditions reject legacy rates, fixed/min/max fees, and stale entitlements.
 * The private QA lane can still exercise non-commercial settlement fixtures.
 */
const negotiatedPublicCommissionSql = Prisma.sql`
  EXISTS (
    SELECT 1 FROM "CommissionPlan" plan
    WHERE plan."subjectType" = 'MARKETPLACE_STORE_ORDER'
      AND plan."scopeKey" = 'STORE:' || store."id"
      AND plan."currency" = 'ZAR'
      AND plan."basisType" = 'ORDER_SUBTOTAL'
      AND plan."status" = 'ACTIVE'
      AND plan."approvedAt" IS NOT NULL
      AND plan."approvedAt" <= CURRENT_TIMESTAMP
      AND plan."approvedByUserId" IS NOT NULL
      AND (plan."approvedByUserId" <> plan."createdByUserId" OR plan."ownerApproved" = TRUE)
      AND BTRIM(plan."calculationVersion") <> ''
      AND plan."effectiveFrom" <= CURRENT_TIMESTAMP
      AND (plan."effectiveUntil" IS NULL OR plan."effectiveUntil" > CURRENT_TIMESTAMP)
      AND 1 = (SELECT COUNT(*) FROM "CommissionPolicyRule" rule WHERE rule."planId" = plan."id")
      AND EXISTS (
        SELECT 1 FROM "CommissionPolicyRule" rule
        WHERE rule."planId" = plan."id"
          AND UPPER(BTRIM(rule."ruleCode")) ~ '^[A-Z][A-Z0-9_]{1,63}$'
          AND rule."allocationType" = 'PLATFORM_COMMISSION_REVENUE'
          AND rule."beneficiaryType" = 'PLATFORM'
          AND rule."calculationMethod" = 'PERCENTAGE_BPS'
          AND rule."rateBasisPoints" BETWEEN 800 AND 1000
          AND rule."fixedAmount" IS NULL
          AND rule."minimumAmount" IS NULL
          AND rule."maximumAmount" IS NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM (
          SELECT benefit."eligibilityConditions" AS conditions
          FROM "SubscriptionEntitlementGrant" grant_row
          JOIN "SubscriptionBenefitDefinition" benefit ON benefit."id" = grant_row."benefitDefinitionId"
          JOIN "SubscriptionBillingCycle" cycle ON cycle."id" = grant_row."billingCycleId"
          JOIN "SubscriptionContract" contract ON contract."id" = grant_row."contractId"
          WHERE grant_row."storeId" = store."id"
            AND grant_row."status" = 'ACTIVE'
            AND grant_row."effectiveFrom" <= CURRENT_TIMESTAMP
            AND grant_row."effectiveUntil" > CURRENT_TIMESTAMP
            AND cycle."status" = 'PAID'
            AND contract."status" IN ('ACTIVE', 'PAUSED', 'CANCELLATION_SCHEDULED')
            AND benefit."benefitType" = 'APPROVED_COMMISSION_PLAN_ELIGIBILITY'
            AND benefit."permittedConsumingPhase" = 'CHECKOUT_REVIEW'
          ORDER BY grant_row."effectiveUntil", grant_row."id"
          LIMIT 1
        ) restriction
        WHERE (
          jsonb_typeof(restriction.conditions->'approvedCommissionPlanReference') = 'string'
          AND restriction.conditions->>'approvedCommissionPlanReference' = plan."publicReference"
          AND (jsonb_typeof(restriction.conditions->'approvedCommissionPlanVersion') IS DISTINCT FROM 'number'
            OR restriction.conditions->'approvedCommissionPlanVersion' = to_jsonb(plan."versionNumber"))
        ) IS NOT TRUE
      )
  )
`;

/** Only use in a query FROM "StorefrontStoreDocument" (unaliased). */
export const activePublicStoreDocumentSql = Prisma.sql`
  "StorefrontStoreDocument"."publishedOfferCount" > 0
  AND EXISTS (
    SELECT 1 FROM "Store" store
    JOIN "StoreCheckoutCertification" cert ON cert."storeId" = store."id"
    WHERE store."id" = "StorefrontStoreDocument"."storeId"
      AND store."status" = 'ACTIVE'
      AND store."isQaAcceptance" = false
      AND COALESCE(cert."proofMetadata"->'qaAcceptanceOnly', 'false'::jsonb) <> 'true'::jsonb
      AND ${approvedCheckoutEvidence}
      AND ${negotiatedPublicCommissionSql}
  )
`;

/** Read the same eligible publications as the public directory. A cached
 * ACTIVE document alone is insufficient after a price, stock or policy change. */
export async function readPublicStoreIds(db: Pick<Prisma.TransactionClient, "$queryRaw">, ids: readonly string[]) {
  const publicIds = new Set<string>();
  for (let start = 0; start < ids.length; start += 250) {
    const rows = await db.$queryRaw<{ storeId: string }[]>(Prisma.sql`
      SELECT "storeId" FROM "StorefrontStoreDocument"
      WHERE "storeId" IN (${Prisma.join(ids.slice(start, start + 250))})
        AND "publicStatus" = 'ACTIVE' AND ${activePublicStoreDocumentSql}
    `);
    for (const row of rows) publicIds.add(row.storeId);
  }
  return publicIds;
}

/** Only use in a query FROM "StorefrontProductDocument" (unaliased). */
export const activePublicProductDocumentSql = Prisma.sql`
  EXISTS (
    SELECT 1 FROM "StoreCatalogOffer" offer
    ${offerEvidenceJoins}
    WHERE offer."id" = "StorefrontProductDocument"."offerId"
      AND offer."storeId" = "StorefrontProductDocument"."storeId"
      AND offer."currentPriceVersionId" = "StorefrontProductDocument"."priceVersionId"
      AND ${currentPublishedOffer}
  )
  AND EXISTS (
    SELECT 1 FROM "StorefrontStoreDocument" public_store
    JOIN "Store" store ON store."id" = public_store."storeId"
    JOIN "StoreCheckoutCertification" cert ON cert."storeId" = store."id"
    WHERE store."id" = "StorefrontProductDocument"."storeId"
      AND public_store."publicStatus" = 'ACTIVE'
      AND store."status" = 'ACTIVE'
      AND store."isQaAcceptance" = false
      AND COALESCE(cert."proofMetadata"->'qaAcceptanceOnly', 'false'::jsonb) <> 'true'::jsonb
      AND ${approvedCheckoutEvidence}
      AND ${negotiatedPublicCommissionSql}
  )
`;

/** Private QA acceptance lane queries ONLY. Never expose to anonymous or ordinary public shoppers. */
export const activeQaStoreDocumentSql = Prisma.sql`
  EXISTS (
    SELECT 1 FROM "Store" store
    JOIN "StoreCheckoutCertification" cert ON cert."storeId" = store."id"
    WHERE store."id" = "StorefrontStoreDocument"."storeId"
      AND store."status" = 'ACTIVE'
      AND store."isQaAcceptance" = true
      AND ${approvedCheckoutEvidence}
  )
`;

export const activeQaProductDocumentSql = Prisma.sql`
  EXISTS (
    SELECT 1 FROM "StorefrontStoreDocument" public_store
    JOIN "Store" store ON store."id" = public_store."storeId"
    JOIN "StoreCheckoutCertification" cert ON cert."storeId" = store."id"
    WHERE store."id" = "StorefrontProductDocument"."storeId"
      AND public_store."publicStatus" = 'ACTIVE'
      AND store."status" = 'ACTIVE'
      AND store."isQaAcceptance" = true
      AND ${approvedCheckoutEvidence}
  )
`;
