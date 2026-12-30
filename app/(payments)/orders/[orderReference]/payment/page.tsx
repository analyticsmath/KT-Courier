import { formatDashboardDateTime } from "@/lib/dashboard-insights/dashboard-period";
import { evaluateLiveCommerceActivation } from "@/lib/runtime/commercial-release-authority.server";
import { isCommercialOperationIncluded } from "@/lib/runtime/commercial-launch-profile";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import {
  OperationalPanel,
  ProtectedPageFrame,
  ProtectedPageHeader,
  ProtectedStatus,
} from "@/components/protected-v2";
import { PaymentCheckoutClient } from "@/components/payments/PaymentCheckoutClient";
import { requireAuth } from "@/lib/auth/guards";
import { resolveQaAcceptanceSessionContext } from "@/lib/qa-acceptance/access";
import { buildQaSandboxProviderReadiness } from "@/lib/qa-acceptance/config";
import { createAuthorizedProductionPaymentProviderRegistry } from "@/lib/payments/providers/payment-provider-registry";
import { listPaymentProviders } from "@/lib/services/payment-query.service";
import { getCustomerPaymentPage } from "@/lib/services/payment-customer-query.service";
import { CustomerPaymentPageParamsSchema } from "@/lib/validation/payments";
import { getCustomerPaymentStatusPresentation } from "@/lib/payment-presentation/payment-status";

import {
  evaluateControlledAcceptanceAccess,
  isControlledAcceptancePaymentAuthorized,
  toControlledAcceptanceCents,
} from "@/lib/payments/controlled-acceptance.service";
import { PaymentError } from "@/lib/payments/errors";
import type { CustomerPaymentPageDto } from "@/lib/dto/payment.dto";

async function parcelProvider(page: CustomerPaymentPageDto, userId: string) {
  let registry = await createAuthorizedProductionPaymentProviderRegistry();
  const readiness = () => listPaymentProviders(registry).data.find((entry) => entry.code === "PAYSTACK");
  const standard = readiness();
  if (standard?.checkoutReadiness.ready || page.canCheckout === false) return standard;

  const approved = page.preparedPaymentId
    ? await isControlledAcceptancePaymentAuthorized(page.preparedPaymentId, userId).catch(() => false)
    : await evaluateControlledAcceptanceAccess({
        userId,
        subject: { kind: "COURIER_ORDER", subjectId: page.orderId },
        storeIds: page.storeId ? [page.storeId] : undefined,
        amountCents: toControlledAcceptanceCents(page.orderTotal ?? page.amount),
      }).then((access) => access.eligible && access.alreadyConsumedSubject).catch(() => false);
  if (!approved) return standard;
  registry = await createAuthorizedProductionPaymentProviderRegistry({ controlledAcceptanceApproved: true });
  return readiness();
}

export const metadata: Metadata = {
  title: "Order payment",
  robots: { index: false, follow: false, nocache: true },
};

export default async function OrderPaymentPage({
  params,
  searchParams,
}: {
  params: Promise<{ orderReference: string }>;
  searchParams?: Promise<{ storeId?: string | string[] }>;
}) {
  const user = await requireAuth();
  const parsed = CustomerPaymentPageParamsSchema.safeParse(await params);
  if (!parsed.success) notFound();
  const { storeId } = (await searchParams) ?? {};
  if (storeId !== undefined && (typeof storeId !== "string" || !storeId.trim() || storeId.length > 128)) notFound();
  const page = await getCustomerPaymentPage(user, parsed.data.orderReference, storeId).catch((error: unknown) => {
    if (error instanceof PaymentError && ["PAYMENT_PAYER_NOT_AUTHORIZED", "STORE_CONTEXT_AMBIGUOUS"].includes(error.code)) return null;
    throw error;
  });
  if (!page) notFound();
  const qaCtx = page.isQaAcceptance
    ? await resolveQaAcceptanceSessionContext(user.id).catch(() => null)
    : null;
  const providerConfig = page.isQaAcceptance
    ? (qaCtx
        ? buildQaSandboxProviderReadiness().find((entry) => entry.code === "PAYSTACK")
        : {
            code: "PAYSTACK" as const,
            environment: "sandbox" as const,
            blockReason: "QA_ACCEPTANCE_INACTIVE",
            checkoutReadiness: { ready: false },
            eftReadiness: { ready: false },
          })
    : await parcelProvider(page, user.id);
  if (!providerConfig) notFound();

  const activation = !page.isQaAcceptance ? await evaluateLiveCommerceActivation(process.env).catch(() => null) : null;
  const walletActive = !page.isQaAcceptance && isCommercialOperationIncluded("PARCEL_WALLET_CHECKOUT") && Boolean(activation?.publicCheckoutExposed || providerConfig.checkoutReadiness.ready);
  const effectiveCanCheckout = page.isQaAcceptance && !qaCtx ? false : page.canCheckout;
  const effectiveBlockReason =
    page.isQaAcceptance && !qaCtx
      ? "QA sandbox payment is restricted to active enrolled QA acceptance accounts."
      : page.checkoutBlockReason;

  return (
    <ProtectedPageFrame className="max-w-2xl">
      <ProtectedPageHeader
        eyebrow="Secure payment"
        title={page.payment?.status === "SUCCEEDED" ? "Payment details" : `Pay for ${page.orderReference}`}
        description="Review the amount and payment status for this booking."
      />
      <OperationalPanel className="space-y-5">
        <dl className="grid gap-4 sm:grid-cols-2">
          <div>
            <dt className="text-xs font-bold uppercase text-[var(--kt-text-muted)]">
              Order reference
            </dt>
            <dd className="mt-1 font-bold">{page.orderReference}</dd>
          </div>
          <div>
            <dt className="text-xs font-bold uppercase text-[var(--kt-text-muted)]">
              Amount
            </dt>
            <dd className="mt-1 font-mono text-xl font-black">
              ZAR {page.amount}
            </dd>
          </div>
          <div>
            <dt className="text-xs font-bold uppercase text-[var(--eo-text-muted)]">
              Payment status
            </dt>
            <dd className="mt-1">
              <ProtectedStatus
                {...getCustomerPaymentStatusPresentation(page.payment?.status)}
              />
            </dd>
          </div>
          <div>
            <dt className="text-xs font-bold uppercase text-[var(--kt-text-muted)]">
              Provider
            </dt>
            <dd className="mt-1">{page.payment && page.payment.provider !== "PAYSTACK" && page.canCheckout === false
              ? "Recorded payment" : !page.payment && page.canCheckout === false ? "Online payment unavailable" : "Paystack"}</dd>
          </div>
        </dl>
        {page.collectionNotice && <p role="status">{page.collectionNotice}</p>}
        {page.paymentDueAtIso && page.payment?.status !== "SUCCEEDED" && <p>Payment deadline is {formatDashboardDateTime(page.paymentDueAtIso)}.</p>}
        {effectiveCanCheckout === false ? (
          <p role="status" className="text-sm">
            {effectiveBlockReason}
          </p>
        ) : (
          <PaymentCheckoutClient
            orderId={page.orderId}
            orderReference={page.orderReference}
            storeContextId={page.storeId ?? undefined}
            initialPayment={page.payment}
            paymentDueAtIso={page.paymentDueAtIso}
            payableAmount={page.amount}
            walletAvailable={page.walletAvailable}
            provider={{
              active: providerConfig.checkoutReadiness.ready,
              eftActive: providerConfig.eftReadiness.ready,
              walletActive,
              environment: providerConfig.environment,
              blockReason: providerConfig.blockReason,
            }}
          />
        )}
      </OperationalPanel>
    </ProtectedPageFrame>
  );
}
