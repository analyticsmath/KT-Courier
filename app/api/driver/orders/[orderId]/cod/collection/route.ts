import { type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import { prisma } from "@/lib/db/prisma";
import { badRequest, forbidden, ok, serverError, tooManyRequests, unauthorized, unprocessable } from "@/lib/api/response";
import { CashOnDeliveryError, recordCashCollection } from "@/lib/services/cash-on-delivery.service";
import { checkIpRateLimit, RATE_LIMITS } from "@/lib/security/rate-limit";
import { CodCollectionSchema } from "@/lib/validation/cash-on-delivery";
import { formatZodErrors } from "@/lib/validation/auth";
import { enforceSameOriginRequest } from "@/lib/security/request-origin";

export async function POST(request: NextRequest, { params }: { params: Promise<{ orderId: string }> }) {
  const origin = await enforceSameOriginRequest(request); if (origin) return origin;
  const user = await getCurrentUser(); if (!user) return unauthorized(); if (user.role !== "DRIVER" || user.status !== "ACTIVE") return forbidden();
  const limit = await checkIpRateLimit(request, `cod-collection:${user.id}`, RATE_LIMITS.COD_COLLECTION); if (!limit.ok) return tooManyRequests(limit.retryAfterSeconds);
  const parsed = CodCollectionSchema.safeParse(await request.json().catch(() => null)); if (!parsed.success) return unprocessable("Validation failed.", formatZodErrors(parsed.error.issues));
  const driver = await prisma.driverProfile.findUnique({ where: { userId: user.id }, select: { id: true, status: true } }); if (!driver || driver.status !== "ACTIVE") return forbidden();
  try {
    const receipt = await recordCashCollection({
      orderId: (await params).orderId, collectorDriverId: driver.id, actorUserId: user.id, ...parsed.data,
    });
    // Retries may load the related order. Keep the public receipt identical.
    return ok({ orderId: receipt.orderId, status: receipt.status });
  }
  catch (error) { if (error instanceof CashOnDeliveryError) return badRequest(error.message); return serverError(); }
}
