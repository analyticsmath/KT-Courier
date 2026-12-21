import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";

export async function GET(request: Request) {
  const promotion = await requireAdminApiPermission(PERMISSIONS.PROMOTIONS_MANAGE, { request });
  if (promotion.response) return promotion.response;
  const customer = await requireAdminApiPermission(PERMISSIONS.CUSTOMERS_READ, { request });
  if (customer.response) return customer.response;
  const q = new URL(request.url).searchParams.get("q")?.trim() ?? "";
  const headers = { "Cache-Control": "private, no-store, max-age=0" };
  if (q.length < 2 || q.length > 120) return NextResponse.json([], { headers });
  const rows = await prisma.user.findMany({
    where: { role: "CUSTOMER", status: "ACTIVE", isQaAcceptance: false, OR: [{ name: { contains: q, mode: "insensitive" } }, { email: { contains: q, mode: "insensitive" } }] },
    select: { id: true, name: true, email: true }, orderBy: [{ name: "asc" }, { id: "asc" }], take: 25,
  });
  return NextResponse.json(rows.map(row => ({ id: row.id, label: row.name ? `${row.name} · ${row.email}` : row.email })), { headers });
}
