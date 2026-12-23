import { SellerBannerManager } from "@/components/store/SellerBannerManager";
import { listSellerBanners } from "@/lib/promotions/seller-storefront-banner.service";
import { storeAccess } from "@/lib/client-platform/store-access";
import { prisma } from "@/lib/db/prisma";
import { StoreBrandingUploader } from "@/components/store/StoreBrandingUploader";
import { MarketingArtworkUpload } from "@/components/forms/MarketingArtworkUpload";
import { requireBusinessPage } from "@/lib/client-platform/business-auth";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";

export default async function MarketingMediaPage() {
  const a = await requireBusinessPage("/store/marketing-media");
  const { store } = await storeAccess(a.user.id, "marketing.artwork");
  const [banners, products] = await Promise.all([
    listSellerBanners(store.id),
    prisma.storefrontProductDocument.findMany({ where: { storeId: store.id, status: "ACTIVE", searchable: true, product: { publicationStatus: "PUBLISHED" }, publicationSnapshot: { status: "PUBLISHED" } }, distinct: ["productPublicReference"], select: { productPublicReference: true, title: true }, orderBy: { title: "asc" }, take: 200 }),
  ]);
  return (
    <ProtectedPageFrame>
      <ProtectedPageHeader
        eyebrow="Merchant growth"
        title="Marketing artwork"
        description="Manage store cover artwork and upload images or short videos for your authorized campaign team. Store branding is not paid advertising."
      />
      <OperationalPanel title="Store logo and cover artwork"><StoreBrandingUploader key={store.id} storeId={store.id} /></OperationalPanel>
      <OperationalPanel title="Storefront promotional banners"><SellerBannerManager key={store.id} storeId={store.id} initial={banners} products={products} /></OperationalPanel>
      <OperationalPanel title="Campaign artwork">
        <MarketingArtworkUpload />
      </OperationalPanel>
    </ProtectedPageFrame>
  );
}
