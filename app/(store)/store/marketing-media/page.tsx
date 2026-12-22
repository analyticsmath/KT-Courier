import { StoreBrandingUploader } from "@/components/store/StoreBrandingUploader";
import { MarketingArtworkUpload } from "@/components/forms/MarketingArtworkUpload";
import { requireBusinessPage } from "@/lib/client-platform/business-auth";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";

export default async function MarketingMediaPage() {
  await requireBusinessPage("/store/marketing-media");
  return (
    <ProtectedPageFrame>
      <ProtectedPageHeader
        eyebrow="Merchant growth"
        title="Marketing artwork"
        description="Manage store cover artwork and upload images for your authorized campaign team. Store branding is not paid advertising."
      />
      <OperationalPanel title="Store logo and cover artwork"><StoreBrandingUploader /></OperationalPanel>
      <OperationalPanel title="Campaign artwork">
        <MarketingArtworkUpload />
      </OperationalPanel>
    </ProtectedPageFrame>
  );
}
