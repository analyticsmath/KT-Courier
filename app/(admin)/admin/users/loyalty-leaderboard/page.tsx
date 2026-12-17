import type { Metadata } from "next";
import Link from "next/link";
import { EditorialTable } from "@/components/protected-v2/data/EditorialTable";
import { ProtectedPagination } from "@/components/protected-v2/data/FilterAndPagination";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { listCustomerLoyaltyLeaderboard } from "@/lib/rewards/customer-loyalty-leaderboard.service";
import { parseCustomerHistoryPage } from "@/lib/services/admin-customer-history.service";

export const metadata: Metadata = { title: "Customer loyalty leaderboard" };

export default async function CustomerLoyaltyLeaderboardPage({ searchParams }: {
  searchParams: Promise<{ page?: string }>;
}) {
  await requireAdminPagePermission(PERMISSIONS.CUSTOMERS_READ);
  const page = parseCustomerHistoryPage((await searchParams).page, 1000);
  const result = await listCustomerLoyaltyLeaderboard({ page, pageSize: 25 });
  const rows = result.data.map(row => ({ ...row, id: row.customerUserId }));
  return (
    <ProtectedPageFrame>
      <ProtectedPageHeader title="Customer loyalty leaderboard"
        breadcrumbs={[{ label: "Customers", href: "/admin/users?role=CUSTOMER" }, { label: "Loyalty leaderboard" }]}
        description="Active customers ranked by current available points. Converted points do not count toward the current balance." />
      <OperationalPanel title="Ranked customers" description={`${result.pagination.total} participating customers`}>
        <EditorialTable caption="Customer loyalty rankings" rows={rows} columns={[
          { id: "rank", header: "Rank", align: "end", cell: row => row.rank },
          { id: "name", header: "Customer", cell: row => <Link className="font-semibold underline" href={`/admin/users/${encodeURIComponent(row.customerUserId)}`}>{row.displayName}</Link> },
          { id: "available", header: "Available points", align: "end", sortDirection: "descending", cell: row => BigInt(row.availablePoints).toLocaleString("en-ZA") },
          { id: "earned", header: "Lifetime earned", align: "end", cell: row => BigInt(row.lifetimeEarnedPoints).toLocaleString("en-ZA") },
          { id: "debt", header: "Points debt", align: "end", cell: row => BigInt(row.pointsDebt).toLocaleString("en-ZA") },
        ]} />
      </OperationalPanel>
      <ProtectedPagination currentPage={page} pageCount={Math.min(result.pagination.totalPages, 1000)}
        hrefForPage={value => `/admin/users/loyalty-leaderboard?page=${value}`} />
    </ProtectedPageFrame>
  );
}
