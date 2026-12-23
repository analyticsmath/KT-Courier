import { StoreProfileReview } from "@/components/store/StoreProfileReview";
import { WorkspaceRefresh } from "@/components/protected-v2/studio/WorkspaceRefresh";
import { requireBusinessPage } from "@/lib/client-platform/business-auth";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { StoreOverviewPage } from "@/components/protected-v2/store/StoreOverviewPage";
import { getCurrentUser } from "@/lib/auth/current-user";
import { getStoreDashboardData } from "@/lib/services/stores.service";
import { getStorePickupAddress } from "@/lib/services/store-addresses.service";
import { isMerchantPickupEvidenceComplete } from "@/lib/store-presentation/merchant-pickup-evidence";
import { listOrders } from "@/lib/services/orders.service";
import { listStoreOrderQueue } from "@/lib/store-orders/store-order.service";
import { getStoreEarningSummaryForOwner } from "@/lib/services/store-earning-summary.service";
import type { StoreFulfilmentQueue } from "@/lib/store-presentation/store-fulfilment-priority";
import {
  getStoreDashboardInsights,
  getStoreCourierInsights,
  getStoreCourierBreakdown,
} from "@/lib/dashboard-insights/store-dashboard-insights";
import { StoreOnboardingStatusBanner } from "@/components/store/StoreOnboardingStatusBanner";
import { QaSandboxBanner } from "@/components/qa-acceptance/QaSandboxBanner";
import { resolveQaAcceptanceSessionContext, resolveQaPrincipalForUser } from "@/lib/qa-acceptance/access";
import { getStoreOnboardingByStoreId } from "@/lib/services/store-onboarding.service";
import { parseDashboardPeriod } from "@/lib/dashboard-insights/dashboard-period";

export const metadata: Metadata = { title: "Store operations" };

export default async function StoreDashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ period?: string | string[] }>;
}) {
  const access = await requireBusinessPage("/store");
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  const period = parseDashboardPeriod(
    (await searchParams).period ?? "12_WEEKS",
  );

  const { store, user: storeUser } = await getStoreDashboardData(user.id);
  const [
    pickupState,
    courierRequests,
    marketplaceQueue,
    earnings,
    insight,
    courierInsight,
    courierBreakdown,
    onboarding,
    qaPrincipal,
    qaContext,
  ] = await Promise.all([
    getStorePickupAddress(user.id, "deliveries"),
    listOrders(user, { page: 1, pageSize: 5 }, true),
    store
      ? listStoreOrderQueue(store.id)
      : Promise.resolve({
          needsReview: [],
          customerActionRequired: [],
          accepted: [],
          preparing: [],
          readyForPickup: [],
          handoffInProgress: [],
          completedHandoff: [],
          rejectedOrCancelled: [],
          reconciliationRequired: [],
        }),
    store?.status === "ACTIVE"
      ? getStoreEarningSummaryForOwner(user.id).catch(() => null)
      : Promise.resolve(null),
    getStoreDashboardInsights(period),
    getStoreCourierInsights(period),
    getStoreCourierBreakdown(period),
    store ? getStoreOnboardingByStoreId(store.id) : Promise.resolve(null),
    resolveQaPrincipalForUser(user.id).catch(() => null),
    resolveQaAcceptanceSessionContext(user.id).catch(() => null),
  ]);

  const queue = marketplaceQueue as StoreFulfilmentQueue;
  return (
    <StoreOverviewPage
      storeId={store.id}
      onboardingBanner={
        <>
          {qaPrincipal ? (
            <QaSandboxBanner
              persona="QA Vendor Store"
              ctaHref={qaContext ? "/shop/qa" : undefined}
              ctaLabel={qaContext ? "View Private QA Storefront" : undefined}
              nonWithdrawable
            />
          ) : null}
          {access.owner && <StoreProfileReview storeId={store.id} userId={access.user.id} />}
          <StoreOnboardingStatusBanner storeId={store.id} onboarding={onboarding} />
        </>
      }
      storeName={store?.name ?? storeUser?.name ?? user.name ?? "Store"}
      storeStatus={store?.status ?? null}
      queue={queue}
      recentCourierOrders={courierRequests.data.map((order) => ({
        id: order.id,
        orderNumber: order.orderNumber,
        status: order.status,
        deliveryType: order.deliveryType,
        dropoffCity: order.dropoffCity,
        createdAt: order.createdAt,
      }))}
      pickupConfigured={isMerchantPickupEvidenceComplete(pickupState?.pickupAddress)}
      payableBalance={earnings?.payableBalance ?? null}
      courierBreakdown={courierBreakdown}
      courierInsight={courierInsight}
      insight={insight}
      refreshControl={<WorkspaceRefresh checkedAt={new Date().toISOString()} />}
      period={period}
    />
  );
}
