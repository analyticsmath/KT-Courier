import { LiveDeliveryStatusRefresh } from "@/components/tracking/LiveDeliveryStatusRefresh";
import { shouldRefreshParcelStatus } from "@/lib/tracking/delivery-status-refresh";
import { formatDashboardDateTime } from "@/lib/dashboard-insights/dashboard-period";
import { Conversations } from "@/components/forms/Conversations";
import { CourierTrackingMap } from "@/components/maps/CourierTrackingMap";
import { getPublicPodForOrder } from "@/lib/services/proof-of-delivery.service";
import { storeAccess } from "@/lib/client-platform/store-access";
import { membershipAllows } from "@/lib/client-platform/store-permissions";
import { requireBusinessPage } from "@/lib/client-platform/business-auth";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { CancelOrderButton } from "@/components/orders/CancelOrderButton";
import { ActivityTimeline } from "@/components/protected-v2/feedback/ActivityTimeline";
import { ProtectedStatus } from "@/components/protected-v2/feedback/ProtectedStatus";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { getCurrentUser } from "@/lib/auth/current-user";
import { getOrder } from "@/lib/services/orders.service";
import { prisma } from "@/lib/db/prisma";
import { getDeliveryTypeConfig } from "@/lib/constants/statuses";
import { CUSTOMER_CANCELLABLE_STATUSES } from "@/lib/constants/order-status";
import { formatDate, formatDateTime } from "@/lib/utils/formatters";
import { getOrderDocumentAvailability } from "@/lib/shipment-documents/service";
import { listTrackingShareGrants } from "@/lib/tracking/recipient-access.server";
import { OrderShipmentDocumentsPanel } from "@/components/shipment-documents/OrderShipmentDocumentsPanel";

export const metadata: Metadata = { title: "Store delivery request" };

export default async function StoreOrderDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<{ storeId?: string }>;
}) {
  const { id } = await params;
  const { storeId } = (searchParams ? await searchParams : {}) ?? {};
  await requireBusinessPage("/store/orders/[id]", storeId);
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  const order = await getOrder(user, id, true, storeId);
  if (!order) notFound();
  const cod = await prisma.cashOnDelivery.findUnique({
    where: { orderId: order.id },
    select: { policyMode: true, cashObligation: true, cashCollected: true },
  });
  const access = await storeAccess(user.id, "orders", storeId ?? order.store?.id ?? null);
  const storeQuery = `?storeId=${encodeURIComponent(access.store.id)}`;
  const canPay =
    access.owner || membershipAllows(access.permissions, "finance");
  const canChat = access.owner || membershipAllows(access.permissions, "chat");
  const canTrackDelivery = access.owner || membershipAllows(access.permissions, "deliveries");
  const [pod, documentAvailability, grantsResult] = await Promise.all([
    canTrackDelivery && ["DELIVERED", "COMPLETED"].includes(order.status) ? getPublicPodForOrder(order.id) : Promise.resolve(null),
    canTrackDelivery ? getOrderDocumentAvailability(order.id) : Promise.resolve(null),
    canTrackDelivery
      ? listTrackingShareGrants({ user, orderId: order.id, explicitStoreId: access.store.id }).catch(() => ({ grants: [], hasMore: false }))
      : Promise.resolve({ grants: [], hasMore: false }),
  ]);
  const canCancel = CUSTOMER_CANCELLABLE_STATUSES.includes(
    order.status as (typeof CUSTOMER_CANCELLABLE_STATUSES)[number],
  );
  return (
    <ProtectedPageFrame>
      <LiveDeliveryStatusRefresh active={shouldRefreshParcelStatus(order.status)} />
      <ProtectedPageHeader
        breadcrumbs={[
          { label: "Orders", href: `/store/orders${storeQuery}` },
          { label: order.orderNumber },
        ]}
        title={order.orderNumber}
        description={`${getDeliveryTypeConfig(order.deliveryType).label} · created ${formatDate(order.createdAt)}`}
        actions={
          <>
            <Link
              className="inline-flex min-h-11 items-center rounded-[var(--eo-radius-control)] border border-[var(--eo-line-strong)] px-3 text-sm font-semibold"
              href={`/store/orders${storeQuery}`}
            >
              Back to orders
            </Link>
            <Link
              className="inline-flex min-h-11 items-center rounded-[var(--eo-radius-control)] bg-[var(--eo-signal)] px-3 text-sm font-semibold text-white"
              href={`/store/new-delivery${storeQuery}&repeatFrom=${encodeURIComponent(order.id)}`}
            >
              Create similar
            </Link>
          </>
        }
      />
      <OperationalPanel title="Delivery request status" padding="compact">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <ProtectedStatus label={order.status.replaceAll("_", " ")} />
          <p className="text-sm text-[var(--eo-text-secondary)]">
            Tracking number: <strong>{order.orderNumber}</strong>. This is a store-created courier request, not a marketplace
            fulfilment order.
          </p>
        </div>
        {canCancel ? (
          <div className="mt-4 border-t border-[var(--eo-line-soft)] pt-4">
            <CancelOrderButton
              business
              orderId={order.id}
              redirectTo={`/store/orders${storeQuery}`}
              storeContextId={access.store.id}
            />
          </div>
        ) : null}
      </OperationalPanel>
      <div className="grid gap-5 sm:grid-cols-2">
        <OperationalPanel title="Collection point" padding="compact">
          <AddressBlock
            line1={order.pickupAddress?.line1}
            city={order.pickupAddress?.city}
            fallback={order.pickupSummary}
          />
        </OperationalPanel>
        <OperationalPanel title="Destination" padding="compact">
          <AddressBlock
            line1={order.dropoffAddress?.line1}
            city={order.dropoffAddress?.city}
            fallback={order.dropoffSummary}
          />
        </OperationalPanel>
      </div>
      <OperationalPanel title="Request details" padding="compact">
        <dl className="grid gap-4 text-sm sm:grid-cols-2">
          <div>
            <dt className="font-semibold text-[var(--eo-text-muted)]">
              Service
            </dt>
            <dd className="mt-1">
              {getDeliveryTypeConfig(order.deliveryType).label}
            </dd>
          </div>
          <div>
            <dt className="font-semibold text-[var(--eo-text-muted)]">
              Parcels
            </dt>
            <dd className="mt-1">{order.parcelCount}</dd>
          </div>
          {order.parcelDescription ? (
            <div>
              <dt className="font-semibold text-[var(--eo-text-muted)]">
                Parcel description
              </dt>
              <dd className="mt-1">{order.parcelDescription}</dd>
            </div>
          ) : null}
          {order.scheduledFor ? (
            <div>
              <dt className="font-semibold text-[var(--eo-text-muted)]">
                Scheduled for
              </dt>
              <dd className="mt-1">{order.collectionNotice ?? formatDashboardDateTime(order.scheduledFor)}</dd>
            </div>
          ) : null}
        </dl>
      </OperationalPanel>
      {canPay && (
        <OperationalPanel title="Payment">
          {cod?.policyMode === "FULL_COD" ? (
            <p role="status" className="text-sm font-medium">
              {cod.cashObligation.sub(cod.cashCollected).isZero()
                ? `Cash collected · R ${cod.cashCollected.toFixed(2)}`
                : `Pay R ${cod.cashObligation.sub(cod.cashCollected).toFixed(2)} cash to the assigned driver at delivery`}
            </p>
          ) : (
            <Link
              className="inline-flex min-h-11 items-center border rounded-[var(--eo-radius-control)] px-4"
              href={`/orders/${encodeURIComponent(order.orderNumber)}/payment${storeQuery}`}
            >
              Review payment
            </Link>
          )}
        </OperationalPanel>
      )}
      {canTrackDelivery && ["PICKUP_SCHEDULED", "PICKED_UP", "IN_TRANSIT", "DELIVERY_ATTEMPTED"].includes(order.status) && (
        <OperationalPanel title="Live delivery tracking">
          <CourierTrackingMap scope="PARCEL" reference={order.id} />
        </OperationalPanel>
      )}
      {pod && (
        <OperationalPanel title="Proof of delivery" padding="compact">
          <dl className="grid gap-3 text-sm sm:grid-cols-2">
            <div><dt className="font-semibold">Confirmation</dt><dd>{pod.methodLabel}</dd></div>
            <div><dt className="font-semibold">Delivered</dt><dd>{formatDateTime(pod.deliveredAt)}</dd></div>
            <div><dt className="font-semibold">Recipient</dt><dd>{pod.recipientName}</dd></div>
            {pod.publicNote && <div><dt className="font-semibold">Delivery note</dt><dd>{pod.publicNote}</dd></div>}
          </dl>
          <p className="mt-3 text-xs text-[var(--eo-text-secondary)]">Live driver location is no longer shared after delivery.</p>
        </OperationalPanel>
      )}
      {documentAvailability && <OrderShipmentDocumentsPanel
        orderStatus={order.status}
        orderId={order.id}
        orderNumber={order.orderNumber}
        viewerRole="STORE"
        explicitStoreId={access.store.id}
        availability={documentAvailability}
        initialGrants={grantsResult.grants}
        hasOlderGrants={grantsResult.hasMore}
      />}
      {canChat && (
        <OperationalPanel title="Delivery chat">
          <Conversations scope="STORE" deliveryOrderId={order.id} storeContextId={access.store.id} />
        </OperationalPanel>
      )}
      <OperationalPanel title="Status activity" padding="compact">
        {order.statusHistory.length ? (
          <ActivityTimeline
            ariaLabel="Store courier request status activity"
            items={order.statusHistory.map((event) => ({
              id: event.id,
              title: event.status.replaceAll("_", " "),
              description: event.note ?? undefined,
              timestamp: formatDateTime(event.createdAt),
            }))}
          />
        ) : (
          <p className="text-sm text-[var(--eo-text-secondary)]" role="status">
            No status activity is available.
          </p>
        )}
      </OperationalPanel>
    </ProtectedPageFrame>
  );
}

function AddressBlock({
  line1,
  city,
  fallback,
}: {
  line1?: string | null;
  city?: string | null;
  fallback: string;
}) {
  return (
    <p className="text-sm leading-6 text-[var(--eo-text-secondary)]">
      {line1 ? [line1, city].filter(Boolean).join(", ") : fallback}
    </p>
  );
}
