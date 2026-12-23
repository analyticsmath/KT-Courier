import { sellerCategoryScope } from "@/lib/catalog/seller-module-eligibility";
import { scopeStoreHref } from "@/lib/client-platform/store-context-links";
import { requireBusinessPage } from "@/lib/client-platform/business-auth";
import Link from "next/link";
import { publicParcelProfiles } from "@/lib/commercial/parcel-profiles";
import { prisma } from "@/lib/db/prisma";
import { StoreCatalogWizard } from "@/components/catalog/StoreCatalogWizard";
import { ProtectedState } from "@/components/protected-v2/feedback/ProtectedState";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import {
  StoreCatalogNavigation,
  StorefrontAvailability,
} from "@/components/protected-v2/store/StoreCatalogNavigation";
import { getCurrentStoreForCatalogPage } from "@/lib/services/catalog-page.service";
import { validateProductTypeAttributeSchema } from "@/lib/catalog/product-type-schema";
import { getStoreVatPricingContext } from "@/lib/catalog/store-vat-context";

export default async function NewStoreCatalogProductPage() {
  await requireBusinessPage("/store/catalog/products/new");
  const { user, store } = await getCurrentStoreForCatalogPage();
  const [productTypes, categories, inventoryLocations, packageLimits, vatContext, modifierGroups] = await Promise.all([
    prisma.productTypeDefinition.findMany({
      where: { status: { in: ["APPROVED", "ACTIVE"] } },
      select: {
        id: true,
        name: true,
        code: true,
        versionNumber: true,
        attributeSchema: true,
        complianceSchema: true,
      },
      orderBy: [{ name: "asc" }, { versionNumber: "desc" }],
    }),
    prisma.catalogCategory.findMany({
      where: { ...sellerCategoryScope, status: { in: ["ACTIVE", "DRAFT"] } },
      select: { id: true, name: true, path: true, parentId: true, displayOrder: true, productTypeMappings: { select: { productTypeDefinitionId: true, isPrimary: true, productTypeDefinition: { select: { code: true } } } } },
      orderBy: { path: "asc" },
    }),
    prisma.inventoryLocation.findMany({ where: { storeId: store.id, status: "ACTIVE" }, select: { publicReference: true, name: true }, orderBy: { name: "asc" } }),
    publicParcelProfiles(),
    getStoreVatPricingContext(store.id),
    prisma.storeModifierGroup.findMany({
      where: { storeId: store.id, status: "ACTIVE" },
      select: {
        name: true,
        description: true,
        minimumSelections: true,
        maximumSelections: true,
        isRequired: true,
        options: {
          where: { status: "ACTIVE" },
          orderBy: { displayOrder: "asc" },
          select: { name: true, priceDelta: true, displayOrder: true },
        },
      },
      orderBy: { name: "asc" },
    }),
  ]);
  const existingModifierGroups = modifierGroups.map((group) => ({
    name: group.name,
    ...(group.description ? { description: group.description } : {}),
    minimumSelections: group.minimumSelections,
    maximumSelections: group.maximumSelections,
    isRequired: group.isRequired,
    options: group.options.map((opt, idx) => ({
      name: opt.name,
      priceDelta: opt.priceDelta.toFixed(2),
      currency: "ZAR" as const,
      displayOrder: opt.displayOrder ?? idx,
    })),
  }));
  const authoringTypes = productTypes.filter(type => validateProductTypeAttributeSchema(type.attributeSchema).length === 0);
  return (
    <ProtectedPageFrame>
      <ProtectedPageHeader
        breadcrumbs={[
          { label: "Catalog", href: "/store/catalog" },
          { label: "Products", href: "/store/catalog/products" },
          { label: "New product" },
        ]}
        title="New product"
        description="Add product details, photos, price and stock. Save a draft, then submit it for review."
        actions={
          <Link
            className="inline-flex min-h-11 items-center rounded-[var(--eo-radius-control)] border border-[var(--eo-line-strong)] px-3 text-sm font-semibold"
            href={scopeStoreHref("/store/catalog/products", store.id)}
          >
            Back to products
          </Link>
        }
      />
      <StoreCatalogNavigation storeId={store.id} />
      {authoringTypes.length && categories.length ? (
        <StoreCatalogWizard
          storeId={store.id}
          key={`${user.id}:${store.id}`}
          draftOwnerKey={`${encodeURIComponent(user.id)}:${encodeURIComponent(store.id)}`}
          packageLimits={packageLimits}
          productTypes={authoringTypes}
          categories={categories.map(category => ({ ...category, productTypeCodes: (category.productTypeMappings.some(mapping => mapping.isPrimary) ? category.productTypeMappings.filter(mapping => mapping.isPrimary) : category.productTypeMappings).map(mapping => mapping.productTypeDefinition.code) }))}
          inventoryLocations={inventoryLocations}
          vatContext={vatContext}
          existingModifierGroups={existingModifierGroups}
        />
      ) : (
        <ProtectedState
          kind="unavailable"
          title="Catalog foundations are required"
          description="An approved product-type version and an available category are required before a store product draft can be created."
        />
      )}
      <StorefrontAvailability />
    </ProtectedPageFrame>
  );
}
