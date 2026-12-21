import Link from "next/link";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { hasPermission } from "@/lib/auth/permissions";
import { ProtectedPageFrame, ProtectedPageHeader, OperationalPanel, EditorialTable } from "@/components/protected-v2";
import { listCashbackAdminRecords } from "@/lib/rewards/cashback-admin.service";
import { CashbackDraftForm, CashbackOfferActions } from "@/components/admin/CashbackOfferManager";
import { prisma } from "@/lib/db/prisma";
import { formatCustomerDateTime } from "@/lib/customer-presentation/customer-order-presentation";

export default async function CashbackAdminPage() {
  const user = await requireAdminPagePermission(PERMISSIONS.PROMOTIONS_READ);
  const can = (permissionKey: string) => user.role === "SUPER_ADMIN" ? Promise.resolve(true) : hasPermission({ userId: user.id, role: user.role, permissionKey });
  const [records, canManage, canTarget, canApprove, canActivate, canEnd, recoveries] = await Promise.all([
    listCashbackAdminRecords(), can(PERMISSIONS.PROMOTIONS_MANAGE), can(PERMISSIONS.CUSTOMERS_READ), can(PERMISSIONS.PROMOTIONS_APPROVE), can(PERMISSIONS.PROMOTIONS_ACTIVATE), can(PERMISSIONS.PROMOTIONS_PAUSE),
    prisma.customerCashbackEvaluation.findMany({ where: { status: "RECOVERY_REQUIRED" }, select: { paymentId: true, paymentReference: true, recoveryRequired: true, updatedAt: true, offer: { select: { name: true } } }, orderBy: [{ updatedAt: "asc" }, { paymentId: "asc" }], take: 100 }),
  ]);
  return <ProtectedPageFrame>
    <ProtectedPageHeader title="Cashback offers" description="Prospective, independently approved offers credited only after qualifying completed orders." breadcrumbs={[{ label: "Promotions", href: "/admin/promotions" }, { label: "Cashback" }]} />
    {canManage && <OperationalPanel title="Create offer"><CashbackDraftForm canTarget={canTarget} /></OperationalPanel>}
    <OperationalPanel title="Cashback offers and budget use">
      <EditorialTable caption="Cashback offers" mobileMode="stack" rows={records.map(row => ({ ...row, id: row.reference }))} emptyState={<p>No cashback offers have been created.</p>} columns={[
        { id: "name", header: "Offer", cell: row => <><strong>{row.name}</strong><p>{row.mechanism === "PERCENTAGE" ? `${row.value}%` : `R ${row.value}`} · min R {row.minimumAmount} · cap R {row.maximumAmount}</p><p>{row.customerCount ? `${row.customerCount} selected customers` : "All customers"} · {row.perCustomerLimit} use(s) each</p></> },
        { id: "window", header: "Window", cell: row => <>{formatCustomerDateTime(row.startsAt)} – {formatCustomerDateTime(row.endsAt)}</> },
        { id: "used", header: "Gross awarded / budget", cell: row => <>R {row.issuedAmount} / R {row.approvedBudget} · {row.totalAwards} awards</> },
        { id: "recovered", header: "Recovered / required", cell: row => <>R {row.recoveredAmount} / R {row.recoveryRequired}</> },
        { id: "status", header: "Status", cell: row => row.status },
        { id: "actions", header: "Actions", cell: row => <CashbackOfferActions {...{ reference: row.reference, status: row.status, canApprove, canActivate, canEnd }} /> },
      ]} />
    </OperationalPanel>
    <OperationalPanel title="Cashback recovery review" description="These amounts could not be recovered without creating a negative wallet. The scheduler rechecks the original evidence and available funds.">
      {!recoveries.length ? <p>No recovery exceptions.</p> : <ul className="space-y-2">{recoveries.map(row => <li key={row.paymentId}>{row.offer?.name ?? "Cashback"} · <Link href={`/admin/payments?search=${encodeURIComponent(row.paymentReference)}`}>{row.paymentReference}</Link> · R {row.recoveryRequired.toFixed(2)}</li>)}</ul>}
    </OperationalPanel>
  </ProtectedPageFrame>;
}
