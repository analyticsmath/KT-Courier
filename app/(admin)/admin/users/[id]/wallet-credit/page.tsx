import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { AdminCustomerWalletReversalForm } from "@/components/admin/AdminCustomerWalletReversalForm";
import { listRecentCustomerWalletGrants } from "@/lib/services/admin-customer-wallet-reversal.service";
import { AdminCustomerWalletGrantForm } from "@/components/admin/AdminCustomerWalletGrantForm";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { getUserDetail } from "@/lib/services/admin-users.service";
import { getCustomerWalletSummary } from "@/lib/services/customer-wallet.service";

export const metadata: Metadata = { title: "Customer wallet adjustments | KT Couriers" };

export default async function CustomerWalletGrantPage({ params }: {
  params: Promise<{ id: string }>;
}) {
  const actor = await requireAdminPagePermission(PERMISSIONS.USERS_READ);
  if (actor.role !== "SUPER_ADMIN") redirect("/admin/users");
  const { id } = await params;
  const detail = await getUserDetail(id);
  if (!detail || detail.user.role !== "CUSTOMER" || detail.user.status !== "ACTIVE") notFound();
  const [summary, grants] = await Promise.all([getCustomerWalletSummary(id), listRecentCustomerWalletGrants(id)]);
  return (
    <ProtectedPageFrame>
      <ProtectedPageHeader eyebrow="People and network" title="Customer wallet adjustments"
        description="Superuser-only owner-funded grants and corrections, each recorded as an immutable balanced financial journal."/>
      <OperationalPanel title={detail.user.name ?? "Customer account"} description={detail.user.email}>
        <p className="mb-5 text-sm">Current available wallet balance: <strong>R{summary.availableBalance}</strong></p>
        <AdminCustomerWalletGrantForm customerUserId={id} />
      </OperationalPanel>
      <OperationalPanel title="Correct an owner-funded grant">
        <AdminCustomerWalletReversalForm customerUserId={id} grants={grants} />
      </OperationalPanel>
    </ProtectedPageFrame>
  );
}
