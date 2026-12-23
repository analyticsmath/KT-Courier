import type { NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import { requireBusinessApi } from "@/lib/client-platform/business-auth";
import { failure, json, mutation } from "@/lib/client-platform/api";
import { updateStoreTerritory } from "@/lib/services/store-selling-territory.service";
export async function PATCH(request: NextRequest) {
  const storeId = request.nextUrl.searchParams.get("storeId");
  const denied = await requireBusinessApi("/api/store/profile/selling-territory", storeId);
  if (denied) return denied;
  const session = await getCurrentUser();
  if (!session) return json({ error: "Authentication required." }, 401);
  const parsed = await mutation(request, "store-selling-territory");
  if ("response" in parsed) return parsed.response;
  try { return json(await updateStoreTerritory(session.id, parsed.body, storeId)); }
  catch (error) { return failure(error); }
}
