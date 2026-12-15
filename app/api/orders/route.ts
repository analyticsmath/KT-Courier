import { type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import { createOrder, listOrders } from "@/lib/services/orders.service";
import { CreateOrderSchema } from "@/lib/validation/order";
import { formatZodErrors } from "@/lib/validation/auth";
import {
  created,
  unauthorized,
  forbidden,
  unprocessable,
  serverError,
  paginated,
  conflict,
  parsePagination,
  tooManyRequests,
} from "@/lib/api/response";
import { OrderStatus } from "@/types/db";
import { checkIpRateLimit, RATE_LIMITS } from "@/lib/security/rate-limit";
import { enforceSameOriginRequest } from "@/lib/security/request-origin";
import { PricingError } from "@/lib/pricing/errors";
import { resolveQaAcceptanceSessionContext } from "@/lib/qa-acceptance/access";
import { evaluateLiveCommerceActivation } from "@/lib/runtime/commercial-release-authority.server";
import {
  ControlledAcceptanceError,
  evaluateControlledAcceptanceAccess,
  executeWithControlledAcceptanceCourierSlot,
  toControlledAcceptanceCents,
} from "@/lib/payments/controlled-acceptance.service";

const ALLOWED_ROLES = ["CUSTOMER", "STORE"] as const;

export async function POST(req: NextRequest) {
  const originFailure = await enforceSameOriginRequest(req);
  if (originFailure) return originFailure;

  const user = await getCurrentUser();
  if (!user) return unauthorized();
  if (!ALLOWED_ROLES.includes(user.role as (typeof ALLOWED_ROLES)[number]))
    return forbidden();

  // Rate limit by user ID to prevent order flooding from authenticated users
  const rl = await checkIpRateLimit(
    req,
    `order-create:${user.id}`,
    RATE_LIMITS.ORDER_CREATE,
  );
  if (!rl.ok) return tooManyRequests(rl.retryAfterSeconds);

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return unprocessable("Invalid request body.");
  }

  const parsed = CreateOrderSchema.safeParse(body);
  if (!parsed.success) {
    return unprocessable(
      "Validation failed.",
      formatZodErrors(parsed.error.issues),
    );
  }

  try {
    const qaCtx = await resolveQaAcceptanceSessionContext(user.id).catch(() => null);
    const business = user.role === "STORE" || req.headers.get("X-KT-Workspace") === "STORE";
    let launchScopeVersion: number | null = null;
    let useControlledSlot: { amountCents: number; storeIds?: string[]; slotKey: string; reference: string } | null = null;
    if (!qaCtx) {
      const activation = await evaluateLiveCommerceActivation(process.env);
      launchScopeVersion = activation.launchScopeVersion ?? null;
      const commerceBlocked =
        !activation.localValidationBypassActive &&
        ((activation.runtime === "production" && !activation.publicCheckoutExposed) ||
          (activation.switchSource === "KT_COMMERCE_ENABLED" && !activation.globalRequested));
      if (commerceBlocked) {
        const preCheck = await evaluateControlledAcceptanceAccess({ userId: user.id }).catch(() => null);
        if (!preCheck?.eligible) {
          return Response.json(
            {
              error: "Public parcel checkout is currently unavailable.",
              code: activation.primaryBlockReason ?? "CHECKOUT_PUBLIC_DISABLED",
            },
            { status: 503, headers: { "Cache-Control": "no-store" } },
          );
        }
        const quote = await prisma.pricingQuote.findFirst({
          where: { id: parsed.data.pricingQuoteId },
          select: { id: true, total: true, storeId: true },
        }).catch(() => null);
        const amountCents = quote ? toControlledAcceptanceCents(quote.total) : 0;
        if (!quote || amountCents <= 0) {
          return Response.json(
            { error: "Public parcel checkout is currently unavailable.", code: "CONTROLLED_ACCEPTANCE_QUOTE_REQUIRED" },
            { status: 503, headers: { "Cache-Control": "no-store" } },
          );
        }
        useControlledSlot = {
          amountCents,
          storeIds: quote.storeId ? [quote.storeId] : undefined,
          slotKey: `quote:${quote.id}`,
          reference: quote.id,
        };
      }
    }
    const runCreate = () =>
      createOrder(
        user,
        parsed.data,
        business,
        undefined,
        undefined,
        qaCtx ? { isQaAcceptance: true, qaAcceptanceRunId: qaCtx.activeRunId } : undefined,
        useControlledSlot ? {
          controlledSubject: {
            userId: user.id, kind: "COURIER_ORDER", subjectId: useControlledSlot.slotKey,
            amountCents: useControlledSlot.amountCents, storeIds: useControlledSlot.storeIds,
          },
        } : { launchScopeVersion },
      );
    const order = useControlledSlot
      ? await executeWithControlledAcceptanceCourierSlot(
          {
            userId: user.id,
            storeIds: useControlledSlot.storeIds,
            amountCents: useControlledSlot.amountCents,
            slotKey: useControlledSlot.slotKey,
            reference: useControlledSlot.reference,
            operationId: `order-book:${useControlledSlot.slotKey}`,
            verifyCommittedSubject: () =>
              prisma.order.findFirst({
                where: {
                  pricingQuoteId: parsed.data.pricingQuoteId,
                  customerId: user.id,
                },
                select: { id: true, orderNumber: true },
              }),
          },
          runCreate,
        )
      : await runCreate();
    return created(order);
  } catch (err) {
    if (err instanceof ControlledAcceptanceError) {
      if (err.status === 403) return forbidden(err.message);
      if (err.status === 422) return unprocessable(err.message, { code: err.code });
      return Response.json({ error: err.message, code: err.code }, { status: err.status, headers: { "Cache-Control": "no-store" } });
    }
    const msg = err instanceof Error ? err.message : "Unknown error";
    if (msg === "No store found for this account.") {
      return forbidden(
        "No store account found. Please complete your store profile.",
      );
    }
    if (err instanceof PricingError) {
      if (err.status === 403) return forbidden(err.message);
      if (err.status === 409) return conflict(err.message);
      return unprocessable(err.message, { code: err.code });
    }
    return serverError();
  }
}

export async function GET(req: NextRequest) {
  const user = await getCurrentUser();
  if (!user) return unauthorized();
  if (!ALLOWED_ROLES.includes(user.role as (typeof ALLOWED_ROLES)[number]))
    return forbidden();

  const sp = req.nextUrl.searchParams;
  const { page, pageSize } = parsePagination(sp);
  const statusParam = sp.get("status") as OrderStatus | null;

  const { data, total } = await listOrders(
    user,
    {
      status: statusParam ?? undefined,
      page,
      pageSize,
    },
    user.role === "STORE" || req.headers.get("X-KT-Workspace") === "STORE",
  );

  return paginated(data, total, page, pageSize);
}
