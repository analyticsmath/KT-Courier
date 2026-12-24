import { CommercialReviewerAccessForm } from "@/components/admin/CommercialReviewerAccessForm";
import { ReviewerAccessForm } from "@/components/admin/NotificationReviewerAccessForm";
import type { Metadata } from "next";
import { EditorialTable } from "@/components/protected-v2/data/EditorialTable";
import { ProtectedStatus } from "@/components/protected-v2/feedback/ProtectedStatus";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { EmployeeAccounts, EmployeePermissions } from "@/components/admin/EmployeeAccounts";
import { hasPermission } from "@/lib/auth/permissions";
import { PERMISSIONS, SYSTEM_PERMISSION_DEFINITIONS } from "@/lib/auth/permission-keys";
import { presentR21Status } from "@/lib/admin-presentation/r21-status";
import { listAdminEmployees } from "@/lib/services/admin-employees.service";

export const metadata: Metadata = { title: "Employees" };

export default async function AdminEmployeesPage() {
  const actor = await requireAdminPagePermission(PERMISSIONS.EMPLOYEES_READ);
  const employees = await listAdminEmployees();

  const owner = actor.role === "SUPER_ADMIN";
  const admins = employees.filter(employee => employee.role === "ADMIN").map(({ id, email, status }) => ({ id, email, status }));
  const reviewers = employees.filter(employee => employee.role === "ADMIN" && employee.status === "ACTIVE").map(employee => ({ id: employee.id, label: `${employee.name ?? "Administrator"} · ${employee.email}` }));
  const [canUpdate, canAssign] = await Promise.all([PERMISSIONS.EMPLOYEES_UPDATE, PERMISSIONS.EMPLOYEES_PERMISSIONS_MANAGE]
    .map(permissionKey => owner && hasPermission({ userId: actor.id, role: actor.role, permissionKey })));
  const choices = SYSTEM_PERMISSION_DEFINITIONS
    .filter(({ key }) => !key.endsWith("_own") && !key.includes(".manage_own") && !key.startsWith("employees."))
    .map(({ key, name, description }) => ({ key, name, description }))
    .sort((a, b) => a.name.localeCompare(b.name));

  return <ProtectedPageFrame>
    <ProtectedPageHeader eyebrow="Governance" title="Employees" description="Administrative employee accounts and the recorded scope of their effective permission coverage." />
    <OperationalPanel title="Administrative employee directory" description="Account status and effective permission count are server-selected. This page does not calculate effective access in the browser.">
      <EditorialTable caption="Administrative employee accounts" mobileMode="stack" rows={employees} emptyState={<p className="eo-table-empty" role="status">No employees are available.</p>} columns={[
        { id: "employee", header: "Employee", priority: "primary", cell: (employee) => <>{employee.name ?? employee.adminProfile?.displayName ?? employee.email}<small>{employee.email}</small></> },
        { id: "role", header: "Role", priority: "secondary", cell: (employee) => employee.role },
        { id: "profile", header: "Profile", priority: "optional", cell: (employee) => <>{employee.adminProfile?.jobTitle ?? "No title"}<small>{employee.adminProfile?.department ?? "No department"}</small></> },
        { id: "status", header: "State", cell: (employee) => <ProtectedStatus {...presentR21Status(employee.status)} /> },
        { id: "permissions", header: "Effective permissions", align: "end", cell: (employee) => employee.effectivePermissionCount },
        { id: "last-login", header: "Last login", priority: "optional", cell: (employee) => employee.lastLoginAt ? new Date(employee.lastLoginAt).toLocaleDateString("en-ZA") : "Never" },
      ]} />
    </OperationalPanel>
    {owner && <OperationalPanel title="Administrator accounts"><EmployeeAccounts employees={admins} canUpdate={canUpdate} /></OperationalPanel>}
    {canAssign && <div id="checkout-reviewer"><OperationalPanel title="Store checkout and individual permissions">
      <EmployeePermissions employees={admins} choices={choices} />
    </OperationalPanel></div>}
    {canAssign && <OperationalPanel title="Commercial reviewer access"><CommercialReviewerAccessForm employees={reviewers} /></OperationalPanel>}
    {canAssign && <OperationalPanel title="Commission reviewer access"><CommercialReviewerAccessForm kind="commission" employees={reviewers} /></OperationalPanel>}
    {canAssign && <OperationalPanel title="Production evidence reviewer access"><CommercialReviewerAccessForm kind="readiness" employees={reviewers} /></OperationalPanel>}
    {canAssign && <OperationalPanel title="Retention reviewer access"><ReviewerAccessForm kind="retention" employees={reviewers} /></OperationalPanel>}
    {canAssign && <OperationalPanel title="Cash operations access"><ReviewerAccessForm kind="cash" employees={reviewers} /></OperationalPanel>}
    {canAssign && <OperationalPanel title="Notification reviewer access" description="Grant an existing active administrator permission to publish approved notification templates and approve delivery routes. Independent approval and activation rules still apply."><ReviewerAccessForm kind="notifications" employees={reviewers} /></OperationalPanel>}
  </ProtectedPageFrame>;
}
