import { requireBusinessPage } from "@/lib/client-platform/business-auth";
import { EditorialTable } from "@/components/protected-v2/data/EditorialTable";
import { ProtectedState } from "@/components/protected-v2/feedback/ProtectedState";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { StoreCatalogNavigation } from "@/components/protected-v2/store/StoreCatalogNavigation";
import { getCurrentStoreForCatalogPage } from "@/lib/services/catalog-page.service";
import { inventoryReceiptTemplate } from "@/lib/catalog/inventory-receipt-template";
import { listStoreInventory } from "@/lib/services/catalog-inventory.service";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { storeCatalogPermission } from "@/lib/catalog/catalog-auth";
import { InventoryCsvUpload } from "@/components/store/InventoryCsvUpload";
import { InventoryLocationForm } from "@/components/store/InventoryLocationForm";
import { listStoreInventoryLocations } from "@/lib/services/catalog-inventory-location.service";

export default async function StoreCatalogInventoryPage({ searchParams }: {
  searchParams?: Promise<{ stockOffer?: string | string[] }>;
}) {
  await requireBusinessPage("/store/catalog/inventory");
  const { store, user } = await getCurrentStoreForCatalogPage(PERMISSIONS.CATALOG_INVENTORY_READ);
  const [inventory, manage, locations] = await Promise.all([listStoreInventory(store.id), storeCatalogPermission(user.id, PERMISSIONS.CATALOG_INVENTORY_MANAGE), listStoreInventoryLocations(store.id)]);
  const target = (await searchParams)?.stockOffer;
  const activeLocations = locations.filter(location => location.status === "ACTIVE");
  const byReference = new Map(inventory.map(item => [item.publicReference, item]));
  const template = inventoryReceiptTemplate(inventory, activeLocations).map(row => {
    const item = byReference.get(row.inventoryReference)!;
    return {
      ...row,
      label: item.offer.product.title + " — " + item.offer.variant.title + " (" + item.offer.storeSku + ")",
      locationName: activeLocations.find(location => location.publicReference === row.locationReference)?.name,
    };
  });
  // A deep link may only select an item already in this store's receipt list.
  const selected = typeof target === "string" && target
    ? template.find(row => byReference.get(row.inventoryReference)?.offer.publicReference === target)
    : undefined;
  return (
    <ProtectedPageFrame>
      <ProtectedPageHeader
        eyebrow="Catalog"
        title="Inventory"
        description="Track available stock by location and record the units you receive. Reserved stock stays protected."
      />
      <StoreCatalogNavigation storeId={store.id} />
      {manage.allowed && <InventoryLocationForm />}
      {locations.length > 0 && <OperationalPanel title="Stock locations"><ul className="space-y-2 text-sm">{locations.map(location => <li key={location.publicReference} className="break-words">{location.name} · {location.status === "ACTIVE" ? "Active" : "Inactive"}{location.isPrimary ? " · Primary" : ""}</li>)}</ul></OperationalPanel>}
      {target && !manage.allowed && <p role="status">Ask the store owner or an inventory manager to record this stock receipt.</p>}
      {manage.allowed && <>
        {target && !selected && <p role="status">This offer is unavailable for receipts. Check the store, stock tracking and active locations before selecting another item.</p>}
        <InventoryCsvUpload
          key={store.id + ":" + (selected?.inventoryReference ?? "")}
          template={template}
          initialReference={selected?.inventoryReference}
          locations={activeLocations.map(location => ({ value: location.publicReference, label: location.name }))}
        />
      </>}
      {inventory.length ? (
        <EditorialTable
          caption="Store inventory records"
          mobileMode="stack"
          rows={inventory.map((item) => ({ id: item.id, item }))}
          columns={[
            {
              id: "product",
              header: "Product",
              priority: "primary",
              cell: ({ item }) => (
                <div>
                  <p className="font-semibold">{item.offer.product.title}</p>
                  <p className="mt-1 text-xs text-[var(--eo-text-muted)]">
                    {item.offer.variant.title} · {item.offer.storeSku}
                  </p>
                </div>
              ),
            },
            {
              id: "tracking",
              header: "Tracking",
              priority: "secondary",
              cell: ({ item }) => item.trackingMode.replaceAll("_", " "),
            },
            {
              id: "locations",
              header: "Locations",
              align: "end",
              priority: "secondary",
              cell: ({ item }) => item.levels.length,
            },
            {
              id: "available",
              header: "Available",
              align: "end",
              priority: "optional",
              cell: ({ item }) =>
                item.trackingMode === "TRACKED"
                  ? item.levels.filter(level => level.location.status === "ACTIVE").reduce(
                      (total, level) => total + level.available,
                      0,
                    )
                  : "Policy-managed",
            },
          ]}
        />
      ) : (
        <ProtectedState
          kind="empty"
          title="No inventory records are available"
          description="Create a product with a store offer, then return here to record stock."
        />
      )}
      <OperationalPanel title="Stock records" padding="compact">
        <p className="text-sm text-[var(--eo-text-secondary)]">
          Use the SKU to match the product and variant. Record only the units you received.
          Available stock excludes reservations and inactive locations. One location must have enough stock to fulfil the order.
        </p>
      </OperationalPanel>
    </ProtectedPageFrame>
  );
}
