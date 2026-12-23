import { currentModulePricePolicy, withModuleDeliveryPricing } from "@/lib/commercial/module-price-policy";
import { quoteParcelCoupon } from "@/lib/promotions/parcel-coupon.service";
import { guestQuoteOwner } from "./guest-quote-owner";
export { guestQuoteOwner } from "./guest-quote-owner";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { geocodeSouthAfricanAddress } from "@/lib/maps/geocode.service";
import { checkDeliveryZone } from "@/lib/maps/delivery-zone.service";
import { regionRouteLimitKm } from "@/lib/maps/region-boundaries";
import { calculateRoute } from "@/lib/maps/routes.service";
import { getPricingConfiguration } from "@/lib/pricing/config";
import { requireParcelProfile } from "@/lib/commercial/parcel-profiles";
import { assertStoreParcelPickupMatches } from "@/lib/client-platform/store-parcel-pickup-authority";
import { getStorePickupAddressForStore } from "@/lib/services/store-addresses.service";
import { activeCommercialSurcharges, commercialSurchargeSnapshot } from "@/lib/commercial/configuration.service";
import { activePersonalizedDeliveryRate, personalizedDeliveryRateSnapshot } from "@/lib/pricing/personalized-delivery-rates";
import { calculateDeliveryPrice } from "@/lib/pricing/calculator";
import {
  hashPricingInput,
  pricingInputSnapshot,
} from "@/lib/pricing/input-hash";
import { toQuoteDto } from "@/lib/services/pricing-quote.service";
import { bumpGlobalCommercePolicyRevision } from "@/lib/admin/commerce-readiness-revision";
import {
  DeliveryConfigurationSchema,
  PlatformError,
  type DeliveryConfiguration,
  type PublicQuoteInput,
} from "./contracts";
const VERSION = "client-delivery-v1";
function configuration(row: { pricingPolicy: Prisma.JsonValue | null }) {
  const parsed = DeliveryConfigurationSchema.safeParse(row.pricingPolicy);
  if (!parsed.success)
    throw new PlatformError(
      "SERVICE_INVALID",
      "This service needs administrator configuration.",
      503,
    );
  return parsed.data;
}
export async function deliveryCatalog(all = false) {
  const rows = await prisma.deliveryServiceDefinition.findMany({
    where: {
      stableKey: { startsWith: "CLIENT_" },
      ...(all
        ? {}
        : {
            status: "ACTIVE",
            effectiveFrom: { lte: new Date() },
            OR: [{ effectiveTo: null }, { effectiveTo: { gt: new Date() } }],
          }),
    },
    orderBy: [{ stableKey: "asc" }, { versionNumber: "desc" }],
  });
  const latest = new Map<string, (typeof rows)[number]>();
  for (const row of rows)
    if (!latest.has(row.stableKey)) latest.set(row.stableKey, row);
  const result = [...latest.values()].map((row) => ({
    ...configuration(row),
    version: row.versionNumber,
    id: row.id,
  }));
  if (all) return result;
  const moduleIds = [...new Set(result.flatMap(s => s.businessModuleId ? [s.businessModuleId] : []))];
  if (!moduleIds.length) return result;
  const modules = await prisma.businessModule.findMany({ where: { id: { in: moduleIds }, enabled: true, publicEnabled: true, archivedAt: null, kind: { in: ["COURIER", "HYBRID"] } }, select: { id: true } });
  const enabled = new Set(modules.map(m => m.id));
  return result.filter(s => !s.businessModuleId || enabled.has(s.businessModuleId));
}
export async function saveDeliveryConfiguration(
  actorId: string,
  input: DeliveryConfiguration,
) {
  const data = DeliveryConfigurationSchema.parse(input);
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${data.stableKey}))`;
    if (data.businessModuleId && !await tx.businessModule.findFirst({ where: { id: data.businessModuleId, archivedAt: null, kind: { in: ["COURIER", "HYBRID"] } }, select: { id: true } })) throw new PlatformError("SERVICE_MODULE_INVALID", "Select a valid courier business module.", 422);
    const prior = await tx.deliveryServiceDefinition.findFirst({
      where: { stableKey: data.stableKey },
      orderBy: { versionNumber: "desc" },
    });
    if ((prior?.versionNumber ?? 0) !== data.expectedVersion)
      throw new PlatformError(
        "VERSION_CONFLICT",
        "Configuration changed. Refresh before saving.",
        409,
      );
    const now = new Date();
    await tx.deliveryServiceDefinition.updateMany({
      where: { stableKey: data.stableKey, status: "ACTIVE" },
      data: { status: "RETIRED", effectiveTo: now },
    });
    const row = await tx.deliveryServiceDefinition.create({
      data: {
        stableKey: data.stableKey,
        versionNumber: (prior?.versionNumber ?? 0) + 1,
        displayName: data.displayName,
        status: data.active ? "ACTIVE" : "DRAFT",
        effectiveFrom: now,
        createdByUserId: actorId,
        pricingPolicy: data,
        coveragePolicy: {
          provinces: data.provinces,
          regionIds: data.regionIds,
        },
        slaMetadata: { turnaround: data.turnaround },
      },
    });
    await tx.adminActivityLog.create({
      data: {
        actorUserId: actorId,
        action: "UPDATE",
        entityType: "DeliveryServiceDefinition",
        entityId: row.id,
        message: data.reason,
        metadata: { stableKey: data.stableKey, version: row.versionNumber },
      },
    });
    await bumpGlobalCommercePolicyRevision(tx, {
      actorUserId: actorId,
      reason: `Updated delivery service configuration ${data.stableKey} v${row.versionNumber}`,
    });
    return { id: row.id, version: row.versionNumber };
  });
}
export async function createPublicQuote(input: PublicQuoteInput, scope: {ownerType:"CUSTOMER"|"STORE";ownerId:string}|null = null) {
  if (scope?.ownerType === "STORE") {
    const pickup = await getStorePickupAddressForStore(scope.ownerId);
    assertStoreParcelPickupMatches(input.pickupAddress, pickup?.pickupAddress, { requireExactMarker: true });
  }
  const parcelProfile = await requireParcelProfile(input.parcelSize, input.weightKg);
  const selected = (await deliveryCatalog()).find(
    (c) => c.stableKey === input.serviceKey && c.active,
  );
  if (!selected)
    throw new PlatformError(
      "SERVICE_UNAVAILABLE",
      "This delivery service is not currently available.",
      409,
    );
  if (
    ![input.pickupAddress.province, input.dropoffAddress.province].every((p) =>
      selected.provinces.includes(p),
    )
  )
    throw new PlatformError(
      "COVERAGE_UNAVAILABLE",
      "This service is not active in both selected provinces.",
      409,
    );
  const failures: Array<"PROVIDER_UNAVAILABLE" | "ADDRESS_UNRESOLVED"> = [];
  const onFailure = (reason: "PROVIDER_UNAVAILABLE" | "ADDRESS_UNRESOLVED") => { failures.push(reason); };
  const coordinates = await Promise.all([
    geocodeSouthAfricanAddress(input.pickupAddress, undefined, { onFailure }),
    geocodeSouthAfricanAddress(input.dropoffAddress, undefined, { onFailure }),
  ]);
  if (failures.includes("PROVIDER_UNAVAILABLE"))
    throw new PlatformError(
      "GEOCODING_UNAVAILABLE",
      "Address verification is temporarily unavailable. Please retry shortly or contact support.",
      503,
    );
  if (!coordinates[0] || !coordinates[1])
    throw new PlatformError(
      "ADDRESS_UNRESOLVED",
      !coordinates[0] && !coordinates[1]
        ? "Neither address could be verified. Re-select both locations from the map suggestions."
        : !coordinates[0]
          ? "Collection location could not be independently verified. Select a precise street or building entrance on the map and retry; contact support if it still fails."
          : "Delivery location could not be independently verified. Select a precise street or building entrance on the map and retry; contact support if it still fails.",
      422,
    );
  const zones = await Promise.all(
    coordinates.map((p) => checkDeliveryZone(p!.latitude, p!.longitude)),
  );
  if (
    zones.some(
      (z) => !z.matched || !z.regionId || z.withinMaxDistance !== true,
    )
  )
    throw new PlatformError(
      "COVERAGE_UNAVAILABLE",
      "Both addresses must be inside an active delivery area.",
      409,
    );
  const regions = await prisma.deliveryRegion.findMany({
    where: {
      id: { in: zones.map((z) => z.regionId!) },
      active: true,
      pricingEnabled: true,
    },
  });
  const byId = new Map(regions.map((r) => [r.id, r]));
  if (
    zones.some((z, i) => {
      const r = byId.get(z.regionId!);
      return (
        !r ||
        r.province?.toLowerCase() !==
          [input.pickupAddress, input.dropoffAddress][
            i
          ].province.toLowerCase() ||
        !selected.provinces.some(
          (p) => p.toLowerCase() === r.province?.toLowerCase(),
        ) ||
        (selected.regionIds.length > 0 && !selected.regionIds.includes(r.id))
      );
    })
  )
    throw new PlatformError(
      "COVERAGE_UNAVAILABLE",
      "The mapped addresses are outside this service's active coverage.",
      409,
    );
  const route = await calculateRoute(
    coordinates[0].latitude,
    coordinates[0].longitude,
    coordinates[1].latitude,
    coordinates[1].longitude,
  );
  if (!route.ok || route.route.distanceMeters <= 0)
    throw new PlatformError(
      "ROUTE_UNAVAILABLE",
      "A verified road route is unavailable. Please retry.",
      503,
    );
  const config = await getPricingConfiguration();
  const routeLimits = regions.map(regionRouteLimitKm).filter((limit): limit is number => limit !== null);
  if (routeLimits.some((limit) => route.route.distanceMeters > limit * 1000)) {
    throw new PlatformError("COVERAGE_DISTANCE_EXCEEDED", "This route exceeds the configured maximum distance.", 409);
  }
  const tariff = selected.tariffs[input.parcelSize];
  if (tariff.maximumWeightKg && Number(input.weightKg) > tariff.maximumWeightKg)
    throw new PlatformError(
      "WEIGHT_UNSUPPORTED",
      "This parcel exceeds the service weight limit.",
      422,
    );
  const personalRate = await activePersonalizedDeliveryRate(scope, selected.stableKey, input.parcelSize);
  const d = (v: string | number) => new Prisma.Decimal(v);
  const bookingInput = {
    deliveryType: "PARCEL_DOCUMENT" as const,
    pickupAddress: {
      ...input.pickupAddress,
      ...coordinates[0],
      country: "South Africa",
    },
    dropoffAddress: {
      ...input.dropoffAddress,
      ...coordinates[1],
      country: "South Africa",
    },
    actualWeightKg: input.weightKg,
  };
  const rule = {
    id: selected.id,
    revision: selected.version,
    currency: "ZAR" as const,
    deliveryType: bookingInput.deliveryType,
    regionId: null,
    baseFee: personalRate?.baseFee ?? d(tariff.baseFee),
    perKmRate: personalRate?.perKmRate ?? d(tariff.perKmRate),
    includedDistanceKm: d(0),
    distanceIncrementKm: d("0.001"),
    minimumCharge: personalRate ? personalRate.minimumCharge : tariff.minimumCharge ? d(tariff.minimumCharge) : null,
    maximumWeightKg: tariff.maximumWeightKg ? d(tariff.maximumWeightKg) : null,
    flatSurcharge: null,
    vehicleClass: null,
    vehicleSurcharge: null,
    includedWeightKg: null,
    perAdditionalKgRate: null,
    weightIncrementKg: null,
    dimensionalPricingEnabled: false,
    volumetricDivisor: null,
    maxDistanceKm: routeLimits.length ? d(Math.min(...routeLimits)) : null,
  };
  // Honor effective, admin-controlled delivery surcharges (including service
  // and destination-region rules) in the same authoritative guest quote shown
  // at booking. No separately invented per-km prices or percentage defaults.
  const configuredSurcharges = await activeCommercialSurcharges({
    serviceKey: selected.stableKey,
    moduleId: selected.businessModuleId,
    regionId: zones[1].regionId,
  });
  let calculation = calculateDeliveryPrice({
    input: {
      deliveryType: bookingInput.deliveryType,
      distanceMeters: route.route.distanceMeters,
      durationSeconds: route.route.durationSeconds,
      vehicleClass: null,
      actualWeightKg: d(input.weightKg),
      lengthCm: null,
      widthCm: null,
      heightCm: null,
    },
    rule,
    regionContext: {
      origin: byId.get(zones[0].regionId!)!,
      destination: byId.get(zones[1].regionId!)!,
    },
    taxConfig: config.tax,
    calculationVersion: VERSION,
    configuredSurcharges,
  });
  const modulePricing = await currentModulePricePolicy(selected.businessModuleId);
  calculation = withModuleDeliveryPricing(calculation, modulePricing, config.tax.enabled);
  let parcelCoupon;
  if (input.couponCode) {
    if (scope?.ownerType !== "CUSTOMER") throw new PlatformError("PARCEL_COUPON_SIGN_IN_REQUIRED", "Sign in as a customer to use a parcel coupon.", 403);
    const applied = await quoteParcelCoupon(input.couponCode, scope.ownerId, calculation);
    calculation = applied.calculation;
    parcelCoupon = applied.snapshot;
  }
  const snapshot = pricingInputSnapshot(bookingInput);
  const owner = await guestQuoteOwner(true);
  const quote = await prisma.pricingQuote.create({
    data: {
      ownerType: "CUSTOMER",
      ownerId: owner!,
      storeId: scope?.ownerType === "STORE" ? scope.ownerId : null,
      deliveryType: bookingInput.deliveryType,
      currency: "ZAR",
      calculationVersion: VERSION,
      inputHash: hashPricingInput(snapshot),
      inputSnapshot: snapshot,
      ruleSnapshot: {
        serviceKey: selected.stableKey,
        configurationId: selected.id,
        businessModuleId: selected.businessModuleId ?? null,
        modulePricing,
        version: selected.version,
        parcelSize: input.parcelSize,
        parcelProfileId: parcelProfile.id,
        parcelProfileVersion: parcelProfile.versionNumber,
        tariff,
        personalizedRate: personalRate ? personalizedDeliveryRateSnapshot(personalRate) : null,
      },
      regionSnapshot: {
        originRegionId: zones[0].regionId,
        destinationRegionId: zones[1].regionId,
      },
      taxSnapshot: {
        rate: calculation.taxRate.toString(),
        amount: calculation.taxAmount.toFixed(2),
      },
      metadata: {
        serviceName: selected.displayName,
        turnaround: selected.turnaround,
        collectionSchedule: selected.collectionSchedule ?? null,
        bookingInput,
        ...(scope?.ownerType === "STORE" ? { storePickupAtQuote: input.pickupAddress } : {}),
        routeSummary: route.route.routeSummary,
        commercialSurcharges: commercialSurchargeSnapshot(configuredSurcharges),
        personalizedRateApplied: Boolean(personalRate),
        ...(parcelCoupon ? { parcelCoupon } : {}),
      },
      distanceMeters: route.route.distanceMeters,
      durationSeconds: route.route.durationSeconds,
      routeProvider: route.route.provider,
      originRegionId: zones[0].regionId,
      destinationRegionId: zones[1].regionId,
      rawDistanceKm: calculation.rawDistanceKm,
      billableDistanceKm: calculation.billableDistanceKm,
      subtotal: calculation.subtotal,
      taxRate: calculation.taxRate,
      taxAmount: calculation.taxAmount,
      total: calculation.total,
      expiresAt: new Date(Date.now() + config.quoteTtlMinutes * 60000),
      lineItems: {
        create: calculation.lineItems.map((i) => ({
          code: i.code,
          label: i.label,
          quantity: i.quantity,
          unitRate: i.unitRate,
          amount: i.amount,
          currency: "ZAR",
          metadata: i.metadata as Prisma.InputJsonValue | undefined,
        })),
      },
    },
    include: { lineItems: true },
  });
  return {
    ...toQuoteDto(quote),
    serviceName: selected.displayName,
    personalizedRateApplied: Boolean(personalRate),
    turnaround: selected.turnaround,
    collectionSchedule: selected.collectionSchedule ?? null,
    parcelSize: input.parcelSize,
    pickupSummary: input.pickupAddress.line1,
    dropoffSummary: input.dropoffAddress.line1,
  };
}
export async function readPublicQuote(id: string, userId?: string) {
  const guest = await guestQuoteOwner();
  const owners = [guest, userId].filter((v): v is string => !!v);
  const quote = await prisma.pricingQuote.findFirst({
    where: { id, ownerId: { in: owners }, calculationVersion: VERSION },
    include: { lineItems: true },
  });
  if (!quote)
    throw new PlatformError("QUOTE_NOT_FOUND", "Quote not found.", 404);
  if (quote.status !== "ACTIVE" || quote.expiresAt <= new Date())
    throw new PlatformError(
      "QUOTE_EXPIRED",
      "This quote has expired. Request a new one.",
      409,
    );
  return quote;
}
