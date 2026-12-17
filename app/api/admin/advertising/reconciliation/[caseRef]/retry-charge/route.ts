import { createHash } from "node:crypto";
import { apiRouteError } from "@/lib/api/route-error";
import { type NextRequest } from "next/server";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { ok, forbidden, notFound, unprocessable } from "@/lib/api/response";
import { prisma } from "@/lib/db/prisma";
import { checkIpRateLimit } from "@/lib/security/rate-limit";
import { AdvertisingBillingService } from "@/lib/advertising/billing.service";

export async function POST(request: NextRequest, { params }: { params: Promise<{ caseRef: string }> }) {
  // 1. Authenticate and authorize
  const auth = await requireAdminApiPermission(PERMISSIONS.ADVERTISING_RECONCILIATION_MANAGE, { request });
  if (auth.response) return auth.response;

  // 2. Enforce explicit DENY
  const override = await prisma.userPermission.findFirst({
    where: { userId: auth.user.id, permission: { key: PERMISSIONS.ADVERTISING_RECONCILIATION_MANAGE } },
    select: { effect: true }
  });
  if (override?.effect === "DENY") {
    return forbidden("Explicit DENY is active for this permission.");
  }

  // 3. Enforce same-origin policy
  const origin = request.headers.get("origin");
  const host = request.headers.get("host");
  if (origin && !origin.includes(host || "")) {
    return forbidden("Same-origin policy violation.");
  }

  // 4. Rate limiting
  const rateLimit = await checkIpRateLimit(request, "ad-reconciliation:retry-charge", { max: 30, windowMs: 10 * 60 * 1000 });
  if (!rateLimit.ok) {
    return new Response(JSON.stringify({ error: "Too many requests." }), { status: 429 });
  }

  try {
    const { caseRef } = await params;
    const body = await request.json();
    const existing = await prisma.advertisingReconciliationCase.findUnique({
      where: { publicReference: caseRef }
    });
    if (!existing) return notFound("Reconciliation case not found.");

    if (existing.reason !== "VALID_CLICK_WITHOUT_CHARGE" || !existing.measurementEventId) {
      return unprocessable("This case is not a recoverable missing click charge.");
    }
    // The case is the authority, not browser-submitted financial identifiers.
    if (body?.measurementEventId && body.measurementEventId !== existing.measurementEventId) {
      return unprocessable("Measurement event does not belong to this case.");
    }
    const event = await prisma.advertisingMeasurementEvent.findUnique({
      where: { id: existing.measurementEventId },
      select: { id: true, campaignVersionId: true, sessionFingerprint: true },
    });
    if (!event || (existing.campaignVersionId && event.campaignVersionId !== existing.campaignVersionId)) {
      return unprocessable("The case no longer matches its canonical campaign event.");
    }
    const operationId = `ad-click:${event.id}`;
    const requestHash = createHash("sha256").update(operationId).digest("hex");
    const service = new AdvertisingBillingService();
    const result = await service.chargeValidAdvertisingClick({
      measurementEventId: event.id,
      sessionFingerprint: event.sessionFingerprint ?? "",
      operationId, requestHash,
    });
    if (result.status !== "CHARGED" || !result.ledgerJournalId || result.measurementEventId !== event.id ||
        result.campaignVersionId !== event.campaignVersionId) {
      return unprocessable("Charge is not ledger-confirmed. Reconciliation is still required.");
    }
    await prisma.advertisingReconciliationCase.updateMany({
      where: { id: existing.id, measurementEventId: event.id, status: { in: ["OPEN", "MONITORING"] } },
      data: { status: "RESOLVED", resolvedAt: new Date(), resolutionCode: "CANONICAL_CLICK_CHARGE_CONFIRMED", clickChargeId: result.id, ledgerJournalId: result.ledgerJournalId },
    });
    return ok({ message: "Charge retry completed", result });
  } catch (error) {
    return apiRouteError(error, { fallbackMessage: "Failed to retry click charge.", domainErrorStatus: 422 });
  }
}
