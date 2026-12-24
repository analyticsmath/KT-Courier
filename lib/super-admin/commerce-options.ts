import { z } from "zod";
import { prisma } from "@/lib/db/prisma";

const storeId = z.string().trim().min(1).max(64);
export const commerceOptionsQuery = z.object({
  kind: z.enum(["stores", "types", "categories", "products", "variants", "offers", "draftOffers"]),
  storeId: storeId.optional(),
  search: z.string().trim().max(100).default(""),
  page: z.coerce.number().int().min(1).max(50_000_000).default(1),
}).strict().refine(input => ["stores", "types", "categories"].includes(input.kind) || Boolean(input.storeId));

export type CommerceOptionsQuery = z.infer<typeof commerceOptionsQuery>;
export type CommerceOption = { value: string; label: string };
export type CommerceResults = { items: CommerceOption[]; hasNext: boolean };
const pageSize = 30;
function result(items: CommerceOption[]): CommerceResults {
  return { items: items.slice(0, pageSize), hasNext: items.length > pageSize };
}

export async function listCommerceOptions(input: CommerceOptionsQuery): Promise<CommerceResults> {
  const { kind, page, search, storeId } = input;
  const bounds = { take: pageSize + 1, skip: (page - 1) * pageSize };
  const match = { contains: search, mode: "insensitive" as const };
  const editable = { status: { in: ["PENDING", "ACTIVE"] as ("PENDING" | "ACTIVE")[] } };
  if (kind === "stores") {
    const stores = await prisma.store.findMany({
      ...bounds, where: { ...editable, ...(search && { OR: [{ name: match }, { slug: match }] }) },
      select: { id: true, name: true, slug: true, status: true }, orderBy: [{ name: "asc" }, { id: "asc" }],
    });
    return result(stores.map(s => ({ value: s.id, label: `${s.name} · /${s.slug} (${s.status.toLowerCase()})` })));
  }
  if (kind === "types") {
    const types = await prisma.productTypeDefinition.findMany({
      ...bounds, where: { status: { in: ["APPROVED", "ACTIVE"] }, ...(search && { OR: [{ name: match }, { code: match }] }) },
      select: { id: true, name: true, versionNumber: true, code: true }, orderBy: [{ name: "asc" }, { id: "asc" }],
    });
    return result(types.map(t => ({ value: t.id, label: `${t.name} · ${t.code} v${t.versionNumber}` })));
  }
  if (kind === "categories") {
    const categories = await prisma.catalogCategory.findMany({
      ...bounds, where: { status: "ACTIVE", ...(search && { OR: [{ name: match }, { path: match }] }) },
      select: { id: true, path: true }, orderBy: [{ path: "asc" }, { id: "asc" }],
    });
    return result(categories.map(c => ({ value: c.id, label: c.path })));
  }
  if (!storeId) throw new Error("Choose a store first.");
  const owner = { scope: "STORE_PRIVATE" as const, sourceStoreId: storeId, sourceStore: editable };
  if (kind === "products") {
    const products = await prisma.catalogProduct.findMany({
      ...bounds, where: { ...owner, status: { in: ["DRAFT", "NEEDS_CHANGES"] },
        ...(search && { OR: [{ title: match }, { publicReference: match }] }) },
      orderBy: [{ title: "asc" }, { id: "asc" }], select: { publicReference: true, version: true, title: true },
    });
    return result(products.map(p => ({
      value: JSON.stringify({ publicReference: p.publicReference, productVersion: p.version }),
      label: p.title + " · " + p.publicReference,
    })));
  }
  if (kind === "variants") {
    const variants = await prisma.catalogProductVariant.findMany({
      ...bounds, where: { product: { ...owner, status: { not: "ARCHIVED" } }, status: { not: "ARCHIVED" },
        ...(search && { OR: [{ title: match }, { product: { title: match } }, { publicReference: match }, { skuReference: match }] }) },
      orderBy: [{ product: { title: "asc" } }, { title: "asc" }, { id: "asc" }],
      select: { id: true, productId: true, publicReference: true, title: true, product: { select: { title: true } } },
    });
    return result(variants.map(v => ({
      value: JSON.stringify({ productId: v.productId, variantId: v.id }),
      label: `${v.product.title} · ${v.title} · ${v.publicReference}`,
    })));
  }
  const offers = await prisma.storeCatalogOffer.findMany({
    ...bounds, where: { storeId, store: editable, status: kind === "draftOffers" ? "DRAFT" : { not: "ARCHIVED" },
      ...(search && { OR: [{ storeSku: match }, { publicReference: match }, { product: { title: match } }, { variant: { title: match } }] }) },
    orderBy: [{ storeSku: "asc" }, { id: "asc" }],
    select: { id: true, storeSku: true, publicReference: true, version: true, product: { select: { title: true } }, variant: { select: { title: true } } },
  });
  return result(offers.map(o => ({
    value: kind === "draftOffers" ? o.id : JSON.stringify({ offerPublicReference: o.publicReference, offerVersion: o.version }),
    label: `${o.product.title} / ${o.variant.title} · ${o.storeSku}`,
  })));
}
