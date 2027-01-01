import { storeEditVersion, StoreEditConflict } from "@/lib/storefront/store-edit-version";
import { OwnerReviewRequestSchema, StoreApplicationFollowUpError, submitStoreProfileForReview } from "@/lib/admin/store-application-follow-up";
import { requireBusinessApi } from "@/lib/client-platform/business-auth";
import { type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import {
  getStoreProfile,
  updateStoreProfile,
} from "@/lib/services/profiles.service";
import { ok, conflict, forbidden, unauthorized, unprocessable, serverError } from "@/lib/api/response";
import { StoreProfileUpdateSchema } from "@/lib/validation/profile";
import { formatZodErrors } from "@/lib/validation/auth";

import { getStorePickupSaveFeedback } from "@/lib/admin/store-pickup-preflight.service";
import { enforceSameOriginRequest } from "@/lib/security/request-origin";

export async function GET(req?: NextRequest) {
  const storeId = req?.nextUrl?.searchParams.get("storeId");
  const workspaceDenied = await requireBusinessApi("/api/store/profile", storeId);
  if (workspaceDenied) return workspaceDenied;
  const session = await getCurrentUser();
  if (!session) return unauthorized();

  const profile = await getStoreProfile(session.id, storeId);
  return ok(profile);
}

export async function PATCH(req: NextRequest) {
  const storeId = req.nextUrl?.searchParams.get("storeId");
  const workspaceDenied = await requireBusinessApi("/api/store/profile", storeId);
  if (workspaceDenied) return workspaceDenied;
  const originFailure = await enforceSameOriginRequest(req);
  if (originFailure) return originFailure;

  const session = await getCurrentUser();
  if (!session) return unauthorized();

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return unprocessable("Invalid request body.");
  }

  if (body && typeof body === "object" && "submitStoreProfile" in body) {
    const request = OwnerReviewRequestSchema.safeParse(body);
    if (!storeId || !request.success) return unprocessable("Select a store and reload its review status.");
    try {
      return ok(await submitStoreProfileForReview(storeId, session.id, request.data.submitStoreProfile.expectedEventId));
    } catch (error) {
      if (!(error instanceof StoreApplicationFollowUpError)) return serverError();
      if (error.code === "OWNER_REQUIRED") return forbidden(error.message);
      return error.code === "PROFILE_INCOMPLETE" ? unprocessable(error.message) : conflict(error.message);
    }
  }

  const parsed = StoreProfileUpdateSchema.safeParse(body);
  if (!parsed.success) {
    return unprocessable(
      "Validation failed.",
      formatZodErrors(parsed.error.issues),
    );
  }

  try {
    const updated = await updateStoreProfile(session.id, parsed.data, storeId);
    return ok({ ...updated, profileVersion: updated.store ? storeEditVersion(updated.store, "profile") : undefined,
      pickupPreflight: updated.store ? await getStorePickupSaveFeedback(updated.store.id) : null });
  } catch (error) {
    if (error instanceof StoreEditConflict) return conflict(error.message);
    return serverError();
  }
}
