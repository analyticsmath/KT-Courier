import { evaluateRetentionPolicyCoverage, RETENTION_POLICY_OPTIONS } from "@/lib/retention/retention-policy-coverage";
import { isScopedDigitalProfile } from "@/services/release-authority/src/launch-profiles.mjs";
import { prisma } from "@/lib/db/prisma";
import { resolveCommercialLaunchProfile } from "@/lib/runtime/commercial-launch-profile";
import { evaluateCodPolicyReadiness } from "@/lib/production-readiness/cod-readiness";
import { applyReleaseAndParityGuardsToEntries } from "@/lib/production-readiness/readiness-guards";
import {
  reconcileBoardWithCapabilityMatrix,
  resolveExcludedCapabilityMatrixKeys,
  PARCEL_DIGITAL_DEFERRED_REGISTER_KEYS,
  MARKETPLACE_DIGITAL_DEFERRED_REGISTER_KEYS,
} from "@/lib/production-readiness/reconciliation";
import {
  readGovernedCommerceControlState,
  readGovernedCommercialLaunchScope,
  readOptionalModuleActivation,
  type OptionalCommercialCapabilityKey,
} from "@/lib/governance/commercial-scope";
import { getControlledAcceptanceStatus } from "@/lib/payments/controlled-acceptance.service";
import { diagnoseStorefrontProjectionEligibility } from "@/lib/production-readiness/storefront-diagnostics";
import {
  buildConvergenceSummary,
  buildExecutableClosurePlan,
  matchesParityTargets,
  runtimeParityTargets,
} from "@/lib/production-readiness/closure-prefill";

export { reconcileBoardWithCapabilityMatrix };
import { checkReadiness } from "@/lib/health/checks";
import { getIntegrationRegistry } from "@/lib/security/integration-registry";
import { regionBoundaryIssues } from "@/lib/maps/region-boundaries";
import { evaluateCoverageEvidence } from "./coverage-evidence";
import { getActiveParcelProfiles } from "@/lib/commercial/configuration.service";
import { effectiveParcelHandlingPolicy } from "@/lib/services/parcel-handling.service";
import { parcelClassifications } from "@/lib/commercial/parcel-handling-contract";
import { usableParcelProfiles } from "@/lib/commercial/parcel-profiles";
import { resolvePaystackConfiguration } from "@/lib/payments/providers/paystack/paystack-config";
import { BankInstructionsSchema, readBankInstructions } from "@/lib/client-platform/driver-cash.service";
import {
  PRODUCTION_READINESS_REPAIR_LINKS,
  capability,
  configurationCapability,
  paymentProviderConfigurationCapability,
  type Capability,
} from "./contracts";
import { marketplaceCourierTariffPolicy } from "@/lib/marketplace-checkout/courier-tariff-policy";
import { listDeliveryMatrices } from "@/lib/marketplace-checkout/delivery-policy-configuration";
import { needsIndependentReview } from "./acceptance-keys";
import { acceptanceKeys, listAcceptanceEvidence, evidenceIsCurrent } from "./evidence";
import { listQaFunctionalAcceptanceEvidence } from "./qa-functional-evidence";
import { readParcelEngineeringEvidence, projectWorkflowEngineeringReadiness } from "./parcel-engineering-evidence";
import { readLivePaystackConnectivity } from "./paystack-connectivity";
import { requiredDomainNotificationDefinitions } from "@/lib/notifications/required-domain-definitions";
import { evaluateProcessorEvidence } from "./processor-evidence";
import { buildCapabilityMatrix } from "./capability-matrix.service";
import {
  evaluateCourierCommissionPlanCoverage,
  evaluateMarketplaceStoreCommissionPlanCoverage,
  loadCommerciallyEligibleMarketplaceStoreIds,
} from "./commission-plan-coverage";
import { evaluateRequiredNotificationGovernance, partitionLaunchNotifications } from "./notification-governance";
import { verifyEnvironmentSchema } from "@/lib/runtime/env-schema-verifier";
import { evaluateCommerceActivation } from "@/lib/runtime/commerce-activation";
import { resolveVerifiedCommercialReleaseAuthorization } from "@/lib/runtime/commercial-release-authority.server";
import type { AcceptanceRecord } from "./evidence";

const processorJobs = ["apply-paystack-webhook-events", "consume-verified-payment-events"] as const;

export async function getProductionReadiness() {
  const now = new Date();
  const [
    health,
    releaseAuthorization,
    commercialLaunchScope,
    commerceControl,
    subscriptionsActivation,
    promotersActivation,
    advertisingActivation,
    controlledAcceptance,
    storefrontEligibility,
    parcelEngineering,
    paystackConnectivity,
  ] = await Promise.all([
    checkReadiness(),
    resolveVerifiedCommercialReleaseAuthorization({ bypassCache: true }).catch(() => null),
    readGovernedCommercialLaunchScope({ db: prisma, now }),
    readGovernedCommerceControlState({ db: prisma }),
    readOptionalModuleActivation("SUBSCRIPTIONS", { db: prisma, now }),
    readOptionalModuleActivation("PROMOTERS", { db: prisma, now }),
    readOptionalModuleActivation("ADVERTISING", { db: prisma, now }),
    getControlledAcceptanceStatus({ db: prisma, now }).catch(() => null),
    diagnoseStorefrontProjectionEligibility(prisma, now).catch(() => null),
    readParcelEngineeringEvidence(),
    readLivePaystackConnectivity(),
  ]);
  const optionalActivationByCapability = {
    SUBSCRIPTIONS: subscriptionsActivation,
    PROMOTERS: promotersActivation,
    ADVERTISING: advertisingActivation,
  } as const;
  const entries: Capability[] = [
    configurationCapability("database", health.database === "reachable", "Database reachability probe.", "ENGINEERING"),
    configurationCapability("redis", health.redis.configured && health.redis.connected, "Distributed controls connectivity probe.", "ENGINEERING"),
  ];
  const runtimeProfile = resolveCommercialLaunchProfile();
  const parcelScopeApproved = commercialLaunchScope.mode === "PARCEL_DIGITAL_V1" && commercialLaunchScope.approved;
  const marketplaceScopeApproved = commercialLaunchScope.mode === "MARKETPLACE_DIGITAL_V1" && commercialLaunchScope.approved;
  const digitalScopeApproved = parcelScopeApproved || marketplaceScopeApproved;
  const matched = isScopedDigitalProfile(runtimeProfile) && runtimeProfile === commercialLaunchScope.mode && digitalScopeApproved && commercialLaunchScope.readAvailable !== false;
  const deferredKeys = new Set<string>(matched
    ? parcelScopeApproved ? PARCEL_DIGITAL_DEFERRED_REGISTER_KEYS : MARKETPLACE_DIGITAL_DEFERRED_REGISTER_KEYS
    : []);
  if (isScopedDigitalProfile(runtimeProfile) || isScopedDigitalProfile(commercialLaunchScope.mode) || runtimeProfile === "INVALID") {
    entries.push(capability(
      "commercial_launch_profile",
      matched ? "READY" : digitalScopeApproved ? "BLOCKED_CONFIGURATION" : "BLOCKED_HUMAN_APPROVAL",
      matched ? (marketplaceScopeApproved ? "MARKETPLACE_DIGITAL_SCOPE_APPROVED" : "PARCEL_DIGITAL_SCOPE_APPROVED") : digitalScopeApproved ? "RELEASE_AUTHORIZATION_SCOPE_MISMATCH" : runtimeProfile === "MARKETPLACE_DIGITAL_V1" || commercialLaunchScope.mode === "MARKETPLACE_DIGITAL_V1" ? "MARKETPLACE_SCOPE_INDEPENDENT_APPROVAL_REQUIRED" : "PARCEL_SCOPE_INDEPENDENT_APPROVAL_REQUIRED",
      matched
        ? "Digital launch scope is independently approved. A matching signed operating grant and all in-scope evidence remain required."
        : "The configured launch profile and independently approved commercial scope must agree. No scope approval or operating grant is created automatically.",
      "ADMIN_REVIEW",
      { runtimeProfile, scopeVersion: commercialLaunchScope.version, approved: commercialLaunchScope.approved },
    ));
  }
  const paystack = resolvePaystackConfiguration(process.env, { releaseAuthorization, now }).state;
  const paymentConfig = paymentProviderConfigurationCapability(paystack);
  entries.push({ ...paymentConfig, evidence: { ...paymentConfig.evidence, credentialConnectivity: paystackConnectivity.status, connectivityObservedAt: paystackConnectivity.observedAt, transactionAcceptanceInferred: false } });
  const providers = getIntegrationRegistry({ releaseAuthorization });
  for (const [key, id] of [["email_provider", "resend-email"], ["google_maps_browser", "google-maps-browser"], ["google_maps_server", "google-maps-server"], ["private_media_storage", "object-storage"]]) {
    const provider = providers.find((p) => p.id === id);
    entries.push(configurationCapability(key, provider?.readiness === "LIVE_READY", "Provider configuration must be eligible for this production runtime."));
  }
  entries.push(configurationCapability("cloudinary_media", process.env.CATALOG_MEDIA_DELIVERY === "cloudinary" && ["CLOUDINARY_CLOUD_NAME", "CLOUDINARY_API_KEY", "CLOUDINARY_API_SECRET"].every((key) => !!process.env[key]?.trim()), "Cloudinary delivery and write configuration."));
  const { reportingRuntimeStorageStatus } = await import("@/lib/reporting/activation");
  entries.push(configurationCapability("report_artifact_storage", reportingRuntimeStorageStatus().configured, "Persistent S3-compatible or Cloudinary private report artifact configuration."));

  async function probe(key: string, fn: () => Promise<Capability>) {
    try { entries.push(await fn()); }
    catch { entries.push(capability(key, "BLOCKED_CONFIGURATION", "READINESS_PROBE_FAILED", "Evidence could not be read. Investigate database/schema or configuration availability.", "ENGINEERING")); }
  }
  // Read the shared snapshot once, after slow provider checks. A heartbeat
  // written during this request must not be compared with its start time.
  const heartbeatRow = await prisma.systemSetting?.findUnique?.({
    where: { key: "production_processor_heartbeat" }, select: { value: true },
  }).catch(() => null) ?? null;
  const heartbeatObservedAt = new Date();
  for (const [key, job] of [["paystack_webhook_processing", processorJobs[0]], ["payment_event_processor", processorJobs[1]]] as const) {
    await probe(key, async () => {
      const run = await prisma.operationalProcessorRun.findFirst({ where: { jobName: job }, orderBy: { startedAt: "desc" }, select: { status: true, completedAt: true, startedAt: true, itemsRetried: true, itemsReconciled: true } });
      const heartbeat = heartbeatRow?.value as Parameters<typeof evaluateProcessorEvidence>[0];
      const result = evaluateProcessorEvidence(heartbeat, job, heartbeatObservedAt);
      const summary = result.reason === "PROCESSOR_WORKER_BLOCKED"
        ? "This processor completed its recent cycle, but the operations worker has unresolved readiness blockers. Review the worker blockers and store-order reconciliation before launch."
        : "Processor cycle must have a recent successful durable run without pending retries.";
      return capability(key, result.healthy ? "READY" : "BLOCKED_CONFIGURATION", result.reason, summary, "ENGINEERING", { status: run?.status ?? "NO_RUN", cycleStatus: result.cycleStatus, recent: result.fresh, workerBlockers: result.blockers, retryCount: run?.itemsRetried ?? 0, reconciliationCount: run?.itemsReconciled ?? 0 });
    });
  }
  await probe("courier_services", async () => {
    const count = await prisma.deliveryServiceDefinition.count({ where: { status: "ACTIVE", effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] } });
    return capability("courier_services", count ? "READY" : "BLOCKED_CONFIGURATION", count ? "ACTIVE_SERVICES" : "NO_ACTIVE_SERVICE", "Current effective courier service definitions.", "OPERATIONS", { activeCount: count });
  });
  await probe("operational_coverage", async () => {
    const regions = await prisma.deliveryRegion.findMany({ where: { active: true, pricingEnabled: true }, select: { id: true, coverageMode: true, province: true, centerLat: true, centerLng: true, coverageRadiusKm: true, maxDistanceKm: true } });
    const coverage = evaluateCoverageEvidence(regions);
    return capability("operational_coverage", coverage.ready ? "READY" : "BLOCKED_EXTERNAL_INPUT", coverage.ready ? "BOUNDARIES_CONFIGURED" : regions.length ? "REGION_BOUNDARIES_INCOMPLETE" : "NO_OPERATIONAL_REGION", "Every active province requires a usable pricing region. Incomplete overlapping regions remain visible for operations review.", "OPERATIONS", { activeCount: regions.length, usableCount: coverage.usable.length, unavailableProvinces: coverage.unavailableProvinces, incompleteRegionIds: coverage.incomplete.map((r) => r.id), missingFields: coverage.incomplete.map((r) => `${r.id}: ${regionBoundaryIssues(r).join(", ")}`) });
  });
  await probe("parcel_profiles", async () => {
    const profiles = usableParcelProfiles(await getActiveParcelProfiles(now));
    const missing = ["SMALL", "MEDIUM", "LARGE"].filter((size) => !profiles.some((p) => p.stableKey === size));
    return capability("parcel_profiles", missing.length ? "BLOCKED_HUMAN_APPROVAL" : "READY", missing.length ? "PARCEL_OPERATIONAL_APPROVAL_REQUIRED" : "ACTIVE_PARCEL_PROFILES", "Draft examples are not production acceptance limits.", "OPERATIONS", { missingSizes: missing });
  });
  await probe("parcel_handling_policy", async () => {
    const policy = await effectiveParcelHandlingPolicy(prisma, now);
    const allowed = parcelClassifications(policy?.packagingRequirements);
    const ready = policy != null && allowed.length > 0;
    return capability("parcel_handling_policy", ready ? "READY" : "BLOCKED_HUMAN_APPROVAL",
      ready ? "ACTIVE_PARCEL_HANDLING_POLICY" : "PARCEL_HANDLING_POLICY_UNAVAILABLE",
      ready ? "Current parcel handling rules specify permitted contents and packaging requirements."
        : "Publish an effective parcel handling policy with permitted contents categories before accepting direct parcel bookings.",
      "OPERATIONS", { policyVersion: policy?.versionNumber ?? null, permittedCategoryCount: allowed.length });
  });
  const commissionPlanReadSelect = {
    subjectType: true,
    scopeKey: true,
    currency: true,
    status: true,
    basisType: true,
    effectiveFrom: true,
    effectiveUntil: true,
    calculationVersion: true,
    createdByUserId: true,
    approvedByUserId: true,
    approvedAt: true,
    rules: {
      select: {
        id: true,
        ruleCode: true,
        allocationType: true,
        beneficiaryType: true,
        calculationMethod: true,
        rateBasisPoints: true,
        fixedAmount: true,
        minimumAmount: true,
        maximumAmount: true,
        priority: true,
        isRequired: true,
      },
    },
  } as const;

  await probe("approved_commission_plan", async () => {
    const plans = await prisma.commissionPlan.findMany({
      where: {
        currency: "ZAR",
        status: "ACTIVE",
        effectiveFrom: { lte: now },
        OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: now } }],
        subjectType: "COURIER_ORDER",
        scopeKey: "GLOBAL:COURIER_ORDER",
      },
      select: commissionPlanReadSelect,
    });
    const coverage = evaluateCourierCommissionPlanCoverage({ now, plans });
    return capability(
      "approved_commission_plan",
      coverage.ready ? "READY" : "BLOCKED_EXTERNAL_INPUT",
      coverage.reasonCode,
      coverage.summary,
      "FINANCE",
      coverage.evidence,
    );
  });

  await probe("marketplace_commission_plan_coverage", async () => {
    const { commerciallyEligibleStoreIds } = await loadCommerciallyEligibleMarketplaceStoreIds(prisma, now);
    const plans = commerciallyEligibleStoreIds.length > 0
      ? await prisma.commissionPlan.findMany({
          where: {
            currency: "ZAR",
            status: "ACTIVE",
            effectiveFrom: { lte: now },
            OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: now } }],
            subjectType: "MARKETPLACE_STORE_ORDER",
            scopeKey: { in: commerciallyEligibleStoreIds.map((id) => `STORE:${id}`) },
          },
          select: commissionPlanReadSelect,
        })
      : [];
    const coverage = evaluateMarketplaceStoreCommissionPlanCoverage({
      now,
      activeStoreIds: commerciallyEligibleStoreIds,
      plans,
    });
    return capability(
      "marketplace_commission_plan_coverage",
      coverage.ready ? "READY" : "BLOCKED_HUMAN_APPROVAL",
      coverage.reasonCode,
      coverage.summary,
      "FINANCE",
      coverage.evidence,
    );
  });

  // Launch scope policy: Subscriptions, promoter recruitment, and paid advertising
  // are out of initial launch scope per client authority decision record (2026-10-16).
  for (const [key, capabilityKey, load, programLabel] of [
    ["store_subscription_configuration", "SUBSCRIPTIONS", () => prisma.subscriptionPlanVersion.count({ where: { status: "ACTIVE", approvedAt: { not: null }, effectiveFrom: { lte: now }, OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: now } }] } }), "Store subscription program"],
    ["promoter_commercial_configuration", "PROMOTERS", () => prisma.promoterProgramVersion.count({ where: { status: "ACTIVE", approvedAt: { not: null }, startsAt: { lte: now }, OR: [{ endsAt: null }, { endsAt: { gt: now } }] } }), "Promoter recruitment and payouts"],
    ["advertising_package_configuration", "ADVERTISING", () => prisma.advertisingRateCardVersion.count({ where: { status: "ACTIVE", approvedAt: { not: null }, effectiveFrom: { lte: now }, OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: now } }] } }), "Paid advertising rate cards"],
  ] as readonly [string, OptionalCommercialCapabilityKey, () => Promise<number>, string][]) {
    await probe(key, async () => {
      const count = await load();
      const excludedByScope = commercialLaunchScope.excludedCapabilities.includes(capabilityKey);
      if (excludedByScope) {
        if (count > 0) {
          return capability(
            key,
            "BLOCKED_CONFIGURATION",
            "COMMERCIAL_SCOPE_CONFLICT",
            `${programLabel} has ${count} active version(s) configured in the database, but this program is excluded from launch scope by policy. Either retire the active versions or formally update the launch scope.`,
            "CLIENT",
            { approvedEffectiveCount: count, launchScope: "EXCLUDED_BY_POLICY_v1" }
          );
        }
        return capability(
          key,
          "DISABLED_BY_POLICY",
          "COMMERCIAL_PROGRAM_INACTIVE_BY_POLICY",
          `${programLabel} is an inactive optional commercial program outside initial delivery and marketplace launch scope.`,
          "CLIENT",
          { approvedEffectiveCount: 0, launchScope: "EXCLUDED_BY_POLICY_v1" }
        );
      }

      const modActivation = optionalActivationByCapability[capabilityKey];
      if (!modActivation.runtimeConfigured) {
        return capability(
          key,
          "BLOCKED_CONFIGURATION",
          modActivation.blockerCode ?? "COMMERCIAL_PROGRAM_RUNTIME_UNCONFIGURED",
          modActivation.summary,
          "ENGINEERING",
          { approvedEffectiveCount: count, launchScope: commercialLaunchScope.scopeLabel, activationStatus: modActivation.status, runtimeConfigured: false },
        );
      }
      if (!modActivation.approved) {
        return capability(
          key,
          "BLOCKED_HUMAN_APPROVAL",
          modActivation.blockerCode ?? `${capabilityKey}_APPROVAL_REQUIRED`,
          `${programLabel} is included in the governed commercial launch scope and requires independent dual-control module approval.`,
          "CLIENT",
          { approvedEffectiveCount: count, launchScope: commercialLaunchScope.scopeLabel, activationStatus: modActivation.status },
        );
      }
      if (count <= 0) {
        return capability(
          key,
          "BLOCKED_CONFIGURATION",
          "COMMERCIAL_PROGRAM_CONFIGURATION_REQUIRED",
          `${programLabel} is in governed launch scope (${commercialLaunchScope.scopeLabel}) and approved, but active commercial programme configuration is missing.`,
          "CLIENT",
          { approvedEffectiveCount: count, launchScope: commercialLaunchScope.scopeLabel, runtimeConfigured: modActivation.runtimeConfigured },
        );
      }
      return capability(
        key,
        "READY",
        "COMMERCIAL_PROGRAM_ACTIVE",
        `${programLabel} is included in governed launch scope, independently approved, and active.`,
        "CLIENT",
        { approvedEffectiveCount: count, launchScope: commercialLaunchScope.scopeLabel },
      );
    });
  }

  await probe("cod_policy", async () => {
    // The owner-approved initial COD model is a 50% digital deposit plus 50%
    // driver cash on explicitly scoped personal parcel routes. Store-specific
    // legacy drafts and full-COD policies do not satisfy this launch gate.
    const rows = await prisma.paymentMethodPolicy.findMany({ where: {
      status: "ACTIVE", mode: "DEPOSIT_PLUS_COD", storeId: null, orderType: "PARCEL_DOCUMENT",
      effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
    } });
    const bank = await prisma.systemSetting.findUnique({ where: { key: "client_cash_deposit_bank" }, select: { value: true, updatedAt: true } });
    const bankParsed = bank ? BankInstructionsSchema.safeParse(bank.value) : null;
    const bankValid = !!bankParsed?.success;
    const [services, regions] = await Promise.all([
      prisma.deliveryServiceDefinition.findMany({
        where: { status: "ACTIVE" },
        select: { stableKey: true, status: true, effectiveFrom: true, effectiveTo: true },
      }),
      prisma.deliveryRegion.findMany({
        select: {
          id: true,
          active: true,
          pricingEnabled: true,
          province: true,
          coverageMode: true,
          centerLat: true,
          centerLng: true,
          coverageRadiusKm: true,
          maxDistanceKm: true,
        },
      }),
    ]);
    const activeServicesByKey = new Map(services.map((s) => [s.stableKey, s]));
    const regionsById = new Map(regions.map((r) => [r.id, r]));
    const bankMeta = (bank?.value && typeof bank.value === "object" ? bank.value : null) as { updatedByUserId?: string } | null;
    const { eligible, rejectedReasons } = evaluateCodPolicyReadiness(rows, {
      activeServicesByKey,
      regionsById,
      bank: {
        valid: bankValid,
        updatedAtIso: bank?.updatedAt.toISOString() ?? null,
        updatedByUserId: typeof bankMeta?.updatedByUserId === "string" ? bankMeta.updatedByUserId : null,
      },
      now,
    });
    return capability("cod_policy", eligible.length ? "READY" : "BLOCKED_EXTERNAL_INPUT", eligible.length ? "COD_SCOPED_APPROVAL_CURRENT" : "COD_APPROVED_SCOPE_MISSING", "Eligible personal parcel cash requires an independently reviewed online deposit and driver cash split, initially 50/50, an approved service, area, cash limit and unchanged remittance instructions. Full COD and store-specific policies do not satisfy this launch gate.", "FINANCE", { scopedPolicyCount: eligible.length, rejectedPolicyCount: rejectedReasons.length, rejectedPolicyReasons: rejectedReasons.map((r) => r.reason) });
  });
  await probe("cod_remittance", async () => {
    const configured = !!await readBankInstructions(); const approved = entries.find((e) => e.key === "cod_policy")?.status === "READY";
    return capability("cod_remittance", configured && approved ? "READY" : configured ? "BLOCKED_HUMAN_APPROVAL" : "BLOCKED_EXTERNAL_INPUT", configured && approved ? "COD_REMITTANCE_CURRENT" : "COD_REMITTANCE_APPROVAL_REQUIRED", "Secure banking instructions and settlement timing require finance approval; no bank details are displayed.", "FINANCE");
  });
  await probe("notification_governance", async () => {
    const { required, deferred } = partitionLaunchNotifications(
      requiredDomainNotificationDefinitions, matched ? runtimeProfile : null,
    );
    const [routes, routeVersions, templateRoots, templateVersions, policies] = await Promise.all([
      prisma.notificationEventRoute.findMany(),
      prisma.notificationEventRouteVersion.findMany({ where: { status: "ACTIVE" } }),
      prisma.notificationTemplate.findMany(),
      prisma.notificationTemplateVersion.findMany(),
      prisma.notificationRecipientPolicyVersion.findMany(),
    ]);
    const records = { routes, routeVersions, templateRoots, templateVersions, recipientPolicyVersions: policies };
    const governance = evaluateRequiredNotificationGovernance({ required, ...records });
    if (deferred.length) {
      const { missingDomains } = evaluateRequiredNotificationGovernance({ required: deferred, ...records });
      if (missingDomains.length) {
        deferredKeys.add("deferred_notification_routes");
        entries.push(capability(
          "deferred_notification_routes", "BLOCKED_HUMAN_APPROVAL", "DEFERRED_NOTIFICATION_ROUTES_MISSING",
          "Complete the missing notification templates, recipient policies and routes before expanding the approved digital launch.",
          "ADMIN_REVIEW", { missingDomains },
        ));
      }
    }
    const notificationGateSpecs = [
      ["notification_templates", governance.missingTemplates, governance.templateDifferences, "NOTIFICATION_TEMPLATE_PUBLICATION_REQUIRED", "Every required notification domain needs a current approved and published template."],
      ["notification_recipient_policy", governance.missingRecipientPolicies, governance.recipientPolicyDifferences, "NOTIFICATION_RECIPIENT_POLICY_APPROVAL_REQUIRED", "Every required notification domain needs a current independently governed recipient policy."],
      ["notification_routes", governance.missingRoutes, governance.routeDifferences, "NOTIFICATION_ROUTE_ACTIVATION_REQUIRED", "Every required notification domain needs one active route referencing its current approved template and recipient policy."],
    ] as const;
    for (const [key, missing, differences, reasonCode, summary] of notificationGateSpecs) {
      entries.push(capability(key, missing.length ? "BLOCKED_HUMAN_APPROVAL" : "READY", missing.length ? reasonCode : "ACTIVE_DOMAIN_GOVERNANCE", summary, "ADMIN_REVIEW", { missingDomains: missing, perEventRepairDetails: differences }));
    }

    // Precise checks for payment, refund, and marketplace notification routes and delivery adapters
    const coreDomains = ["COURIER_ORDER", "DISPATCH", "PAYMENT", "REFUND", "MARKETPLACE", "STORE_ORDERS"];
    const missingCoreDomainRoutes = required
      .filter((e) => coreDomains.includes(e.sourceAuthority) && governance.missingDomains.includes(`${e.sourceAuthority}:${e.eventType}`))
      .map((e) => `${e.sourceAuthority}:${e.eventType}`);

    const emailProviderReady = entries.find((e) => e.key === "email_provider")?.status === "READY";
    const notificationApproved = process.env.NOTIFICATION_PRODUCTION_VALIDATION_APPROVED === "true";

    if (missingCoreDomainRoutes.length > 0) {
      return capability(
        "notification_domain_engineering",
        "BLOCKED_CONFIGURATION",
        "NOTIFICATION_DOMAIN_ROUTES_MISSING",
        `Active routes with published templates are missing for core transactional domains: ${missingCoreDomainRoutes.slice(0, 3).join(", ")}${missingCoreDomainRoutes.length > 3 ? "..." : ""}`,
        "ENGINEERING",
        { missingCoreDomains: missingCoreDomainRoutes, emailProviderReady }
      );
    }

    if (!emailProviderReady) {
      return capability(
        "notification_domain_engineering",
        "BLOCKED_CONFIGURATION",
        "NOTIFICATION_EMAIL_PROVIDER_UNCONFIGURED",
        "Email delivery provider (Resend) credentials and sender domain are not fully verified in this runtime.",
        "ENGINEERING",
        { emailProviderReady: false }
      );
    }

    if (!notificationApproved) {
      return capability(
        "notification_domain_engineering",
        "BLOCKED_LIVE_ACCEPTANCE",
        "NOTIFICATION_PRODUCTION_VALIDATION_REQUIRED",
        "Courier, payment, refund, and marketplace notification adapters and route governance are complete. An authorized administrator can test their own verified email from the email diagnostics page while business-event delivery stays locked. Enable delivery only after genuine provider acceptance and authorization.",
        "ENGINEERING",
        { emailProviderReady: true, missingCoreDomainsCount: 0 }
      );
    }

    return capability(
      "notification_domain_engineering",
      "READY",
      "NOTIFICATION_DOMAINS_ACTIVE",
      "Core courier, payment, refund, and marketplace notification routes, templates, and delivery adapters are active.",
      "ENGINEERING",
      { emailProviderReady: true, missingCoreDomainsCount: 0 }
    );
  });
  await probe("marketplace_delivery_fee_matrix", async () => {
    const courierPolicy = await marketplaceCourierTariffPolicy();
    if (courierPolicy) {
      const service = await prisma.deliveryServiceDefinition.findFirst({ where: { stableKey: courierPolicy.defaultServiceKey, status: "ACTIVE", effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] }, select: { id: true } });
      return capability("marketplace_delivery_fee_matrix", service ? "READY" : "BLOCKED_CONFIGURATION", service ? "APPROVED_MARKETPLACE_COURIER_TARIFFS" : "MARKETPLACE_COURIER_SERVICE_UNAVAILABLE", "Marketplace uses the configured existing courier tariffs; a separate fee matrix is not required for this pricing model.", "OPERATIONS", { pricingModel: "COURIER_TARIFFS", serviceKey: courierPolicy.defaultServiceKey });
    }
    const matrices = await listDeliveryMatrices();
    const current = matrices.find((m) => m.status === "ACTIVE" && m.approvedByUserId && m.approvedByUserId !== m.createdByUserId && m.approvedAt && new Date(m.effectiveFrom) <= now && (!m.effectiveTo || new Date(m.effectiveTo) > now));
    return capability("marketplace_delivery_fee_matrix", current ? "READY" : "BLOCKED_EXTERNAL_INPUT", current ? "APPROVED_MARKETPLACE_MATRIX" : "APPROVED_MARKETPLACE_MATRIX_REQUIRED", "Marketplace delivery uses explicit approved tariff bands. Missing parcel classification permits only an explicitly authored ANY-size rule.", "CLIENT", { activeVersion: current?.version ?? null });
  });
  const releaseSha = process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.VERCEL_GIT_COMMIT_SHA;
  let acceptanceRecords: readonly AcceptanceRecord[] = [];
  await probe("acceptance_evidence", async () => {
    const records = await listAcceptanceEvidence();
    acceptanceRecords = records;
    for (const key of acceptanceKeys) {
      const record = records.find((r) => r.evidence.key === key);
      const differentDeployment = record?.evidence.kind === "PARITY" && record.evidence.releaseSha === releaseSha
        && !matchesParityTargets(record, runtimeParityTargets(process.env, releaseAuthorization?.deployments));
      const current = !differentDeployment && evidenceIsCurrent(record, releaseSha, now);
      const awaitingReview = !differentDeployment && record && needsIndependentReview(record) && !!releaseSha && record.evidence.releaseSha === releaseSha &&
        new Date(record.evidence.observedAt) <= now && new Date(record.evidence.expiresAt) > now;
      const engineering = ["current_ci_certification", "production_deployment_sha_parity"].includes(key);
      const status = current ? "READY" : awaitingReview ? "BLOCKED_HUMAN_APPROVAL" : engineering ? "BLOCKED_CONFIGURATION" : "BLOCKED_LIVE_ACCEPTANCE";
      const reasonCode = current ? "CURRENT_APPROVED_EVIDENCE"
        : awaitingReview ? "INDEPENDENT_REVIEW_REQUIRED"
          : differentDeployment ? "EVIDENCE_DEPLOYMENT_MISMATCH"
          : key === "production_deployment_sha_parity" && !record ? "PROTECTED_DATA_AUDIT_REQUIRED"
            : key === "current_ci_certification" && !record ? "CURRENT_SHA_CI_CERTIFICATION_REQUIRED"
          : record?.status === "REVOKED" ? "EVIDENCE_REVOKED"
            : record && releaseSha && record.evidence.releaseSha !== releaseSha ? "EVIDENCE_RELEASE_SHA_MISMATCH"
              : record && new Date(record.evidence.expiresAt) <= now ? "EVIDENCE_EXPIRED"
                : "RELEASE_BOUND_EVIDENCE_REQUIRED";
      const summary = current
        ? "Independent approval is current for this release."
        : awaitingReview
          ? "The evidence is saved for this release. A different authorized administrator must review it."
          : differentDeployment
            ? "The deployment changed without a new commit. Capture a fresh protected-data audit and verify all current deployment IDs before review."
          : key === "production_deployment_sha_parity" && !record
            ? "Verify Vercel and the Railway web, operations and query deployments, attach a fresh protected-data audit and obtain independent review."
            : key === "current_ci_certification" && !record
              ? "Run the current exact-SHA certification, record the successful workflow evidence and obtain independent review."
          : key === "payment_integration_acceptance"
            ? "Verified provider sandbox transactions qualify for payment integration acceptance; no real-money test charge is required. Evidence must match this release and be independently reviewed."
            : record?.status === "APPROVED" && record.evidence.releaseSha !== releaseSha
              ? "The approved evidence is tied to a different release. Record and independently review evidence for the deployed SHA."
              : "Record genuine evidence for this release, then obtain independent review. Expired or different-release evidence cannot unblock launch.";
      entries.push(capability(key, status, reasonCode, summary, engineering ? "ENGINEERING" : key.includes("driver") || key === "pod_otp_acceptance" ? "OPERATIONS" : "FINANCE", { version: record?.version ?? 0, evidenceStatus: record?.status ?? "MISSING", currentRelease: !!releaseSha && record?.evidence.releaseSha === releaseSha, ...(key === "payment_integration_acceptance" ? { credentialConnectivity: paystackConnectivity.status, connectivityObservedAt: paystackConnectivity.observedAt, transactionAcceptanceInferred: false } : {}) }));
    }
    return capability("acceptance_evidence", "READY", "EVIDENCE_STORE_READABLE", "Evidence register is readable; each release acceptance gate is evaluated separately.", "ADMIN_REVIEW");
  });
  for (const key of [...acceptanceKeys, "notification_templates", "notification_recipient_policy", "notification_routes"]) {
    if (!entries.some((e) => e.key === key)) entries.push(capability(key, "BLOCKED_CONFIGURATION", "READINESS_PROBE_FAILED", "Required evidence could not be read; investigate schema and configuration availability.", "ENGINEERING"));
  }
  const [referralSettingRow, storeOrderPolicyRow, activePrivacyPolicyRows, reportingActivation, developerApiActivation] = await Promise.all([
    prisma.systemSetting?.findUnique?.({ where: { key: "referral.reward_issuing_enabled" }, select: { type: true, value: true } }).catch(() => null) ?? null,
    (prisma as unknown as { storeOrderOperationalPolicy?: { findFirst?: (args: unknown) => Promise<{ id: string } | null> } }).storeOrderOperationalPolicy?.findFirst?.({
      where: { status: "ACTIVE", effectiveFrom: { lte: now }, OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: now } }] },
      select: { id: true },
    }).catch(() => null) ?? null,
    prisma.retentionPolicyVersion.findMany({
      where: {
        dataClass: { in: RETENTION_POLICY_OPTIONS.map(option => option.dataClass) },
        status: "ACTIVE",
        effectiveAt: { lte: now },
      },
      select: { dataClass: true, action: true, status: true, legalReviewStatus: true, version: true, effectiveAt: true, publicReference: true, createdByUserId: true, legalReviewedByUserId: true, activatedByUserId: true, retentionDays: true, legalReviewReference: true, legalReviewReason: true, legalReviewedAt: true },
    }).catch(() => []),
    import("@/lib/reporting/activation").then((m) => m.resolveReportingActivationState({ db: prisma, now })).catch(() => null),
    import("@/lib/developer-api/activation").then((m) => m.resolveDeveloperApiActivationState({ db: prisma, now })).catch(() => null),
  ]);
  const privacyPolicyCoverage = evaluateRetentionPolicyCoverage(Array.isArray(activePrivacyPolicyRows) ? activePrivacyPolicyRows : [], now);

  const commercialEntries = await applyReleaseAndParityGuardsToEntries(entries, { now });
  const { capabilities: guardedEntries, liveAcceptanceChecks } = projectWorkflowEngineeringReadiness(commercialEntries, parcelEngineering, releaseSha ?? null);
  // Only actual guarded commercial records can be carried into acceptance provenance.
  const guardedStatusByKey = new Map(commercialEntries.map((entry) => [entry.key, entry.status]));
  const effectiveAcceptanceRecords = acceptanceRecords.filter((record) => {
    const guardedStatus = guardedStatusByKey.get(record.evidence.key);
    return guardedStatus === undefined || guardedStatus === "READY";
  });

  const capabilityMatrix = buildCapabilityMatrix({
    now: new Date(),
    releaseSha: releaseSha ?? null,
    capabilities: guardedEntries,
    paystack,
    acceptanceRecords: effectiveAcceptanceRecords,
    verifiedEngineeringSha: parcelEngineering.certifiedSha,
    governedControlPaused: commerceControl.paused,
    storefrontCertificationReady: storefrontEligibility !== null && storefrontEligibility.publiclyCertifiedActiveStores > 0,
    heartbeat: (heartbeatRow?.value as Parameters<typeof buildCapabilityMatrix>[0]["heartbeat"]) ?? null,
    storeOrderPolicyActive: Boolean(storeOrderPolicyRow),
    activePrivacyPolicyClasses: privacyPolicyCoverage.effectiveClasses,
    referralRewardIssuingEnabled: referralSettingRow?.type === "BOOLEAN" && referralSettingRow.value === true,
    reportingActivation,
    developerApiActivation,
    subscriptionsActivation,
    promotersActivation,
    advertisingActivation,
    releaseAuthorization,
  });

  const envSchema = verifyEnvironmentSchema(process.env, { releaseAuthorization, now });
  const commerceActivation = evaluateCommerceActivation(process.env, {
    paystackStateOverride: paystack,
    releaseAuthorization,
    governedControlPaused: commerceControl.paused,
    now,
  });

  const safePrisma = prisma as unknown as {
    store?: { count?: (args?: unknown) => Promise<number> };
    driverProfile?: { count?: (args?: unknown) => Promise<number> };
    systemSetting?: { findMany?: (args?: unknown) => Promise<unknown[]> };
  };
  const [totalStoresCount, activeStoresCount, approvedDriversCount] = await Promise.all([
    safePrisma.store?.count?.({ where: { isQaAcceptance: false } }).catch(() => null) ?? null,
    safePrisma.store?.count?.({ where: { status: "ACTIVE", isQaAcceptance: false } }).catch(() => null) ?? null,
    safePrisma.driverProfile?.count?.({ where: { active: true, status: "ACTIVE", onboardingStatus: "APPROVED", isQaAcceptance: false } }).catch(() => null) ?? null,
  ]);

  const codeCapabilities = capabilityMatrix.map((entry) => ({
    key: entry.key,
    label: entry.label,
    sourceImplemented: entry.sourceImplemented,
    codeStatus: !entry.sourceImplemented
      ? ("CODE_GAP" as const)
      : entry.isolatedTestPassSha
        ? ("IMPLEMENTED_AND_VERIFIED" as const)
        : ("IMPLEMENTED_IN_SOURCE" as const),
    isolatedTestPassSha: entry.isolatedTestPassSha,
  }));

  const entityConfigurationStatus = {
    storefrontStoresTotal: typeof totalStoresCount === "number" ? totalStoresCount : null,
    storefrontStoresActive: typeof activeStoresCount === "number" ? activeStoresCount : null,
    approvedDriversActive: typeof approvedDriversCount === "number" ? approvedDriversCount : null,
    paymentProviderConfigured: paystack.configured && paystack.environment === "production",
    paymentProviderActive: paystack.active && paystack.environment === "production",
    paymentProviderEnvironment: paystack.environment,
    repairLinks: PRODUCTION_READINESS_REPAIR_LINKS,
  };

  const excludedMatrixKeys = resolveExcludedCapabilityMatrixKeys(
    commercialLaunchScope.excludedCapabilities,
  );
  const matrixReconciliation = reconcileBoardWithCapabilityMatrix(
    guardedEntries,
    capabilityMatrix,
    excludedMatrixKeys,
    deferredKeys,
  );
  const qaFunctionalAcceptance =
    typeof safePrisma.systemSetting?.findMany === "function"
      ? await listQaFunctionalAcceptanceEvidence().catch(() => [])
      : [];
  const defaultReleaseAuth = {
    authorized: false,
    status: "RELEASE_NOT_AUTHORIZED" as const,
    reason: "RELEASE_AUTHORIZATION_UNAVAILABLE",
    releaseSha: null,
    issuanceId: null,
    receiptId: null,
    runtimeConfigDigest: null,
    deployments: null,
    authorizedAt: null,
    authorizationExpiresAt: null,
    verifiedAt: now.toISOString(),
    leaseExpiresAt: null,
    revoked: false,
  };
  const convergence = buildConvergenceSummary({
    env: process.env,
    activation: commerceActivation,
    releaseAuth: releaseAuthorization ?? defaultReleaseAuth,
    controlState: commerceControl,
    controlledWindow: controlledAcceptance?.window ?? null,
    controlledActiveForServerSha: controlledAcceptance?.activeForServerSha ?? false,
    commercialScope: commercialLaunchScope,
    storefrontEligibility,
    capabilities: guardedEntries,
    capabilityMatrix,
    excludedMatrixKeys,
    overallStatus: matrixReconciliation.overallStatus,
    now,
  });
  const closurePlan = buildExecutableClosurePlan({
    capabilities: guardedEntries.filter(entry => !deferredKeys.has(entry.key)),
    acceptanceRecords,
    convergence,
  });
  return {
    generatedAt: now.toISOString(),
    status: matrixReconciliation.overallStatus,
    capabilities: guardedEntries,
    liveAcceptanceChecks,
    parcelEngineering,
    capabilityMatrix,
    matrixReconciliation,
    fullPlatformReadiness: {
      status: matrixReconciliation.fullPlatformStatus,
      registerBlockers: matrixReconciliation.fullPlatformRegisterBlockers,
      matrixBlockers: matrixReconciliation.fullPlatformMatrixBlockers,
    },
    commercialLaunchScope,
    commerceControl: { ...commerceControl, digitalCheckout: undefined },
    storefrontEligibility,
    convergence,
    closurePlan,
    moduleActivations: {
      reporting: reportingActivation,
      developerApi: developerApiActivation,
      subscriptions: subscriptionsActivation,
      promoters: promotersActivation,
      advertising: advertisingActivation,
    },
    envSchema,
    commerceActivation,
    releaseAuthorityAuthorization: releaseAuthorization
      ? {
          authorized: releaseAuthorization.authorized,
          status: releaseAuthorization.status,
          reason: releaseAuthorization.reason,
          releaseSha: releaseAuthorization.releaseSha,
          issuanceId: releaseAuthorization.issuanceId,
          receiptId: releaseAuthorization.receiptId,
          runtimeConfigDigest: releaseAuthorization.runtimeConfigDigest,
          launchProfile: releaseAuthorization.launchProfile ?? "CORE_PLATFORM",
          launchScopeVersion: releaseAuthorization.launchScopeVersion ?? null,
          allowedOperations: releaseAuthorization.allowedOperations ?? null,
          authorizedAt: releaseAuthorization.authorizedAt,
          authorizationExpiresAt: releaseAuthorization.authorizationExpiresAt,
          verifiedAt: releaseAuthorization.verifiedAt,
          leaseExpiresAt: releaseAuthorization.leaseExpiresAt,
        }
      : null,
    codeCapabilities,
    entityConfigurationStatus,
    qaFunctionalAcceptance,
  };
}
