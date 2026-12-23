import { LiveDeliveryStatusRefresh } from "@/components/tracking/LiveDeliveryStatusRefresh";
import { shouldRefreshParcelStatus } from "@/lib/tracking/delivery-status-refresh";
import { canChangeCollection, orderCollectionFulfilmentBlock } from "@/lib/services/collection-slot-fulfilment";
import { formatDashboardDateTime } from "@/lib/dashboard-insights/dashboard-period";
import { CancelAssignmentForm } from "@/components/admin/CancelAssignmentForm";
import { CourierCollectionReschedule } from "@/components/admin/CourierCollectionReschedule";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AdminOrderStatusUpdate } from "@/components/admin/AdminOrderStatusUpdate";
import { AdminManualDelivery } from "@/components/admin/AdminManualDelivery";
import { CodDeliveryExceptionAction } from "@/components/admin/CodDeliveryExceptionAction";
import { isDeliveryAttemptEligible } from "@/lib/constants/delivery";
import { DispatchDriverReadiness } from "@/components/admin/DispatchDriverReadiness";
import { AdminAssignmentActions } from "@/components/protected-v2/admin/AdminAssignmentActions";
import { CourierTrackingMap } from "@/components/maps/CourierTrackingMap";
import { ActivityTimeline } from "@/components/protected-v2/feedback/ActivityTimeline";
import { ProtectedState } from "@/components/protected-v2/feedback/ProtectedState";
import { ProtectedStatus } from "@/components/protected-v2/feedback/ProtectedStatus";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
import { ProtectedContentGrid, ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { presentAssignmentStatus, presentOrderStatus } from "@/lib/admin-presentation/operational-status";
import { hasPermission } from "@/lib/auth/permissions";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { getAdminOrderDetail } from "@/lib/services/admin-orders.service";
import { getCourierPaymentReadiness } from "@/lib/services/courier-payment-readiness.service";
import { getAdminCodDeliveryReadiness } from "@/lib/services/admin-cod-delivery-readiness.service";
import { listAdminDeliveryEvidence } from "@/lib/services/admin-delivery-evidence.service";
import { listAdminHandoverEmailEvidence } from "@/lib/services/admin-handover-email-evidence.service";
import { getOrderActiveAssignment, getOrderAssignmentHistory } from "@/lib/services/admin-dispatch.service";
import { listEligibleDrivers } from "@/lib/services/driver-eligibility.service";
import { getOrderOperationalEvents } from "@/lib/services/admin-pickup-operations.service";
import { formatDateTime } from "@/lib/utils/formatters";
import { getOrderDocumentAvailability } from "@/lib/shipment-documents/service";
import { listTrackingShareGrants } from "@/lib/tracking/recipient-access.server";
import { OrderShipmentDocumentsPanel } from "@/components/shipment-documents/OrderShipmentDocumentsPanel";
import { prisma } from "@/lib/db/prisma";
import { QaSandboxBanner } from "@/components/qa-acceptance/QaSandboxBanner";

export const metadata: Metadata = { title: "Courier order" };

export default async function AdminOrderDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireAdminPagePermission(PERMISSIONS.ORDERS_READ);
  const { id } = await params;
  const order = await getAdminOrderDetail(id);
  if (!order) notFound();

  const [canManageStatus, canAssign, canReassign, canUnassign, activeAssignment, assignmentHistory, operationalEvents] = await Promise.all([
    hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.ORDERS_STATUS_MANAGE }),
    hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.DISPATCH_ASSIGN }),
    hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.DISPATCH_REASSIGN }),
    hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.DISPATCH_UNASSIGN }),
    getOrderActiveAssignment(id),
    getOrderAssignmentHistory(id),
    getOrderOperationalEvents(id),
  ]);
  const canViewTracking = await hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.DISPATCH_READ });
  // This page already requires ORDERS_READ. Restrict gallery reads to
  // order-owned delivery-proof objects at the private-media boundary.
  const [deliveryEvidence, handoverEmails, paymentReadiness, codReadiness, documentAvailability, grantsResult, orderQa, deliveryReview, driverReview, packageDeclaration] = await Promise.all([
    listAdminDeliveryEvidence(id),
    listAdminHandoverEmailEvidence(id),
    getCourierPaymentReadiness(id),
    getAdminCodDeliveryReadiness(user, id),
    getOrderDocumentAvailability(id),
    listTrackingShareGrants({ user, orderId: id }).catch(() => ({ grants: [], hasMore: false })),
    prisma.order.findUnique({ where: { id }, select: { isQaAcceptance: true, qaAcceptanceRunId: true, custodyEstablishedAt: true, marketplaceStoreOrderBridge: { select: { id: true } } } }),
    prisma.deliveryReview.findUnique({ where: { orderId: id }, select: { rating: true, body: true, createdAt: true, response: true } }),
    prisma.driverReview.findUnique({ where: { orderId: id }, select: { rating: true, body: true, createdAt: true, driver: { select: { displayName: true, driverCode: true } } } }),
    prisma.shipmentPackagePolicyDeclaration.findUnique({ where: { orderId: id }, select: { classification: true, fragile: true, highValue: true, declaredValue: true, currency: true, packagingConfirmed: true, insuranceRequested: true, acceptedAt: true, policyVersion: { select: { stableKey: true, versionNumber: true } } } }),
  ]);
  const collection = { ...orderQa, scheduledFor: order.scheduledFor, status: order.status };
  const changeable = orderQa && canChangeCollection(collection);
  const collectionBlock = changeable && orderCollectionFulfilmentBlock(collection, "DISPATCH");
  const eligible = !collectionBlock && (canAssign || canReassign)
    ? await listEligibleDrivers(order.deliveryRegionId ?? null, {
        orderId: order.id,
        isQaAcceptance: Boolean(orderQa?.isQaAcceptance),
        qaAcceptanceRunId: orderQa?.qaAcceptanceRunId ?? null,
      })
    : null;
  const candidates = eligible && order.deliveryRegionId ? [...eligible.recommended, ...eligible.available].map((driver) => ({ id: driver.id, driverCode: driver.driverCode, displayName: driver.displayName })) : [];
  const orderState = presentOrderStatus(order.status);

  return <ProtectedPageFrame>
    <LiveDeliveryStatusRefresh active={shouldRefreshParcelStatus(order.status)} />
    <ProtectedPageHeader eyebrow="Courier order" title={order.orderNumber} description={`${order.deliveryType.replaceAll("_", " ")} · created ${formatDateTime(order.createdAt)}`} breadcrumbs={[{ label: "Orders", href: "/admin/orders" }, { label: order.orderNumber }]} actions={<Link className="eo-inline-action" href="/admin/orders">Back to queue</Link>} />
    {orderQa?.isQaAcceptance ? (
      <QaSandboxBanner
        persona="QA Acceptance Order"
        ctaHref="/admin/qa-acceptance"
        ctaLabel="QA Control Center"
        description="Isolated QA acceptance order. Dispatch is restricted to active enrolled QA drivers scoped to this active QA run; documents and ledger entries remain strictly non-commercial."
        nonWithdrawable
      />
    ) : null}
    <ProtectedContentGrid
      contextRail={<>
        <OperationalPanel title="Current status"><ProtectedStatus label={orderState.label} tone={orderState.tone} /><p className="eo-panel-copy">{orderState.description}</p></OperationalPanel>
        <OperationalPanel title="Payment verification" description="Source-backed payment authorization; a payment link, browser return or provider response alone does not prove settlement.">
          <ProtectedStatus
            label={paymentReadiness.status === "PAID" ? "Paid · ledger confirmed"
              : paymentReadiness.status === "DEPOSIT_PAID_CASH_DUE" ? "Digital deposit paid · cash still due"
              : paymentReadiness.status === "CASH_DUE_ON_DELIVERY" ? "Cash due on delivery · unpaid"
              : paymentReadiness.status === "CASH_COLLECTED" ? "Cash collected · driver remittance pending"
              : paymentReadiness.status === "CASH_RECONCILED" ? "Cash collected and reconciled"
              : paymentReadiness.status === "RECONCILIATION_REQUIRED" ? "Payment requires reconciliation"
              : paymentReadiness.status === "PAYMENT_REQUIRED" ? "Digital payment required"
              : "Payment evidence unavailable"}
            tone={["PAID", "CASH_RECONCILED"].includes(paymentReadiness.status) ? "success" : ["CASH_DUE_ON_DELIVERY", "DEPOSIT_PAID_CASH_DUE", "CASH_COLLECTED"].includes(paymentReadiness.status) ? "information" : "warning"}
          />
          <dl className="eo-definition-list mt-3">
            {paymentReadiness.amount && <div><dt>{paymentReadiness.paymentScope === "MARKETPLACE_CHECKOUT"
              ? (paymentReadiness.status === "PAID" ? "Verified marketplace checkout total" : "Marketplace checkout payment record")
              : ["PAID", "DEPOSIT_PAID_CASH_DUE"].includes(paymentReadiness.status) ? "Verified digital amount"
              : paymentReadiness.status === "CASH_COLLECTED" ? "Total paid / collected (remittance pending)"
              : paymentReadiness.status === "CASH_RECONCILED" ? "Total paid / reconciled"
              : "Recorded amount (not verified for fulfilment)"}</dt><dd>ZAR {paymentReadiness.amount}</dd></div>}
            {paymentReadiness.cashDue && <div><dt>Cash due on delivery</dt><dd>ZAR {paymentReadiness.cashDue}</dd></div>}
            {paymentReadiness.paymentReference && <div><dt>Payment reference</dt><dd><Link href={`/admin/payments?publicReference=${encodeURIComponent(paymentReadiness.paymentReference)}`} className="eo-inline-action">{paymentReadiness.paymentReference}</Link></dd></div>}
            <div><dt>Dispatch eligibility</dt><dd>{paymentReadiness.dispatchEligible ? "Payment requirement satisfied" : "Blocked until verified"}</dd></div>
          </dl>
        </OperationalPanel>
        {codReadiness ? <OperationalPanel title="Cash collection" description="Cash exposure remains outstanding until recorded and reconciled.">
          <dl className="eo-definition-list mt-3">
            <div><dt>COD reference</dt><dd>{codReadiness.reference}</dd></div>
            <div><dt>Digital deposit paid / required</dt><dd>ZAR {codReadiness.digitalPaid} / {codReadiness.digitalRequired}</dd></div>
            <div><dt>Cash collected / required</dt><dd>ZAR {codReadiness.cashCollected} / {codReadiness.cashObligation}</dd></div>
            <div><dt>Cash outstanding</dt><dd>ZAR {codReadiness.cashOutstanding}</dd></div>
            <div><dt>Driver reference</dt><dd>{codReadiness.driverId ?? "No driver recorded"}</dd></div>
            <div><dt>Collection state</dt><dd>{codReadiness.status.replaceAll("_", " ")}</dd></div>
          </dl>
          <p className="mt-3 text-sm">Physical delivery review: {codReadiness.reviewStatus.replaceAll("_", " ")}</p>
          {codReadiness.reviewStatus === "PHYSICAL_DELIVERY_REVIEW_PENDING" && codReadiness.evidenceReference ? <p className="mt-2 text-sm">Evidence for review: {codReadiness.evidenceReference}. Open the matching private evidence in the delivery evidence section below.</p> : null}
          <Link className="eo-inline-action mt-3" href="/admin/cash-deposits">Review cash reconciliation</Link>
          {codReadiness.reviewStatus === "PHYSICAL_DELIVERY_REVIEW_PENDING" ? (
            codReadiness.reportedBy === user.id ? <p className="mt-3 text-sm">A different authorized cash reviewer must review this report.</p> : <CodDeliveryExceptionAction orderId={id} mode="review" evidence={[]} />
          ) : canManageStatus && isDeliveryAttemptEligible(order.status) && codReadiness.status === "READY_FOR_COLLECTION" && codReadiness.cashOutstanding !== "0.00" && codReadiness.reviewStatus !== "PHYSICAL_DELIVERY_VERIFIED" ? <CodDeliveryExceptionAction orderId={id} mode="report" evidence={deliveryEvidence.map(item => ({ reference: item.reference, label: item.driver }))} /> : null}
        </OperationalPanel> : null}
        {changeable && order.scheduledFor && (
          <OperationalPanel title="Scheduled collection">
            <p>Collection starts at {formatDashboardDateTime(order.scheduledFor)}.</p>
            {collectionBlock && <p role="status">{collectionBlock}</p>}
            {activeAssignment ? (
              <>
                <p>Release the current driver assignment before changing the collection time. This keeps the booking and payment in place.</p>
                {canUnassign && <CancelAssignmentForm orderId={id} assignmentId={activeAssignment.id} expectedVersion={activeAssignment.version} />}
              </>
            ) : canManageStatus ? (
              <CourierCollectionReschedule key={String(order.scheduledFor)} orderId={order.id} scheduledFor={new Date(order.scheduledFor).toISOString()} />
            ) : null}
          </OperationalPanel>
        )}
        <OperationalPanel title="Administrative state" tone="subtle"><dl className="eo-definition-list"><div><dt>Source</dt><dd>{order.source}</dd></div><div><dt>Region</dt><dd>{order.deliveryRegionName ?? "Not matched"}</dd></div><div><dt>Scheduled</dt><dd>{order.scheduledFor ? formatDateTime(order.scheduledFor) : "Not scheduled"}</dd></div>{order.paymentDueAt ? <div><dt>Payment deadline</dt><dd>{formatDateTime(order.paymentDueAt)}</dd></div> : null}</dl></OperationalPanel>
      </>}
    >
      <div className="grid gap-5">
        {(deliveryReview || driverReview) && <OperationalPanel title="Customer reviews">
          {deliveryReview && <div className="mb-3"><p className="font-semibold">Delivery experience · {deliveryReview.rating}/5 {deliveryReview.rating <= 2 && "(Low rating)"}</p><p className="text-sm whitespace-pre-wrap">{deliveryReview.body}</p>{deliveryReview.response && <p className="text-sm">Response: {deliveryReview.response}</p>}<small>{formatDateTime(deliveryReview.createdAt)}</small></div>}
          {driverReview && <div><p className="font-semibold">Driver {driverReview.driver.displayName ?? driverReview.driver.driverCode} · {driverReview.rating}/5 {driverReview.rating <= 2 && "(Low rating)"}</p><p className="text-sm whitespace-pre-wrap">{driverReview.body}</p><small>{formatDateTime(driverReview.createdAt)}</small> <Link className="underline text-sm" href={`/admin/driver-reviews?order=${encodeURIComponent(order.orderNumber)}`}>Driver reviews</Link></div>}
        </OperationalPanel>}
        <OperationalPanel title="Operational context" description="Customer and store identity is limited to the context needed to work this order.">
          <dl className="eo-detail-grid"><div><dt>Customer</dt><dd>{order.customer?.name ?? order.customer?.email ?? "Not attached"}</dd></div><div><dt>Store</dt><dd>{order.store?.name ?? "Not attached"}</dd></div><div><dt>Pickup</dt><dd>{order.pickupSummary}</dd></div><div><dt>Destination</dt><dd>{order.dropoffSummary}</dd></div><div><dt>Parcel</dt><dd>{order.parcelDescription ?? "No description"} · {order.parcelCount} parcel{order.parcelCount === 1 ? "" : "s"}</dd></div><div><dt>Estimate</dt><dd>{order.priceEstimate === null ? "Unavailable" : `${order.currency} ${order.priceEstimate.toFixed(2)}`}</dd></div></dl>
          {order.customerNote ? <p className="eo-internal-note"><strong>Customer note:</strong> {order.customerNote}</p> : null}
          {order.adminNote ? <p className="eo-internal-note"><strong>Internal note:</strong> {order.adminNote}</p> : null}
        </OperationalPanel>

        {packageDeclaration && <OperationalPanel title="Package handling declaration" description="Accepted policy evidence recorded when the parcel was booked. Insurance requests are not confirmed insurance coverage.">
          <dl className="eo-detail-grid">
            <div><dt>Contents</dt><dd>{packageDeclaration.classification ?? "Not declared"}</dd></div>
            <div><dt>Fragile</dt><dd>{packageDeclaration.fragile ? "Yes — handle with care" : "No"}</dd></div>
            <div><dt>High value</dt><dd>{packageDeclaration.highValue ? "Yes" : "No"}</dd></div>
            <div><dt>Declared value</dt><dd>{packageDeclaration.declaredValue ? (packageDeclaration.currency ?? "ZAR") + " " + packageDeclaration.declaredValue.toFixed(2) : "Not declared"}</dd></div>
            <div><dt>Packaging confirmed</dt><dd>{packageDeclaration.packagingConfirmed ? "Yes" : "No"}</dd></div>
            <div><dt>Insurance review</dt><dd>{packageDeclaration.insuranceRequested ? "Requested" : "Not requested"}</dd></div>
            <div><dt>Policy version</dt><dd>{packageDeclaration.policyVersion.stableKey} · {packageDeclaration.policyVersion.versionNumber}</dd></div>
            <div><dt>Accepted at</dt><dd>{formatDateTime(packageDeclaration.acceptedAt)}</dd></div>
          </dl>
        </OperationalPanel>}
        <OrderShipmentDocumentsPanel
          orderStatus={order.status}
          orderId={id}
          orderNumber={order.orderNumber}
          viewerRole="ADMIN"
          availability={documentAvailability}
          initialGrants={grantsResult.grants}
          hasOlderGrants={grantsResult.hasMore}
        />

        <OperationalPanel title="Assignment" description="Eligibility, region compatibility, availability, audit, and version conflicts remain server-authoritative.">
          {order.manualDispatchRequired ? (
            <div className="mb-4 p-3 rounded border border-amber-500/30 bg-amber-500/10 text-sm">
              <div className="flex items-center gap-2 mb-1">
                <ProtectedStatus label={order.manualDispatchReason ?? "MANUAL_DISPATCH_REQUIRED"} tone="warning" />
                <span className="font-semibold text-foreground">Manual dispatch required</span>
              </div>
              <p className="text-muted-foreground">{order.manualDispatchLabel}</p>
              {order.manualDispatchNextStep ? (
                <p className="mt-1 font-medium text-foreground">
                  <strong>Actionable next step:</strong> {order.manualDispatchNextStep}
                </p>
              ) : null}
            </div>
          ) : null}
          {activeAssignment ? <div className="eo-assignment-summary"><div><strong>{activeAssignment.driverDisplayName ?? activeAssignment.driverCode}</strong><p>{activeAssignment.driverCode} · {activeAssignment.vehicleType ?? "Vehicle not recorded"}</p></div><ProtectedStatus {...(() => { const state = presentAssignmentStatus(activeAssignment.status); return { label: state.label, tone: state.tone }; })()} /></div> : <ProtectedState kind="unavailable" title="No active assignment" description="The order has no active assignment in the canonical dispatch projection." />}
          {!paymentReadiness.dispatchEligible && <p role="status" className="mt-4 text-sm font-medium text-[var(--eo-text-secondary)]">Dispatch is unavailable until the required digital payment or approved deposit is confirmed in the ledger (legacy historic full COD orders remain eligible).</p>}
          <div className="mt-4"><AdminAssignmentActions orderId={id} assignment={activeAssignment ? { id: activeAssignment.id, driverProfileId: activeAssignment.driverProfileId, version: activeAssignment.version } : null} candidates={candidates} canAssign={canAssign && !collectionBlock && paymentReadiness.dispatchEligible} canReassign={canReassign && !collectionBlock && paymentReadiness.dispatchEligible} /></div>
          {!order.deliveryRegionId ? <p role="status" className="mt-3">This order has no matched delivery region. Resolve its coverage before assigning a driver.</p> : null}
          {eligible ? <div className="mt-4"><DispatchDriverReadiness drivers={eligible} /></div> : null}
          {assignmentHistory.length ? <ActivityTimeline ariaLabel="Assignment history" items={assignmentHistory.map((assignment) => { const state = presentAssignmentStatus(assignment.status); return { id: assignment.id, title: `${assignment.driverDisplayName ?? assignment.driverCode} — ${state.label}`, description: assignment.cancellationReason ?? assignment.rejectionReason ?? undefined, timestamp: formatDateTime(assignment.assignedAt), tone: state.tone }; })} /> : null}
        </OperationalPanel>

        {canViewTracking && ["PICKED_UP", "IN_TRANSIT", "DELIVERY_ATTEMPTED"].includes(order.status) && (
          <OperationalPanel title="Live courier progress" description="Approximate, verified device GPS from the accepted driver. Precise location and post-delivery tracking are protected.">
            <CourierTrackingMap scope="PARCEL" reference={order.id} />
          </OperationalPanel>
        )}

        {(
          <OperationalPanel title="Driver delivery evidence" description="Private, validated driver photographs for operational disputes. Uploaded evidence appears here immediately, before final delivery. Review is read-only; no approval is required.">
            {deliveryEvidence.length ? (
              <div className="grid gap-4 sm:grid-cols-2" aria-label="Private delivery evidence photographs">
                {deliveryEvidence.map(item => (
                  <figure key={item.id} className="overflow-hidden rounded-lg border border-[var(--kt-soft-border)]">
                    <a href={`/api/private-media/${encodeURIComponent(item.mediaReference)}?preview=1`} target="_blank" rel="noopener noreferrer" aria-label={`View private delivery proof uploaded by ${item.driver}`}>
                      {/* eslint-disable-next-line @next/next/no-img-element -- authenticated private route must not enter the public image optimizer */}
                      <img src={`/api/private-media/${encodeURIComponent(item.mediaReference)}?preview=1`} alt={`Delivery evidence recorded by ${item.driver}`} loading="lazy" className="aspect-video w-full object-contain bg-[var(--kt-surface)]" />
                    </a>
                    <figcaption className="space-y-2 p-3 text-sm">
                      <p className="font-semibold">{item.driver}</p>
                      <p className="text-[var(--kt-text-muted)]">{formatDateTime(item.createdAt)} · {item.usedAt ? "Attached to delivery handover" : "Uploaded for evidence"}</p>
                      <a className="eo-inline-action" href={`/api/private-media/${encodeURIComponent(item.mediaReference)}`} download>Download original evidence</a>
                    </figcaption>
                  </figure>
                ))}
              </div>
            ) : <p className="eo-panel-copy">No driver delivery photographs have been uploaded for this order yet.</p>}
          </OperationalPanel>
        )}

        <OperationalPanel title="Pickup and delivery email status" description="Read-only notification evidence for this courier order. Provider acceptance confirms submission to the email provider, not arrival in the customer or vendor inbox. No security codes are visible.">
          {handoverEmails.length ? (
            <div className="space-y-3" aria-label="Sender and recipient email delivery audit">
              {handoverEmails.map(item => (
                <dl key={item.reference} className="eo-detail-grid border-b border-[var(--kt-soft-border)] pb-3 last:border-0">
                  <div><dt>Handover</dt><dd>{item.stage === "STORE_PICKUP" ? "Vendor pickup" : item.stage === "PICKUP" ? "Sender pickup" : "Recipient delivery"}</dd></div>
                  <div><dt>Requested</dt><dd>{formatDateTime(item.requestedAt)}</dd></div>
                  <div><dt>Email status</dt><dd>{item.deliveryStatus.replaceAll("_", " ")}</dd></div>
                  <div><dt>Provider</dt><dd>{item.provider ?? "Not attempted"}</dd></div>
                  {item.lastAttemptStatus && <div><dt>Last attempt</dt><dd>{item.lastAttemptStatus.replaceAll("_", " ")}</dd></div>}
                  {item.failureClass && <div><dt>Failure category</dt><dd>{item.failureClass.replaceAll("_", " ")}</dd></div>}
                  {item.safeProviderCode && <div><dt>Diagnostic code</dt><dd>{item.safeProviderCode}</dd></div>}
                </dl>
              ))}
            </div>
          ) : <p className="eo-panel-copy">No pickup or delivery email requests are recorded for this order.</p>}
        </OperationalPanel>

        <OperationalPanel title="Administrative action" description="Only permissions resolved on the server are shown. State changes wait for canonical server confirmation.">
          {canManageStatus ? <AdminOrderStatusUpdate orderId={id} currentStatus={order.status} paymentReadiness={paymentReadiness} /> : <ProtectedState kind="restricted" title="Read-only operational access" description="This administrator can review the order but does not have the state-transition permission." />}
          {canManageStatus && isDeliveryAttemptEligible(order.status) ? <AdminManualDelivery orderId={id} /> : null}
        </OperationalPanel>

        <OperationalPanel title="History" description="Chronological events from the existing order and operational event authorities.">
          <ActivityTimeline ariaLabel="Order status history" items={order.statusHistory.map((item) => { const state = presentOrderStatus(item.status); return { id: item.id, title: state.label, description: [item.note, item.internalNote ? `Internal: ${item.internalNote}` : null].filter(Boolean).join(" · ") || undefined, timestamp: formatDateTime(item.createdAt), tone: state.tone }; })} />
          {operationalEvents.length ? <ActivityTimeline ariaLabel="Operational event history" className="mt-5" items={operationalEvents.map((event) => ({ id: event.id, title: event.eventType.replaceAll("_", " "), description: event.publicNote ?? event.internalNote ?? undefined, timestamp: formatDateTime(event.occurredAt), tone: event.eventType.includes("FAILED") ? "warning" : "information" }))} /> : null}
        </OperationalPanel>
      </div>
    </ProtectedContentGrid>
  </ProtectedPageFrame>;
}
