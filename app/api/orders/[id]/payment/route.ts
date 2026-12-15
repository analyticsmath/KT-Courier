import type { NewCommerceAdmissionContext } from "@/lib/runtime/new-commerce-admission.server";
import { type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import { noStoreJson, paymentApiError, readBoundedPaymentJsonRequest, resolveExplicitStoreContextId } from "@/lib/payments/customer-api-policy";
import { enforceSameOriginRequest } from "@/lib/security/request-origin";
import { checkIpRateLimit, RATE_LIMITS } from "@/lib/security/rate-limit";
import { evaluateLiveCommerceActivation } from "@/lib/runtime/commercial-release-authority.server";
import {
  evaluateControlledAcceptanceAccess,
  toControlledAcceptanceCents,
} from "@/lib/payments/controlled-acceptance.service";
import { resolveQaAcceptanceSessionContext } from "@/lib/qa-acceptance/access";
import { prepareOrderPayment } from "@/lib/services/payment-preparation.service";
import { OrderPaymentParamsSchema, PaymentOperationSchema } from "@/lib/validation/payments";

const ALLOWED_ROLES = new Set(["CUSTOMER", "STORE"]);

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const originFailure = await enforceSameOriginRequest(request, { path: "/api/orders/[id]/payment" });
  if (originFailure) return originFailure;
  const user = await getCurrentUser();
  if (!user) return noStoreJson({ error: "Authentication required." }, 401);
  if (!ALLOWED_ROLES.has(user.role)) return noStoreJson({ error: "Payment is unavailable for this account." }, 403);
  const rate = await checkIpRateLimit(request, `payment-prepare:${user.id}`, RATE_LIMITS.PAYMENT_PREPARE);
  if (!rate.ok) return noStoreJson({ error: "Too many payment requests." }, 429);
  const validated = await readBoundedPaymentJsonRequest(request);
  if ("response" in validated) return validated.response;
  const resolvedParams = await params;
  const parsedParams = OrderPaymentParamsSchema.safeParse({ orderId: resolvedParams.id });
  if (!parsedParams.success) return noStoreJson({ error: "Order not found." }, 404);
  const parsed = PaymentOperationSchema.safeParse(validated.body);
  if (!parsed.success) return noStoreJson({ error: "A valid operationId is required." }, 422);
  try {
    const storeContextId = resolveExplicitStoreContextId(request, parsed.data.storeContextId);
    const [qaCtx, orderMeta] = await Promise.all([
      resolveQaAcceptanceSessionContext(user.id).catch(() => null),
      prisma.order.findUnique({
        where: { id: parsedParams.data.orderId },
        select: {
          id: true,
          isQaAcceptance: true,
          storeId: true,
          priceEstimate: true,
          payments: { where: { status: "SUCCEEDED" }, select: { id: true }, take: 1 },
        },
      }).catch(() => null),
    ]);
    let admission: NewCommerceAdmissionContext | undefined;
    const hasExistingPayment = Boolean(orderMeta?.payments?.length);
    if (!qaCtx && !orderMeta?.isQaAcceptance && !hasExistingPayment) {
      const activation = await evaluateLiveCommerceActivation(process.env);
      admission = { launchScopeVersion: activation.launchScopeVersion };
      const commerceBlocked =
        !activation.localValidationBypassActive &&
        ((activation.runtime === "production" && !activation.publicCheckoutExposed) ||
          (activation.switchSource === "KT_COMMERCE_ENABLED" && !activation.globalRequested));
      if (commerceBlocked) {
        const controlled = await evaluateControlledAcceptanceAccess({
          userId: user.id,
          storeIds: orderMeta?.storeId ? [orderMeta.storeId] : undefined,
          amountCents: orderMeta?.priceEstimate ? toControlledAcceptanceCents(orderMeta.priceEstimate) : undefined,
          subject: orderMeta?.id ? { kind: "COURIER_ORDER", subjectId: orderMeta.id } : undefined,
        }).catch(() => null);
        if (!controlled?.eligible || !controlled.alreadyConsumedSubject) {
          return noStoreJson(
            {
              error: "Public parcel payment preparation is currently unavailable.",
              code: controlled?.reason ?? activation.primaryBlockReason ?? "CHECKOUT_PUBLIC_DISABLED",
            },
            503,
          );
        }
        if (orderMeta) admission = {
          controlledSubject: {
            userId: user.id, kind: "COURIER_ORDER", subjectId: orderMeta.id,
            storeIds: orderMeta.storeId ? [orderMeta.storeId] : undefined,
            amountCents: toControlledAcceptanceCents(orderMeta.priceEstimate),
          },
        };
      }
    }
    const payment = await prepareOrderPayment(
      { id: user.id, email: user.email },
      {
        orderId: parsedParams.data.orderId,
        idempotencyKey: parsed.data.operationId,
        walletAmount: parsed.data.walletAmount,
        ...(storeContextId ? { storeContextId } : {}),
      },
      admission,
    );
    return noStoreJson({
      payment: {
        publicReference: payment.publicReference,
        orderReference: payment.order.reference,
        amount: payment.amount,
        currency: payment.currency,
        provider: payment.provider,
        status: payment.status,
        updatedAt: payment.updatedAt,
      },
    });
  } catch (error) {
    return paymentApiError(error);
  }
}
