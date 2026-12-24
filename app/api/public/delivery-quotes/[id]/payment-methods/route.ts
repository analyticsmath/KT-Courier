import type { NextRequest } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getWalletSpendableBalance } from "@/lib/services/wallet-spending.service";
import { isCommercialOperationIncluded } from "@/lib/runtime/commercial-launch-profile";
import { getCurrentUser } from "@/lib/auth/current-user";
import { readPublicQuote } from "@/lib/client-platform/delivery.service";
import { storeAccess } from "@/lib/client-platform/store-access";
import { resolveExplicitStoreContextId } from "@/lib/payments/customer-api-policy";
import { assertQuoteStoreScope } from "@/lib/client-platform/parcel-quote-store-scope";
import { PlatformError } from "@/lib/client-platform/contracts";
import {
  resolvePaymentBreakdown,
  PaymentPolicyError,
} from "@/lib/payments/payment-policy.service";
import { json, failure } from "@/lib/client-platform/api";
import {
  evaluatePaystackCheckoutReadiness,
  isPaystackEftChannelApproved,
  resolvePaystackConfiguration,
} from "@/lib/payments/providers/paystack/paystack-config";
import {
  evaluateLiveCommerceActivation,
  resolveVerifiedCommercialReleaseAuthorization,
} from "@/lib/runtime/commercial-release-authority.server";
import {
  evaluateControlledAcceptanceAccess,
  toControlledAcceptanceCents,
} from "@/lib/payments/controlled-acceptance.service";
import { resolveQaAcceptanceSessionContext } from "@/lib/qa-acceptance/access";
import { buildQaSandboxProviderReadiness } from "@/lib/qa-acceptance/config";
export async function GET(
  req: NextRequest,
  c: { params: Promise<{ id: string }> },
) {
  const u = await getCurrentUser();
  if (!u || u.status !== "ACTIVE")
    return json({ error: "Sign in to view payment methods." }, 401);
  try {
    const qaCtx = await resolveQaAcceptanceSessionContext(u.id).catch(() => null);
    const q = await readPublicQuote((await c.params).id, u.id);
    if (q.storeId && !["CUSTOMER", "STORE"].includes(u.role)) {
      throw new PlatformError("STORE_ACCESS_DENIED", "An authorized business account is required.", 403);
    }
    let walletOwnerId = u.id;
    let walletOwnerType: "CUSTOMER" | "STORE" = "CUSTOMER";
    const methods: { mode: string; digitalRequired: string; cashRequired: string; depositPercent?: string | null }[] = [
      {
        mode: "DIGITAL_ONLY",
        digitalRequired: q.total.toFixed(2),
        cashRequired: "0.00",
      },
    ];
    let restrictFull = false;
    let cod: { eligible: boolean; amountDueAtDelivery: string; reasonCode?: string; message?: string } = {
      eligible: false,
      amountDueAtDelivery: q.total.toFixed(2),
      reasonCode: "NOT_ENABLED",
      message: "Cash on delivery is not currently enabled for this delivery and area.",
    };
    if (["CUSTOMER", "STORE"].includes(u.role)) {
      const business = u.role === "STORE" || req.headers.get("X-KT-Workspace") === "STORE";
      const store = business
        ? (await storeAccess(u.id, "deliveries", resolveExplicitStoreContextId(req))).store
        : null;
      assertQuoteStoreScope(q.storeId, store?.id ?? null);
      if (store) { walletOwnerId = store.id; walletOwnerType = "STORE"; }
      const rule = q.ruleSnapshot as {
          serviceKey?: string;
          configurationId?: string;
          businessModuleId?: string;
        },
        input = (
          q.metadata as {
            bookingInput?: {
              pickupAddress?: { city?: string; line2?: string | null; suburb?: string | null; province?: string };
              dropoffAddress?: { city?: string; line2?: string | null; suburb?: string | null; province?: string };
            };
          }
        )?.bookingInput;
      try {
        const b = await resolvePaymentBreakdown({
          newCustomerCheckout: !qaCtx,
          storeId: store?.id ?? null,
          businessModuleId: rule.businessModuleId,
          orderType: q.deliveryType,
          deliveryServiceId: rule.configurationId,
          deliveryServiceKey: rule.serviceKey,
          provinces: [
            input?.pickupAddress?.province,
            input?.dropoffAddress?.province,
          ].filter((v): v is string => !!v),
          regionId: q.destinationRegionId,
          originRegionId: q.originRegionId,
          destinationRegionId: q.destinationRegionId,
          // The choice screen must assess the SAME trusted pickup/dropoff
          // localities that booking uses. Region-only checks could advertise
          // cash in high-risk suburbs and then reject it after booking.
          originLocality: {
            city: input?.pickupAddress?.city,
            suburb: input?.pickupAddress?.suburb ?? input?.pickupAddress?.line2,
            province: input?.pickupAddress?.province,
          },
          destinationLocality: {
            city: input?.dropoffAddress?.city,
            suburb: input?.dropoffAddress?.suburb ?? input?.dropoffAddress?.line2,
            province: input?.dropoffAddress?.province,
          },
          authoritativeTotal: q.total.toFixed(2),
        });
        if (b.mode === "DEPOSIT_PLUS_COD") {
          restrictFull = b.policyEvidence?.payInFullWhenCashEligible === false;
          methods.push({
            mode: b.mode,
            digitalRequired: b.digitalRequired,
            cashRequired: b.cashRequired,
            ...(b.policyEvidence?.depositPercent ? { depositPercent: b.policyEvidence.depositPercent } : {}),
          });
          cod = { eligible: true, amountDueAtDelivery: b.cashRequired };
        }
      } catch (e) {
        if (!(e instanceof PaymentPolicyError)) throw e;
        if (e.code === "HIGH_RISK_CASH_RESTRICTED") {
          cod = { ...cod, reasonCode: "HIGH_RISK_AREA", message: e.message };
        } else if (e.code === "HIGH_RISK_POLICY_UNAVAILABLE") {
          cod = { ...cod, reasonCode: "HIGH_RISK_POLICY_UNAVAILABLE", message: "Cash is temporarily unavailable while area-risk configuration is verified." };
        } else if (e.code === "COD_LIMIT_EXCEEDED") {
          cod = { ...cod, reasonCode: "LIMIT_EXCEEDED", message: "This delivery exceeds the current cash payment limit." };
        } else if (["COD_PRODUCTION_APPROVAL_REQUIRED", "COD_REMITTANCE_NOT_CONFIGURED"].includes(e.code)) {
          cod = { ...cod, reasonCode: "APPROVAL_PENDING", message: "Cash on delivery is awaiting the required operational approval." };
        } else if (!["PAYMENT_POLICY_NOT_CONFIGURED", "COD_BUSINESS_NOT_APPROVED", "PAYMENT_METHOD_NOT_ALLOWED"].includes(e.code)) {
          throw e;
        }
      }
    }
    // A payable quote does not prove an initialized payment gateway.
    // All checkout surfaces share the single canonical evaluateCommerceActivation() authority.
    let activation = await evaluateLiveCommerceActivation(process.env, {
      parcelPolicyEligible: true,
      codPolicyEligible: cod.eligible,
    });
    const controlledAccess =
      !qaCtx && !activation.publicCheckoutExposed && !activation.localValidationBypassActive
        ? await evaluateControlledAcceptanceAccess({
            userId: u.id,
            storeIds: q.storeId ? [q.storeId] : undefined,
            amountCents: toControlledAcceptanceCents(q.total),
          }).catch(() => null)
        : null;
    if (controlledAccess?.eligible) {
      activation = await evaluateLiveCommerceActivation(process.env, {
        parcelPolicyEligible: true,
        codPolicyEligible: cod.eligible,
        controlledAcceptanceApproved: true,
      });
    }
    const qaSandboxReady = Boolean(qaCtx && buildQaSandboxProviderReadiness()[0]?.checkoutReadiness.ready);
    const releaseAuthorization =
      !qaCtx && activation.globalRequested && activation.runtime === "production" && !controlledAccess?.eligible
        ? await resolveVerifiedCommercialReleaseAuthorization().catch(() => null)
        : null;
    const paystackResolution = resolvePaystackConfiguration(process.env, {
      releaseAuthorization,
      controlledAcceptanceApproved: controlledAccess?.eligible ? true : undefined,
    });
    const paystackReadiness = evaluatePaystackCheckoutReadiness(paystackResolution.state, {
      adapterPresent: Boolean(paystackResolution.runtime),
      requireAdapterPresent: true,
      requiredChannel: "card",
    });
    const eftReadiness = evaluatePaystackCheckoutReadiness(paystackResolution.state, {
      adapterPresent: Boolean(paystackResolution.runtime),
      requireAdapterPresent: true,
      requiredChannel: "eft",
      eftChannelApproved: isPaystackEftChannelApproved(),
    });
    const cardConfigured = qaCtx ? qaSandboxReady : (activation.parcelCardAllowed && paystackReadiness.ready);
    const eftConfigured = qaCtx ? false : (activation.eftChannelAllowed && eftReadiness.ready);
    // A policy-approved split still requires release admission. Preserve the
    // policy's more specific denial (risk, limit, approval) even on a closed
    // release, so the customer UI never reintroduces a high-risk cash choice.
    const publicCheckoutClosed =
      !controlledAccess?.eligible &&
      activation.runtime === "production" &&
      !activation.publicCheckoutExposed &&
      !activation.localValidationBypassActive;
    if (!qaCtx && (publicCheckoutClosed || !activation.codOffered)) {
      while (methods.length > 1) methods.pop();
      if (cod.eligible) {
        const scopeExcluded = activation.reasonCodes.includes("COD_OUTSIDE_RELEASE_SCOPE");
        cod = {
          eligible: false,
          amountDueAtDelivery: q.total.toFixed(2),
          reasonCode: publicCheckoutClosed ? "COMMERCE_DISABLED" : scopeExcluded ? "COD_OUTSIDE_RELEASE_SCOPE" : "NOT_ENABLED",
          message: publicCheckoutClosed
            ? "Public checkout is currently unavailable."
            : scopeExcluded
              ? "Cash on delivery is not available in the currently approved delivery scope."
              : "Cash on delivery is not currently enabled for this delivery and area.",
        };
      }
    }
    const card = {
      eligible: cardConfigured,
      reasonCode: cardConfigured
        ? "READY"
        : (activation.primaryBlockReason ?? paystackReadiness.reasonCode),
      message: cardConfigured ? undefined : "Card checkout is temporarily unavailable. No payment has been started.",
    };
    const eft = {
      eligible: eftConfigured,
      reasonCode: eftConfigured
        ? "READY"
        : (activation.reasonCodes.includes("EFT_OUTSIDE_RELEASE_SCOPE")
            ? "EFT_OUTSIDE_RELEASE_SCOPE"
            : !activation.publicCheckoutExposed
              ? (activation.primaryBlockReason ?? eftReadiness.reasonCode)
              : eftReadiness.reasonCode),
      message: eftConfigured
        ? undefined
        : activation.reasonCodes.includes("EFT_OUTSIDE_RELEASE_SCOPE")
          ? "Instant EFT is not currently available for this delivery. Choose card or wallet."
          : "Instant EFT is unavailable until the Paystack EFT channel is enabled on this merchant account.",
    };
    const walletBalance = !qaCtx && ["CUSTOMER", "STORE"].includes(u.role) &&
      (activation.customerCheckoutAllowed ?? activation.publicCheckoutExposed) &&
      isCommercialOperationIncluded("PARCEL_WALLET_CHECKOUT")
      ? await getWalletSpendableBalance(prisma, { ownerType: walletOwnerType, ownerId: walletOwnerId }).catch(() => null) : null;
    const walletAvailable = walletBalance?.availableAmount ?? "0.00";
    return json({
      wallet: { eligible: Boolean(walletBalance), available: walletAvailable },
      methods: restrictFull && cod.eligible ? methods.filter(method => method.mode !== "DIGITAL_ONLY") : methods,
      cod,
      card,
      eft,
      commerceActivation: {
        publicCheckoutExposed: activation.publicCheckoutExposed,
        controlledCheckoutEligible: activation.controlledCheckoutEligible ?? false,
        customerCheckoutAllowed: activation.customerCheckoutAllowed ?? activation.publicCheckoutExposed,
        parcelCardAllowed: activation.parcelCardAllowed,
        eftChannelAllowed: activation.eftChannelAllowed,
        codOffered: activation.codOffered,
        reasonCodes: activation.reasonCodes,
      },
    });
  } catch (e) {
    return failure(e);
  }
}
