import { type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/auth/permissions";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { forbidden, ok, serviceUnavailable, unauthorized } from "@/lib/api/response";
import { resolveLocationAccess, LocationAccessError } from "@/lib/services/location-access.service";

export async function GET(_request: NextRequest, { params }: { params: Promise<{ orderId: string }> }) {
  const response = await readLocation((await params).orderId);
  response.headers.set("Cache-Control", "private, no-store");
  return response;
}

async function readLocation(orderId: string) {
  try {
    const user = await getCurrentUser();
    if (!user) return unauthorized();
    if (["ADMIN", "SUPER_ADMIN"].includes(user.role) &&
      !await hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.DISPATCH_READ })) {
      return forbidden("LOCATION_ACCESS_DENIED");
    }
    const data = await resolveLocationAccess({
      actorUserId: user.id,
      actorRole: user.role,
      orderId,
      purpose: "ACTIVE_DELIVERY_TRACKING",
    });
    return ok({ data: { latestKnownLocation: data.projection, active: data.active } });
  } catch (error) {
    if (error instanceof LocationAccessError) return forbidden(error.code);
    return serviceUnavailable();
  }
}
