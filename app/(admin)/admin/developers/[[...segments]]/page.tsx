import { ModuleActivationControl } from "@/components/admin/ModuleActivationControl";
import { DeveloperAdministrationConsole } from "@/components/protected-v2/developer-admin/DeveloperAdministrationConsole";
import { DeveloperAdministrationUnavailable } from "@/components/protected-v2/developer-admin/DeveloperAdministrationUnavailable";
import { hasPermission } from "@/lib/auth/permissions";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { resolveDeveloperApiActivationState } from "@/lib/developer-api/activation";

export const dynamic = "force-dynamic";

const developerReadPermission: Record<string, (typeof PERMISSIONS)[keyof typeof PERMISSIONS]> = {
  applications: PERMISSIONS.DEVELOPER_APPLICATION_READ,
  scopes: PERMISSIONS.DEVELOPER_SCOPE_READ,
  credentials: PERMISSIONS.DEVELOPER_CREDENTIAL_AUDIT_READ,
  usage: PERMISSIONS.DEVELOPER_API_USAGE_READ,
  requests: PERMISSIONS.DEVELOPER_API_REQUEST_AUDIT_READ,
  webhooks: PERMISSIONS.DEVELOPER_WEBHOOK_READ,
  "webhook-deliveries": PERMISSIONS.DEVELOPER_WEBHOOK_DELIVERY_READ,
  reconciliation: PERMISSIONS.DEVELOPER_RECONCILIATION_READ,
};

export default async function AdminDevelopersPage({ params }: { params: Promise<{ segments?: string[] }> }) {
  const segments = (await params).segments ?? [];
  const user = await requireAdminPagePermission(developerReadPermission[segments[0] ?? ""] ?? PERMISSIONS.DEVELOPER_APPLICATION_READ);
  const canManage = await hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.SYSTEM_READINESS_MANAGE });
  const activation = await resolveDeveloperApiActivationState();

  if (!activation.active) {
    return (
      <div className="space-y-6">
        <div className="mx-auto max-w-6xl px-4 pt-6 sm:px-6">
          <ModuleActivationControl key={activation.version} actorUserId={user.id} isSuperAdmin={user.role === "SUPER_ADMIN"} canManage={canManage}
            moduleKey="DEVELOPER_API"
            title="Developer API Live Activation"
            initialState={activation}
          />
        </div>
        <DeveloperAdministrationUnavailable segments={segments} />
      </div>
    );
  }

  return <DeveloperAdministrationConsole actorUserId={user.id} canManage={canManage} isSuperAdmin={user.role === "SUPER_ADMIN"} segments={segments} activation={activation} />;
}
