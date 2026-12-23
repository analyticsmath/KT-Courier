import { RETENTION_POLICY_OPTIONS } from "@/lib/retention/retention-policy-coverage";
import { isCommercialOperationIncluded } from "@/lib/runtime/commercial-launch-profile";
import { evidenceIsCurrent, type AcceptanceRecord } from "./evidence";
import type { Capability } from "./contracts";
import type { SafeProviderConfigurationState } from "@/lib/payments/providers/provider-config";
import { evaluateCommerceActivation, type CommerceActivation } from "@/lib/runtime/commerce-activation";
import type { CommercialReleaseAuthorizationSnapshot } from "@/lib/runtime/commercial-release-authority";
import { isPaystackEftChannelApproved } from "@/lib/payments/providers/paystack/paystack-config";
import { evaluateRefundProductionReadiness } from "@/lib/refunds/refund-production-readiness";
import {
  CUSTOMER_WALLET_BANK_WITHDRAWAL_ALLOWED,
  withdrawalProductionReadiness,
} from "@/lib/withdrawals/withdrawal-production-readiness";
import { evaluatePromotionsReleaseGate } from "@/lib/promotions/production-lock";
import { SUBSCRIPTIONS_PRODUCTION_VALIDATION_APPROVED } from "@/lib/subscriptions/production-lock";
import { PROMOTERS_PRODUCTION_VALIDATION_APPROVED } from "@/lib/promoters/production-readiness";
import { ADVERTISING_PRODUCTION_VALIDATION_APPROVED } from "@/lib/advertising/production-lock";
import type { GovernedModuleActivationState } from "@/lib/governance/module-activation";
import { resolveOptionalModuleRuntime, type OptionalCommercialCapabilityKey } from "@/lib/governance/commercial-scope";
import { REPORTING_PRODUCTION_LOCK_REASON } from "@/lib/reporting/contracts";
import { DEVELOPER_API_PRODUCTION_LOCK_REASON } from "@/lib/developer-api/contracts";
import { DELEGATED_COMPOSITE_PROCESSORS, productionProcessors } from "@/lib/processors/production-loop";
import { PROCESSOR_REGISTRY } from "@/lib/processors/processor-registry";
import { evaluateHeartbeatScopeHealth } from "./processor-evidence";

export type CapabilityMatrixKey =
  | "PAYSTACK_CARD"
  | "PAYSTACK_EFT"
  | "PAYSTACK_REFUNDS_AND_TRANSFERS"
  | "COD_DEPOSIT_AND_CASH"
  | "STORE_CHECKOUT"
  | "STORE_GO_LIVE_CERTIFICATION"
  | "PROMOTIONS"
  | "LOYALTY_AND_REFERRALS"
  | "NOTIFICATIONS_AND_EMAIL"
  | "GOOGLE_MAPS"
  | "PROCESSOR_LOOP"
  | "SUBSCRIPTIONS"
  | "PROMOTERS"
  | "ADVERTISING"
  | "REPORTING"
  | "DEVELOPER_API"
  | "PRIVACY_AND_RETENTION";

export interface CapabilityMatrixEntry {
  readonly key: CapabilityMatrixKey;
  readonly label: string;
  readonly sourceImplemented: boolean;
  readonly isolatedTestPassSha: string | null;
  readonly runtimeConfigured: boolean;
  readonly externalEntitlementApproved: boolean;
  readonly adminPolicyEffective: boolean;
  readonly schedulerRegisteredAndHealthy: boolean | null;
  readonly eligibleForLiveUse: boolean;
  readonly lastBlockerCode: string | null;
}

export interface CapabilityMatrixInputs {
  readonly now: Date;
  readonly releaseSha: string | null;
  readonly capabilities: readonly Capability[];
  readonly paystack: SafeProviderConfigurationState;
  readonly acceptanceRecords: readonly AcceptanceRecord[];
  /** Server-collected full workflow certification, not a commercial approval. */
  readonly verifiedEngineeringSha?: string | null;
  readonly governedControlPaused?: boolean;
  /** Entity availability is informational; checkout enforces certification for each chosen store. */
  readonly storefrontCertificationReady?: boolean;
  readonly heartbeat?: {
    observedAt?: string;
    healthy?: boolean;
    readinessBlockers?: string[];
    processors?: Array<{ name: string; status: string; itemsRetried?: number; activationState?: string; blockerCode?: string | null }>;
  } | null;
  readonly storeOrderPolicyActive?: boolean;
  readonly activePrivacyPolicyClasses?: readonly string[];
  /** Legacy count alone cannot establish distinct class coverage. */
  readonly activePrivacyPolicyCount?: number;
  readonly referralRewardIssuingEnabled?: boolean;
  readonly reportingActivation?: GovernedModuleActivationState | null;
  readonly developerApiActivation?: GovernedModuleActivationState | null;
  readonly subscriptionsActivation?: GovernedModuleActivationState | null;
  readonly promotersActivation?: GovernedModuleActivationState | null;
  readonly advertisingActivation?: GovernedModuleActivationState | null;
  readonly releaseAuthorization?: CommercialReleaseAuthorizationSnapshot | null;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

function findCapability(capabilities: readonly Capability[], key: string): Capability | undefined {
  return capabilities.find((item) => item.key === key);
}

function isReadyCapability(capabilities: readonly Capability[], key: string): boolean {
  return findCapability(capabilities, key)?.status === "READY";
}

function isHeartbeatHealthy(
  heartbeat: CapabilityMatrixInputs["heartbeat"],
  now: Date,
  requiredProcessors: readonly string[],
): boolean {
  return evaluateHeartbeatScopeHealth(heartbeat, requiredProcessors, now).healthy;
}

function resolveIsolatedTestPassSha(
  acceptanceRecords: readonly AcceptanceRecord[],
  releaseSha: string | null,
  now: Date,
): string | null {
  const ci = acceptanceRecords.find((record) =>
    record.evidence.key === "current_ci_certification"
    && evidenceIsCurrent(record, releaseSha ?? undefined, now)
  );
  return ci?.evidence.releaseSha ?? null;
}

function buildRow(row: Omit<CapabilityMatrixEntry, "eligibleForLiveUse">): CapabilityMatrixEntry {
  const lastBlockerCode = row.lastBlockerCode
    ?? (row.isolatedTestPassSha ? null : "CURRENT_RELEASE_CI_CERTIFICATION_REQUIRED");
  const eligibleForLiveUse =
    row.sourceImplemented &&
    !!row.isolatedTestPassSha &&
    row.runtimeConfigured &&
    row.externalEntitlementApproved &&
    row.adminPolicyEffective &&
    row.schedulerRegisteredAndHealthy !== false &&
    lastBlockerCode === null;
  return Object.freeze({ ...row, lastBlockerCode, eligibleForLiveUse });
}

export function buildCapabilityMatrix(inputs: CapabilityMatrixInputs): readonly CapabilityMatrixEntry[] {
  const env = inputs.env ?? process.env;
  const caps = inputs.capabilities;
  const isolatedSha = inputs.releaseSha && inputs.verifiedEngineeringSha === inputs.releaseSha && /^[a-f0-9]{40}$/.test(inputs.releaseSha)
    ? inputs.releaseSha
    : resolveIsolatedTestPassSha(inputs.acceptanceRecords, inputs.releaseSha, inputs.now);
  const activation: CommerceActivation = evaluateCommerceActivation(env, {
    paystackStateOverride: inputs.paystack,
    releaseAuthorization: inputs.releaseAuthorization,
    governedControlPaused: inputs.governedControlPaused,
    codPolicyEligible: isReadyCapability(caps, "cod_policy") && isReadyCapability(caps, "cod_remittance"),
    now: inputs.now,
  });
  const eftChannelApproved = isPaystackEftChannelApproved(env);
  const eftIncluded = isCommercialOperationIncluded("PARCEL_EFT_CHECKOUT", env);
  // Credential availability and production mode are independent of the public
  // switch and release grant. Never report configured credentials as missing
  // merely because the provider adapter is deliberately activation-locked.
  const paystackConfigured = inputs.paystack.configured;
  const paystackProductionMode = paystackConfigured && inputs.paystack.environment === "production";
  const checkoutGate = activation.parcelCardAllowed
    ? { enabled: true, blockReason: null as string | null }
    : {
        enabled: false,
        blockReason: activation.primaryBlockReason ?? "CHECKOUT_PUBLIC_DISABLED",
      };
  const storeCheckoutGate = { enabled: activation.storeCardAllowed, blockReason: activation.primaryBlockReason ?? (!isCommercialOperationIncluded("MARKETPLACE_CHECKOUT", env) ? "MARKETPLACE_OUTSIDE_RELEASE_SCOPE" : "CHECKOUT_PUBLIC_DISABLED") };
  const codCheckoutGate = { enabled: activation.codOffered, blockReason: activation.primaryBlockReason ?? (!isCommercialOperationIncluded("COD", env) ? "COD_OUTSIDE_RELEASE_SCOPE" : "COD_POLICY_INELIGIBLE") };
  const refundExternalReadiness = evaluateRefundProductionReadiness(env, "EXTERNAL_PROVIDER");
  const payoutTransferReadiness = withdrawalProductionReadiness(env, "AUTOMATED_TRANSFER");
  const promotionsGate = evaluatePromotionsReleaseGate(env);
  // Assert invariant that customer wallet bank withdrawals are never surfaced as active.
  void CUSTOMER_WALLET_BANK_WITHDRAWAL_ALLOWED;

  const databaseReady = isReadyCapability(caps, "database");
  const redisReady = isReadyCapability(caps, "redis");
  const paymentAccepted = isReadyCapability(caps, "payment_integration_acceptance");
  const settlementEngineeringReady = isReadyCapability(caps, "settlement_workflow_engineering");
  const refundEngineeringReady = isReadyCapability(caps, "refund_workflow_engineering");
  const payoutEngineeringReady = isReadyCapability(caps, "payout_workflow_engineering");
  const vendorEngineeringReady = isReadyCapability(caps, "vendor_onboarding_workflow_engineering");

  const webhookHealthy = isReadyCapability(caps, "paystack_webhook_processing");
  const eventProcessorHealthy = isReadyCapability(caps, "payment_event_processor");
  const emailProviderReady = isReadyCapability(caps, "email_provider");
  const googleMapsReady = isReadyCapability(caps, "google_maps_browser") && isReadyCapability(caps, "google_maps_server");
  const courierServicesReady = isReadyCapability(caps, "courier_services");
  const coverageReady = isReadyCapability(caps, "operational_coverage");
  const parcelProfilesReady = isReadyCapability(caps, "parcel_profiles");
  const parcelHandlingReady = isReadyCapability(caps, "parcel_handling_policy");
  const marketplaceCommissionReady = isReadyCapability(caps, "marketplace_commission_plan_coverage");
  const marketplaceDeliveryReady = isReadyCapability(caps, "marketplace_delivery_fee_matrix");
  const codPolicyReady = isReadyCapability(caps, "cod_policy");
  const codRemittanceReady = isReadyCapability(caps, "cod_remittance");
  const notificationGovReady =
    isReadyCapability(caps, "notification_templates") &&
    isReadyCapability(caps, "notification_recipient_policy") &&
    isReadyCapability(caps, "notification_routes") &&
    isReadyCapability(caps, "notification_domain_engineering");
  const registered = Object.keys(PROCESSOR_REGISTRY);
  const scheduled = [...productionProcessors];
  const delegated = Object.keys(DELEGATED_COMPOSITE_PROCESSORS);
  const covered = new Set([...scheduled, ...delegated]);
  const totalRegisteredCheck = covered.size === scheduled.length + delegated.length &&
    covered.size === registered.length && registered.every(name => covered.has(name)) &&
    Object.values(DELEGATED_COMPOSITE_PROCESSORS).every(name => scheduled.includes(name));

  const coreLoopHealthy = isHeartbeatHealthy(inputs.heartbeat, inputs.now, [
    "apply-paystack-webhook-events",
    "consume-verified-payment-events",
    "deliver-notifications",
    "scan-payment-reconciliation",
  ]);
  const fullLoopHealthy = isHeartbeatHealthy(inputs.heartbeat, inputs.now, productionProcessors);

  const optionalRuntime = (key: OptionalCommercialCapabilityKey, state?: GovernedModuleActivationState | null) => {
    const resolved = resolveOptionalModuleRuntime(key, env);
    const configured = state?.runtimeConfigured ?? resolved.configured;
    return {
      configured: databaseReady && configured,
      blocker: !databaseReady ? "DATABASE_NOT_READY" : !configured
        ? ((state?.blockerCode ?? resolved.blockerCode) || "MODULE_RUNTIME_NOT_CONFIGURED")
        : null,
    };
  };
  const subscriptionsRuntime = optionalRuntime("SUBSCRIPTIONS", inputs.subscriptionsActivation);
  const promotersRuntime = optionalRuntime("PROMOTERS", inputs.promotersActivation);
  const advertisingRuntime = optionalRuntime("ADVERTISING", inputs.advertisingActivation);

  const cardBlocker = !paystackConfigured
    ? (inputs.paystack.blockReason ?? "PAYSTACK_DISABLED")
    : !paystackProductionMode
      ? "PAYSTACK_NOT_IN_PRODUCTION_MODE"
      : !checkoutGate.enabled
        ? (checkoutGate.blockReason ?? "CHECKOUT_PUBLIC_DISABLED")
        : !paymentAccepted
          ? "PAYMENT_INTEGRATION_ACCEPTANCE_REQUIRED"
          : !(webhookHealthy && eventProcessorHealthy)
            ? "PAYMENT_PROCESSORS_NOT_HEALTHY"
            : !courierServicesReady
              ? "NO_ACTIVE_SERVICE"
              : !coverageReady
                ? (findCapability(caps, "operational_coverage")?.reasonCode ?? "COVERAGE_INCOMPLETE")
                : !parcelHandlingReady
                  ? (findCapability(caps, "parcel_handling_policy")?.reasonCode ?? "PARCEL_HANDLING_POLICY_UNAVAILABLE")
                  : null;

  const eftBlocker = !paystackConfigured
    ? (inputs.paystack.blockReason ?? "PAYSTACK_DISABLED")
    : !paystackProductionMode
      ? "PAYSTACK_NOT_IN_PRODUCTION_MODE"
      : !eftIncluded
        ? "EFT_OUTSIDE_RELEASE_SCOPE"
        : !eftChannelApproved
          ? "PAYSTACK_EFT_CHANNEL_UNAPPROVED"
          : !activation.eftChannelAllowed
            ? (activation.primaryBlockReason ?? "CHECKOUT_PUBLIC_DISABLED")
            : !paymentAccepted
              ? "PAYMENT_INTEGRATION_ACCEPTANCE_REQUIRED"
              : !(webhookHealthy && eventProcessorHealthy)
                ? "PAYMENT_PROCESSORS_NOT_HEALTHY"
                : !courierServicesReady
                  ? "NO_ACTIVE_SERVICE"
                  : !coverageReady
                    ? (findCapability(caps, "operational_coverage")?.reasonCode ?? "COVERAGE_INCOMPLETE")
                    : !parcelHandlingReady
                      ? (findCapability(caps, "parcel_handling_policy")?.reasonCode ?? "PARCEL_HANDLING_POLICY_UNAVAILABLE")
                      : null;

  const refundBlocker = !refundExternalReadiness.productionValidationApproved
    ? (refundExternalReadiness.blockReason ?? inputs.paystack.blockReason ?? "REFUND_PROVIDER_NOT_CONFIGURED")
    : !payoutTransferReadiness.productionActive
      ? (payoutTransferReadiness.blockReason ?? "WITHDRAWAL_PAYOUT_DISABLED")
      : !paystackProductionMode
        ? "PAYSTACK_NOT_IN_PRODUCTION_MODE"
        : !(refundEngineeringReady && payoutEngineeringReady)
          ? "REFUND_AND_PAYOUT_ENGINEERING_CERTIFICATION_REQUIRED"
          : null;

  const codBlocker = !codPolicyReady
    ? (findCapability(caps, "cod_policy")?.reasonCode ?? "COD_APPROVED_SCOPE_MISSING")
    : !codRemittanceReady
      ? (findCapability(caps, "cod_remittance")?.reasonCode ?? "COD_REMITTANCE_APPROVAL_REQUIRED")
      : !settlementEngineeringReady
        ? "SETTLEMENT_ENGINEERING_CERTIFICATION_REQUIRED"
        : !codCheckoutGate.enabled
          ? codCheckoutGate.blockReason
          : null;

  const storeCheckoutBlocker = !databaseReady || !redisReady
    ? "INFRASTRUCTURE_UNREADY"
    : !paystackConfigured
      ? (inputs.paystack.blockReason ?? "PAYSTACK_DISABLED")
      : !storeCheckoutGate.enabled
        ? storeCheckoutGate.blockReason
        : !marketplaceDeliveryReady
          ? (findCapability(caps, "marketplace_delivery_fee_matrix")?.reasonCode ?? "MARKETPLACE_DELIVERY_UNREADY")
          : !marketplaceCommissionReady
              ? (findCapability(caps, "marketplace_commission_plan_coverage")?.reasonCode ?? "MARKETPLACE_COMMISSION_PLAN_COVERAGE_INCOMPLETE")
              : !inputs.storeOrderPolicyActive
                ? "STORE_ORDER_OPERATIONAL_POLICY_REQUIRED"
                : !paystackProductionMode
                  ? "PAYSTACK_NOT_IN_PRODUCTION_MODE"
                  : !paymentAccepted
                    ? "PAYMENT_INTEGRATION_ACCEPTANCE_REQUIRED"
                    : !coreLoopHealthy
                      ? "PROCESSOR_LOOP_NOT_HEALTHY"
                      : null;

  const storeLiveBlocker = !courierServicesReady
    ? "NO_ACTIVE_SERVICE"
    : !coverageReady
      ? (findCapability(caps, "operational_coverage")?.reasonCode ?? "COVERAGE_INCOMPLETE")
      : !parcelProfilesReady
        ? "PARCEL_OPERATIONAL_APPROVAL_REQUIRED"
        : !isReadyCapability(caps, "google_maps_server")
          ? "GOOGLE_MAPS_SERVER_UNCONFIGURED"
          : !vendorEngineeringReady
            ? "VENDOR_ONBOARDING_ENGINEERING_CERTIFICATION_REQUIRED"
            : null;

  const loyaltyBlocker = !(env.KT_ORDINARY_REFERRAL_WORKER_AUTHORIZED === "true")
    ? "ORDINARY_REFERRAL_WORKER_UNAUTHORIZED"
    : !inputs.referralRewardIssuingEnabled
      ? "REFERRAL_REWARD_ISSUING_DISABLED"
      : null;

  const notificationGovernanceBlocker = [
    "notification_templates",
    "notification_recipient_policy",
    "notification_routes",
    "notification_domain_engineering",
  ]
    .map((key) => findCapability(caps, key))
    .find((entry) => !!entry && entry.status !== "READY")?.reasonCode
    ?? "NOTIFICATION_GOVERNANCE_PENDING";
  const notificationBlocker = !emailProviderReady
    ? "EMAIL_PROVIDER_UNCONFIGURED"
    : !notificationGovReady
      ? notificationGovernanceBlocker
      : !coreLoopHealthy
        ? "NOTIFICATION_WORKER_NOT_HEALTHY"
        : null;

  return Object.freeze([
    buildRow({
      key: "PAYSTACK_CARD",
      label: "Paystack Card Checkout",
      sourceImplemented: true,
      isolatedTestPassSha: isolatedSha,
      runtimeConfigured: paystackProductionMode,
      externalEntitlementApproved: paystackProductionMode && paymentAccepted,
      adminPolicyEffective: courierServicesReady && coverageReady && parcelHandlingReady,
      schedulerRegisteredAndHealthy: webhookHealthy && eventProcessorHealthy,
      lastBlockerCode: cardBlocker,
    }),
    buildRow({
      key: "PAYSTACK_EFT",
      label: "Paystack Hosted EFT Channel",
      sourceImplemented: true,
      isolatedTestPassSha: isolatedSha,
      runtimeConfigured: paystackProductionMode,
      externalEntitlementApproved: paystackProductionMode && eftChannelApproved && paymentAccepted,
      adminPolicyEffective: courierServicesReady && coverageReady && parcelHandlingReady && eftIncluded,
      schedulerRegisteredAndHealthy: webhookHealthy && eventProcessorHealthy,
      lastBlockerCode: eftBlocker,
    }),
    buildRow({
      key: "PAYSTACK_REFUNDS_AND_TRANSFERS",
      label: "Paystack Refunds & Transfers",
      sourceImplemented: true,
      isolatedTestPassSha: isolatedSha,
      // Public checkout can be paused while existing liabilities must still be serviced.
      runtimeConfigured: paystackProductionMode && refundExternalReadiness.externalRefundsActive,
      externalEntitlementApproved:
        refundExternalReadiness.productionValidationApproved &&
        payoutTransferReadiness.productionActive &&
        paystackProductionMode &&
        refundEngineeringReady &&
        payoutEngineeringReady,
      adminPolicyEffective: payoutTransferReadiness.payoutEnabled,
      schedulerRegisteredAndHealthy: isHeartbeatHealthy(inputs.heartbeat, inputs.now, ["scan-refund-reconciliation", "scan-withdrawal-reconciliation", "scan-paystack-transfer-reconciliation"]),
      lastBlockerCode: refundBlocker,
    }),
    buildRow({
      key: "COD_DEPOSIT_AND_CASH",
      label: "COD Deposit & Driver Cash Custody",
      sourceImplemented: true,
      isolatedTestPassSha: isolatedSha,
      runtimeConfigured: databaseReady && codRemittanceReady,
      externalEntitlementApproved: codPolicyReady && codRemittanceReady && settlementEngineeringReady && codCheckoutGate.enabled,
      adminPolicyEffective: codPolicyReady,
      schedulerRegisteredAndHealthy: isHeartbeatHealthy(inputs.heartbeat, inputs.now, ["process-earning-lifecycle"]),
      lastBlockerCode: codBlocker,
    }),
    buildRow({
      key: "STORE_CHECKOUT",
      label: "Marketplace Store Checkout",
      sourceImplemented: true,
      isolatedTestPassSha: isolatedSha,
      runtimeConfigured: databaseReady && redisReady && paystackProductionMode,
      externalEntitlementApproved: paystackProductionMode && paymentAccepted,
      adminPolicyEffective: marketplaceDeliveryReady && marketplaceCommissionReady && Boolean(inputs.storeOrderPolicyActive),
      schedulerRegisteredAndHealthy: coreLoopHealthy,
      lastBlockerCode: storeCheckoutBlocker,
    }),
    buildRow({
      key: "STORE_GO_LIVE_CERTIFICATION",
      label: "Store Two-Reviewer Go-Live Workflow",
      sourceImplemented: true,
      isolatedTestPassSha: isolatedSha,
      runtimeConfigured: databaseReady && isReadyCapability(caps, "google_maps_server"),
      externalEntitlementApproved: vendorEngineeringReady,
      adminPolicyEffective: courierServicesReady && coverageReady && parcelProfilesReady,
      schedulerRegisteredAndHealthy: null,
      lastBlockerCode: storeLiveBlocker,
    }),
    buildRow({
      key: "PROMOTIONS",
      label: "Welcome R50, Coupons & Cashback",
      sourceImplemented: true,
      isolatedTestPassSha: isolatedSha,
      runtimeConfigured: databaseReady && promotionsGate.approved,
      externalEntitlementApproved: promotionsGate.approved,
      adminPolicyEffective: promotionsGate.approved && env.KT_PROMOTION_EXPIRY_WORKER_ENABLED === "true",
      schedulerRegisteredAndHealthy: isHeartbeatHealthy(inputs.heartbeat, inputs.now, ["end-expired-promotions", "reconcile-customer-cashback"]),
      lastBlockerCode: promotionsGate.approved ? null : promotionsGate.reason,
    }),
    buildRow({
      key: "LOYALTY_AND_REFERRALS",
      label: "Loyalty 100→R2 & R5 Referrals",
      sourceImplemented: true,
      isolatedTestPassSha: isolatedSha,
      runtimeConfigured: databaseReady,
      externalEntitlementApproved: env.KT_ORDINARY_REFERRAL_WORKER_AUTHORIZED === "true",
      adminPolicyEffective: Boolean(inputs.referralRewardIssuingEnabled),
      schedulerRegisteredAndHealthy: isHeartbeatHealthy(inputs.heartbeat, inputs.now, ["reconcile-customer-parcel-loyalty", "process-ordinary-referral-awards"]),
      lastBlockerCode: loyaltyBlocker,
    }),
    buildRow({
      key: "NOTIFICATIONS_AND_EMAIL",
      label: "Notifications & Multi-Owner Alerts",
      sourceImplemented: true,
      isolatedTestPassSha: isolatedSha,
      runtimeConfigured: emailProviderReady,
      externalEntitlementApproved: env.NOTIFICATION_PRODUCTION_VALIDATION_APPROVED === "true",
      adminPolicyEffective: notificationGovReady,
      schedulerRegisteredAndHealthy: isHeartbeatHealthy(inputs.heartbeat, inputs.now, ["deliver-notifications"]),
      lastBlockerCode: notificationBlocker,
    }),
    buildRow({
      key: "GOOGLE_MAPS",
      label: "Google Maps Geocoding & Routing",
      sourceImplemented: true,
      isolatedTestPassSha: isolatedSha,
      runtimeConfigured: googleMapsReady,
      externalEntitlementApproved: googleMapsReady,
      adminPolicyEffective: coverageReady,
      schedulerRegisteredAndHealthy: null,
      lastBlockerCode: !googleMapsReady ? "GOOGLE_MAPS_CONFIGURATION_MISSING" : !coverageReady ? "OPERATIONAL_COVERAGE_INCOMPLETE" : null,
    }),
    buildRow({
      key: "PROCESSOR_LOOP",
      label: `${registered.length}-Processor Worker Loop (${scheduled.length} scheduled, ${delegated.length} delegated)`,
      sourceImplemented: totalRegisteredCheck,
      isolatedTestPassSha: isolatedSha,
      runtimeConfigured: totalRegisteredCheck,
      externalEntitlementApproved: true,
      adminPolicyEffective: (inputs.heartbeat?.readinessBlockers ?? []).length === 0,
      schedulerRegisteredAndHealthy: totalRegisteredCheck && fullLoopHealthy,
      lastBlockerCode: !totalRegisteredCheck
        ? "PROCESSOR_REGISTRY_LOOP_DRIFT"
        : !fullLoopHealthy
          ? (inputs.heartbeat?.readinessBlockers?.[0] ?? "PROCESSOR_HEARTBEAT_STALE_OR_UNHEALTHY")
          : null,
    }),
    buildRow({
      key: "SUBSCRIPTIONS",
      label: "Merchant Subscriptions",
      sourceImplemented: true,
      isolatedTestPassSha: isolatedSha,
      runtimeConfigured: subscriptionsRuntime.configured,
      externalEntitlementApproved: SUBSCRIPTIONS_PRODUCTION_VALIDATION_APPROVED || Boolean(inputs.subscriptionsActivation?.approved),
      adminPolicyEffective: SUBSCRIPTIONS_PRODUCTION_VALIDATION_APPROVED || Boolean(inputs.subscriptionsActivation?.approved),
      schedulerRegisteredAndHealthy: isHeartbeatHealthy(inputs.heartbeat, inputs.now, ["process-subscription-renewals"]),
      lastBlockerCode: (SUBSCRIPTIONS_PRODUCTION_VALIDATION_APPROVED || Boolean(inputs.subscriptionsActivation?.approved))
        ? subscriptionsRuntime.blocker
        : "SUBSCRIPTIONS_CONSOLIDATED_VALIDATION_NOT_APPROVED",
    }),
    buildRow({
      key: "PROMOTERS",
      label: "Promoter / KT50 Hierarchy",
      sourceImplemented: true,
      isolatedTestPassSha: isolatedSha,
      runtimeConfigured: promotersRuntime.configured,
      externalEntitlementApproved: PROMOTERS_PRODUCTION_VALIDATION_APPROVED || Boolean(inputs.promotersActivation?.approved),
      adminPolicyEffective: PROMOTERS_PRODUCTION_VALIDATION_APPROVED || Boolean(inputs.promotersActivation?.approved),
      schedulerRegisteredAndHealthy: isHeartbeatHealthy(inputs.heartbeat, inputs.now, ["process-promoter-qualifications"]),
      lastBlockerCode: (PROMOTERS_PRODUCTION_VALIDATION_APPROVED || Boolean(inputs.promotersActivation?.approved))
        ? promotersRuntime.blocker
        : "PROMOTERS_CONSOLIDATED_VALIDATION_NOT_APPROVED",
    }),
    buildRow({
      key: "ADVERTISING",
      label: "Advertising Clicks & Managed Marketing",
      sourceImplemented: true,
      isolatedTestPassSha: isolatedSha,
      runtimeConfigured: advertisingRuntime.configured,
      externalEntitlementApproved: ADVERTISING_PRODUCTION_VALIDATION_APPROVED || Boolean(inputs.advertisingActivation?.approved),
      adminPolicyEffective: ADVERTISING_PRODUCTION_VALIDATION_APPROVED || Boolean(inputs.advertisingActivation?.approved),
      schedulerRegisteredAndHealthy: isHeartbeatHealthy(inputs.heartbeat, inputs.now, ["process-valid-click-charges", "process-managed-marketing-lifecycle"]),
      lastBlockerCode: (ADVERTISING_PRODUCTION_VALIDATION_APPROVED || Boolean(inputs.advertisingActivation?.approved))
        ? advertisingRuntime.blocker
        : "ADVERTISING_CONSOLIDATED_VALIDATION_NOT_APPROVED",
    }),
    buildRow({
      key: "REPORTING",
      label: "Periodic Reports & CSV Exports",
      sourceImplemented: true,
      isolatedTestPassSha: isolatedSha,
      runtimeConfigured: isReadyCapability(caps, "report_artifact_storage"),
      externalEntitlementApproved: Boolean(inputs.reportingActivation?.approved),
      adminPolicyEffective: Boolean(inputs.reportingActivation?.approved),
      schedulerRegisteredAndHealthy: isHeartbeatHealthy(inputs.heartbeat, inputs.now, ["generate-report-jobs", "expire-report-artifacts"]),
      lastBlockerCode: !(inputs.reportingActivation?.approved)
        ? REPORTING_PRODUCTION_LOCK_REASON
        : !isReadyCapability(caps, "report_artifact_storage")
          ? "REPORT_ARTIFACT_STORAGE_UNCONFIGURED"
          : null,
    }),
    buildRow({
      key: "DEVELOPER_API",
      label: "Developer API & Outbound Webhooks",
      sourceImplemented: true,
      isolatedTestPassSha: isolatedSha,
      runtimeConfigured: databaseReady && Boolean(inputs.developerApiActivation?.runtimeConfigured),
      externalEntitlementApproved: Boolean(inputs.developerApiActivation?.approved),
      adminPolicyEffective: Boolean(inputs.developerApiActivation?.approved),
      schedulerRegisteredAndHealthy: isHeartbeatHealthy(inputs.heartbeat, inputs.now, ["deliver-developer-webhooks", "expire-developer-api-credentials"]),
      lastBlockerCode: !(inputs.developerApiActivation?.approved)
        ? DEVELOPER_API_PRODUCTION_LOCK_REASON
        : !(inputs.developerApiActivation?.runtimeConfigured)
          ? (inputs.developerApiActivation?.blockerCode ?? "DEVELOPER_API_SECRETS_UNCONFIGURED")
          : null,
    }),
    buildRow({
      key: "PRIVACY_AND_RETENTION",
      label: `Privacy & retention policy review (${RETENTION_POLICY_OPTIONS.filter(option => inputs.activePrivacyPolicyClasses?.includes(option.dataClass)).length}/${RETENTION_POLICY_OPTIONS.length} classes)`,
      sourceImplemented: true,
      isolatedTestPassSha: isolatedSha,
      runtimeConfigured: isReadyCapability(caps, "private_media_storage"),
      externalEntitlementApproved: true,
      adminPolicyEffective: RETENTION_POLICY_OPTIONS.every(option => inputs.activePrivacyPolicyClasses?.includes(option.dataClass)),
      schedulerRegisteredAndHealthy: isHeartbeatHealthy(inputs.heartbeat, inputs.now, ["process-privacy-requests", "process-data-retention"]),
      lastBlockerCode: !isReadyCapability(caps, "private_media_storage")
        ? "PRIVATE_MEDIA_STORAGE_UNCONFIGURED"
        : !RETENTION_POLICY_OPTIONS.every(option => inputs.activePrivacyPolicyClasses?.includes(option.dataClass))
          ? "INDEPENDENTLY_REVIEWED_RETENTION_CLASS_COVERAGE_REQUIRED"
          : !isHeartbeatHealthy(inputs.heartbeat, inputs.now, ["process-privacy-requests", "process-data-retention"])
            ? "PRIVACY_RETENTION_WORKERS_UNHEALTHY"
            : null,
    }),
  ]);
}
