import type { NextRequest } from "next/server";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { readStoreReadinessCensus, parseCensusFilter, storeReadinessCensusCsv } from "@/lib/admin/store-readiness-census";
import { prisma } from "@/lib/db/prisma";
import { checkRateLimit } from "@/lib/security/rate-limit";
import { tooManyRequests } from "@/lib/api/response";

export async function GET(request: NextRequest) {
  const auth = await requireAdminApiPermission(PERMISSIONS.STORES_READ, { request });
  if (auth.response) return auth.response;
  const limit = await checkRateLimit(`store-readiness-census:${auth.user.id}`, { max: 30, windowMs: 10 * 60 * 1000, distributedRequired: true });
  if (!limit.ok) return tooManyRequests(limit.retryAfterSeconds);
  const query = request.nextUrl.searchParams;
  try {
    const csv = query.get("format") === "csv";
    const census = await readStoreReadinessCensus({
      filter: parseCensusFilter(query.get("filter")), page: Number(query.get("page")), pageSize: csv ? 250 : 25,
    });
    const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
    if (!csv) return Response.json({ data: census }, { headers });
    await prisma.adminActivityLog.create({ data: { actorUserId: auth.user.id, action: "VIEW", entityType: "StoreReadinessCensus", message: "Exported a bounded, contact-data-free store readiness census page.", metadata: { page: census.page, filter: parseCensusFilter(query.get("filter")), rowCount: census.rows.length, asOf: census.asOf } } });
    return new Response(storeReadinessCensusCsv(census.rows, census.asOf), { headers: { ...headers, "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="store-readiness-census-page-${census.page}.csv"` } });
  } catch {
    return Response.json({ error: "Store census could not be completed. Retry; no incomplete counts have been returned." }, { status: 503, headers: { "Cache-Control": "private, no-store" } });
  }
}
