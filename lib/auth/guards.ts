import { redirect } from "next/navigation";
import { getCurrentUser } from "./current-user";
import { getPostAuthRedirect } from "./role-redirects";
import { UserRole } from "@/types/db";
import { hasPermission } from "@/lib/auth/permissions";
import type { AuthenticatedUser } from "@/types/domain";

export async function requireAuth(returnUrl?: string): Promise<AuthenticatedUser> {
  const user = await getCurrentUser();
  if (!user) {
    redirect(returnUrl ? `/login?returnUrl=${encodeURIComponent(returnUrl)}` : "/login");
  }
  return user;
}

export async function requireRole(
  ...allowed: UserRole[]
): Promise<AuthenticatedUser> {
  const user = await requireAuth();
  if (!allowed.includes(user.role)) redirect(getPostAuthRedirect(user.role));
  return user;
}

export async function requireAdminPagePermission(
  permissionKey: string,
  redirectTo = "/"
): Promise<AuthenticatedUser> {
  const user = await requireRole(UserRole.ADMIN, UserRole.SUPER_ADMIN);
  const allowed = await hasPermission({
    userId: user.id,
    role: user.role,
    permissionKey,
  });

  if (!allowed) redirect(redirectTo);
  return user;
}
