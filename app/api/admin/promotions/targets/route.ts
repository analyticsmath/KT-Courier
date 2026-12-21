import { NextResponse } from "next/server";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { prisma } from "@/lib/db/prisma";

export async function GET(request: Request) {
  const auth = await requireAdminApiPermission(PERMISSIONS.PROMOTIONS_MANAGE, { request });
  if (auth.response) return auth.response;
  const q = new URL(request.url).searchParams.get("q")?.trim() ?? "";
  const headers = { "Cache-Control": "private, no-store, max-age=0" };
  if (q.length < 2 || q.length > 120) return NextResponse.json([], { headers });
  const [products, categories] = await Promise.all([
    prisma.product.findMany({ where: { title: { contains: q, mode: "insensitive" } }, select: { id: true, title: true }, orderBy: [{ title: "asc" }, { id: "asc" }], take: 25 }),
    prisma.catalogCategory.findMany({ where: { name: { contains: q, mode: "insensitive" } }, select: { id: true, name: true }, orderBy: [{ name: "asc" }, { id: "asc" }], take: 25 }),
  ]);
  return NextResponse.json([...products.map(row => ({ id: row.id, label: row.title, kind: "PRODUCT" })), ...categories.map(row => ({ id: row.id, label: row.name, kind: "CATEGORY" }))], { headers });
}
