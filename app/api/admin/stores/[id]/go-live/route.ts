import type { NextRequest } from "next/server";
import { requireSuperAdminApi } from "@/lib/auth/admin-api";
import { enforceSameOriginRequest } from "@/lib/security/request-origin";
import { badRequest, ok, serverError, unprocessable, conflict, notFound, forbidden } from "@/lib/api/response";
import { PlatformError } from "@/lib/client-platform/contracts";
import { StoreCertificationError } from "@/lib/admin/store-checkout-certification.service";
import { StoreActivationReadinessError, StoreStatusConflict } from "@/lib/services/admin-stores.service";
import { approveStoreAndGoLive, StoreOwnerGoLiveSchema } from "@/lib/admin/store-owner-go-live.service";
import { ListingRefreshError } from "@/lib/admin/store-listing-refresh";

export const maxDuration = 120;

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const origin = await enforceSameOriginRequest(request);
  if (origin) return origin;
  const auth = await requireSuperAdminApi({ request });
  if (auth.response) return auth.response;
  const parsed = StoreOwnerGoLiveSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return badRequest("Confirm the reviewed store details and provide a review reason.");
  try {
    const { id } = await params;
    return ok(await approveStoreAndGoLive(id, auth.user.id, parsed.data));
  } catch (error) {
    if (error instanceof PlatformError) {
      if (error.status === 403) return forbidden(error.message);
      if (error.status === 404) return notFound(error.message);
      if (error.status === 409) return conflict(error.message);
      return unprocessable(error.message);
    }
    if (error instanceof StoreStatusConflict) return conflict(error.message);
    if (error instanceof StoreCertificationError || error instanceof StoreActivationReadinessError || error instanceof ListingRefreshError) {
      return unprocessable(error.message);
    }
    console.error("Combined store approval failed", error);
    return serverError("Could not confirm publication. Refresh this store before retrying; completed approvals are retained.");
  }
}
