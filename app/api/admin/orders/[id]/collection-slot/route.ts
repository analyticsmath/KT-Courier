import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { enforceSameOriginRequest } from "@/lib/security/request-origin";
import { rescheduleCourierCollection } from "@/lib/services/courier-collection-reschedule.service";
import { ShipmentDocumentError } from "@/lib/shipment-documents/contracts";
import { PricingError } from "@/lib/pricing/errors";
const schema = z.object({ scheduledFor: z.iso.datetime({ offset: true }), expectedScheduledFor: z.iso.datetime(), reason: z.string().trim().min(5).max(300) }).strict();
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const origin = await enforceSameOriginRequest(request); if (origin) return origin;
  const auth = await requireAdminApiPermission(PERMISSIONS.ORDERS_STATUS_MANAGE, { request }); if (auth.response) return auth.response;
  const parsed = schema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Enter a valid South African collection time and reason." }, { status: 422 });
  try {
    return NextResponse.json(await rescheduleCourierCollection({ orderId: (await params).id, actorUserId: auth.user.id,
      scheduledFor: new Date(parsed.data.scheduledFor), expectedScheduledFor: parsed.data.expectedScheduledFor, reason: parsed.data.reason }));
  } catch (error) {
    if (error instanceof ShipmentDocumentError) {
      return NextResponse.json({ error: "Collection unchanged. " + error.message, code: error.code }, { status: error.statusCode });
    }
    if (error instanceof PricingError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    return NextResponse.json({ error: "Collection could not be rescheduled. Reload the order and try again." }, { status: 409 });
  }
}
