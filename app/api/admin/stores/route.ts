import { type NextRequest } from "next/server";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { listStores } from "@/lib/services/admin-stores.service";
import { paginated, parsePagination } from "@/lib/api/response";
import { parseStoreDirectory } from "@/lib/admin/store-directory-filters";

export async function GET(req: NextRequest) {
  const auth = await requireAdminApiPermission(PERMISSIONS.STORES_READ, {
    request: req,
  });
  if (auth.response) return auth.response;

  const sp = req.nextUrl.searchParams;
  const { page, pageSize } = parsePagination(sp);

  const { options } = parseStoreDirectory(Object.fromEntries(sp), "ALL");
  const featuredParam = sp.get("featured");
  const featured =
    featuredParam === "true" ? true : featuredParam === "false" ? false : undefined;

  const { data, total } = await listStores({
    ...options,
    featured,
    missingDefaultPickup: options.missingDefaultPickup || sp.get("missingDefaultPickup") === "true",
    checkoutBlocked: options.checkoutBlocked || sp.get("checkoutBlocked") === "true",
    page,
    pageSize,
  });

  return paginated(data, total, page, pageSize);
}
