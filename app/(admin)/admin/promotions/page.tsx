import Link from "next/link";
import { SellerBannerManager } from "@/components/store/SellerBannerManager";
import { listSellerBanners } from "@/lib/promotions/seller-storefront-banner.service";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { hasPermission } from "@/lib/auth/permissions";
import { AdminPromotionDraftForm } from "@/components/admin/AdminPromotionManager";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
import { listAdminPromotionRecords } from "@/lib/client-platform/promotion-authoring.service";
export default async function Page() {
  const user = await requireAdminPagePermission(PERMISSIONS.PROMOTIONS_READ),
    rows = await listAdminPromotionRecords(user);
  const can = (permissionKey: string) => hasPermission({ userId: user.id, role: user.role, permissionKey });
  const [canManage, canTarget, canReview, banners] = await Promise.all([can(PERMISSIONS.PROMOTIONS_MANAGE), can(PERMISSIONS.CUSTOMERS_READ), can(PERMISSIONS.PROMOTIONS_APPROVE), listSellerBanners()]);
  return (
    <ProtectedPageFrame>
      <ProtectedPageHeader
        title="Promotion review"
        description="Review submitted business campaign rules and monitor their recorded status."
      />
      <OperationalPanel title="Cashback programmes"><Link href="/admin/cashback" className="underline">Manage cashback offers, awards and recovery</Link></OperationalPanel>
      {canManage && <OperationalPanel title="Create a platform promotion"><AdminPromotionDraftForm canTargetCustomers={canTarget} /></OperationalPanel>}
      <OperationalPanel title="Merchant storefront artwork"><SellerBannerManager initial={banners} admin canReview={canReview} /></OperationalPanel>
      <OperationalPanel title="Latest 100 campaigns">
        {!rows.length ? (
          <p>No promotion campaigns are recorded.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left">
              <thead>
                <tr>
                  {[
                    "Campaign",
                    "Business",
                    "Status",
                    "Proposed budget",
                    "Redemptions",
                  ].map((t) => (
                    <th key={t} className="p-3">
                      {t}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((c) => (
                  <tr key={c.reference} className="border-t">
                    <td className="p-3">
                      <Link href={`/admin/promotions/${c.reference}`}>
                        {c.name}
                      </Link>
                    </td>
                    {[
                      c.storeName,
                      c.status,
                      `R ${c.proposedBudget}`,
                      String(c.redemptions),
                    ].map((v, i) => (
                      <td key={i} className="p-3">
                        {v}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </OperationalPanel>
    </ProtectedPageFrame>
  );
}
