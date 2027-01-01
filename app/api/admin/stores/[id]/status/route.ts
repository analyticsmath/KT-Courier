import { type NextRequest } from "next/server";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { getStoreDetail, setStoreStatus, StoreActivationReadinessError, StoreStatusConflict } from "@/lib/services/admin-stores.service";
import { StoreCertificationError } from "@/lib/admin/store-checkout-certification.service";
import {
  ok,
  conflict,
  notFound,
  unprocessable,
  serverError,
} from "@/lib/api/response";
import { StoreStatusUpdateSchema } from "@/lib/validation/admin";
import { formatZodErrors } from "@/lib/validation/auth";
import { StoreStatus } from "@/types/db";
import { enforceSameOriginRequest } from "@/lib/security/request-origin";

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const originFailure = await enforceSameOriginRequest(req);
  if (originFailure) return originFailure;

  const auth = await requireAdminApiPermission(PERMISSIONS.STORES_APPROVE, {
    request: req,
  });
  if (auth.response) return auth.response;
  const session = auth.user;

  const { id } = await params;
  const existing = await getStoreDetail(id);
  if (!existing) return notFound("Store not found.");

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return unprocessable("Invalid request body.");
  }

  const parsed = StoreStatusUpdateSchema.safeParse(body);
  if (!parsed.success) {
    return unprocessable("Validation failed.", formatZodErrors(parsed.error.issues));
  }

  // Legacy first-time approvals carry no revision. Never interpret one as
  // an instruction to lift an existing suspension or disablement.
  if (parsed.data.status === "ACTIVE" && ["SUSPENDED", "DISABLED"].includes(existing.status)
      && (!parsed.data.expectedStatus || !parsed.data.expectedUpdatedAt)) {
    return conflict("Refresh the store and review the restriction before reactivating it.");
  }

  try {
    const updated = await setStoreStatus(id, parsed.data.status as StoreStatus, {
      actorUserId: session.id,
      reason: parsed.data.reason,
      expectedStatus: parsed.data.expectedStatus ?? existing.status,
      expectedUpdatedAt: parsed.data.expectedUpdatedAt ?? existing.updatedAt.toISOString(),
    });

    return ok({ id: updated.id, status: updated.status });
  } catch (error) {
    if (error instanceof StoreStatusConflict) return conflict(error.message);
    if (error instanceof StoreCertificationError) {
      return unprocessable(error.message);
    }
    if (error instanceof StoreActivationReadinessError) {
      return unprocessable(error.message);
    }
    return serverError();
  }
}
