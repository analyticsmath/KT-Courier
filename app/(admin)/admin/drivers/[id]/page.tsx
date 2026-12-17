import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { DriverDetailsConsole } from "@/components/admin/DriverDetailsConsole";
import { DriverCashLimitEditor } from "@/components/admin/DriverCashLimitEditor";
import { DriverEngagementEditor } from "@/components/admin/DriverEngagementEditor";
import { ProtectedStatus } from "@/components/protected-v2/feedback/ProtectedStatus";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
import { ProtectedContentGrid, ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { hasPermission } from "@/lib/auth/permissions";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { getDriverDetail } from "@/lib/services/admin-drivers.service";
import { listDeliveryRegions } from "@/lib/services/admin-regions.service";
import { prisma } from "@/lib/db/prisma";

import { evaluateDriverReadiness } from "@/lib/services/driver-readiness.service";
import { QaSandboxBanner } from "@/components/qa-acceptance/QaSandboxBanner";

export const metadata: Metadata = { title: "Driver record" };
function driverTone(status: string) { return status === "ACTIVE" ? "success" as const : status === "PENDING_REVIEW" ? "warning" as const : status === "SUSPENDED" || status === "REJECTED" ? "danger" as const : "neutral" as const; }

export default async function AdminDriverDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireAdminPagePermission(PERMISSIONS.DRIVERS_READ);
  const { id } = await params;
  const [driver, canUpdate, canManageStatus, canManageRegions, canManageCash] = await Promise.all([
    getDriverDetail(id),
    hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.DRIVERS_UPDATE }),
    hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.DRIVERS_STATUS_MANAGE }),
    hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.DRIVERS_REGIONS_MANAGE }),
    hasPermission({ userId: user.id, role: user.role, permissionKey: "cod_operations.manage" }),
  ]);
  if (!driver) notFound();
  const qaDriver = await prisma.driverProfile.findUnique({ where: { id }, select: { isQaAcceptance: true } });
  const fullConsole = canUpdate && canManageStatus && canManageRegions;

  if (fullConsole) {
    const [allRegions, rawLogs, readiness, rawAssignments, cashLimit, engagement] = await Promise.all([
      listDeliveryRegions(),
      prisma.adminActivityLog.findMany({ where: { entityType: "Driver", entityId: id }, include: { actorUser: { select: { email: true, name: true } } }, orderBy: { createdAt: "desc" } }),
      evaluateDriverReadiness(id).catch(() => null),
      prisma.orderAssignment.findMany({
        where: { driverProfileId: id },
        orderBy: { assignedAt: "desc" },
        take: 10,
        include: {
          order: {
            select: {
              id: true,
              orderNumber: true,
              status: true,
              priceEstimate: true,
              pickupAddress: {
                select: { city: true },
              },
              dropoffAddress: {
                select: { city: true },
              },
            },
          },
        },
      }).catch(() => []),
      canManageCash ? prisma.driverProfile.findUnique({ where: { id }, select: { cashLimitAmount: true, cashLimitRevision: true } }) : null,
      prisma.driverProfile.findUnique({ where: { id }, select: {
        engagementType: true, engagementContractReference: true,
        engagementEffectiveFrom: true, engagementRevision: true,
      } }),
    ]);

    const recentAssignments = rawAssignments.map((a) => ({
      id: a.id,
      status: a.status,
      assignedAt: a.assignedAt.toISOString(),
      acceptedAt: a.acceptedAt ? a.acceptedAt.toISOString() : null,
      order: {
        id: a.order.id,
        orderNumber: a.order.orderNumber,
        status: a.order.status,
        originCity: a.order.pickupAddress?.city ?? null,
        destinationCity: a.order.dropoffAddress?.city ?? null,
        totalAmount: a.order.priceEstimate ? a.order.priceEstimate.toString() : null,
      },
    }));

    return (
      <ProtectedPageFrame className="kt-driver-detail-page">
        <ProtectedPageHeader
          eyebrow="Driver administration"
          title={driver.displayName ?? driver.driverCode}
          description={`Courier profile · ${driver.driverCode} · Vehicle, region and dispatch controls`}
        />
          {qaDriver?.isQaAcceptance ? (
            <QaSandboxBanner
              persona="QA Acceptance Driver"
              ctaHref="/admin/qa-acceptance"
              ctaLabel="QA Control Center"
              description="This driver profile is enrolled in the isolated QA acceptance lane. Normal onboarding, compliance, and activation reviews apply strictly to QA acceptance dispatches; demonstration approval does not qualify live commercial eligibility, and earnings settle to an isolated non-withdrawable QA wallet."
              nonWithdrawable
            />
          ) : null}
          <DriverDetailsConsole
            canApproveDriver={user.role === "SUPER_ADMIN"}
            initialDriver={driver}
            allRegions={allRegions.map((region) => ({ id: region.id, name: region.name, slug: region.slug }))}
            activityLogs={rawLogs.map((log) => ({ id: log.id, action: log.action, message: log.message, createdAt: log.createdAt.toISOString(), actorUser: log.actorUser }))}
            readiness={readiness}
            recentAssignments={recentAssignments}
          />
          {engagement && <OperationalPanel title="Freelance or salaried contract classification"
            description="The driver engagement decision is independently audited. No payment rate or payroll rule is inferred from an employment type.">
            <DriverEngagementEditor driverId={id} initial={{
              engagementType: engagement.engagementType,
              engagementContractReference: engagement.engagementContractReference,
              engagementEffectiveFrom: engagement.engagementEffectiveFrom
                ? new Date(engagement.engagementEffectiveFrom.getTime() + 2 * 60 * 60 * 1000).toISOString().slice(0, 10)
                : null,
              engagementRevision: engagement.engagementRevision,
            }} />
          </OperationalPanel>}
          {canManageCash && cashLimit && <OperationalPanel title="Driver cash custody limit">
            <DriverCashLimitEditor driverId={id} initialAmount={cashLimit.cashLimitAmount.toFixed(2)}
              initialRevision={cashLimit.cashLimitRevision} />
          </OperationalPanel>}
      </ProtectedPageFrame>
    );
  }

  return <ProtectedPageFrame><ProtectedPageHeader eyebrow="Driver administration" title={driver.driverCode} description="Read-only driver record. Controls are omitted unless the full canonical management permission set is present." />{qaDriver?.isQaAcceptance ? <QaSandboxBanner persona="QA Acceptance Driver" ctaHref="/admin/qa-acceptance" ctaLabel="QA Control Center" nonWithdrawable /> : null}<ProtectedContentGrid contextRail={<OperationalPanel title="Operational state"><ProtectedStatus label={driver.status.replaceAll("_", " ")} tone={driverTone(driver.status)} /><p className="eo-panel-copy">Availability: {driver.availability.replaceAll("_", " ")}</p></OperationalPanel>}><div className="grid gap-5"><OperationalPanel title="Driver context"><dl className="eo-detail-grid"><div><dt>Display name</dt><dd>{driver.displayName ?? "Not recorded"}</dd></div><div><dt>Vehicle</dt><dd>{driver.vehicleType?.replaceAll("_", " ") ?? "Not recorded"}</dd></div><div><dt>Service regions</dt><dd>{driver.serviceRegions.map((region) => region.name).join(", ") || "Not assigned"}</dd></div><div><dt>Compliance summary</dt><dd>{driver.documents.length} recorded document{driver.documents.length === 1 ? "" : "s"}</dd></div></dl></OperationalPanel><OperationalPanel title="Access note" tone="subtle"><p className="eo-panel-copy">Exact location, performance rankings, earnings, background-check evidence, and private security data are not displayed in this record.</p></OperationalPanel></div></ProtectedContentGrid></ProtectedPageFrame>;
}
