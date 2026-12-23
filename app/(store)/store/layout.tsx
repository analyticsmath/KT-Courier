import Link from "next/link";
import { getProfileAvatarUrl } from "@/lib/client-platform/profile-avatar-url";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { scopeStoreHref } from "@/lib/client-platform/store-context-links";
import { storeAccess } from "@/lib/client-platform/store-access";
import { PlatformError } from "@/lib/client-platform/contracts";
import {
  membershipAllows,
  moduleForStorePath,
} from "@/lib/client-platform/store-permissions";
import { EditorialOperationsShell } from "@/components/protected-v2/shell/EditorialOperationsShell";
import { requireAuth } from "@/lib/auth/guards";
import { UserRole } from "@/types/db";
import { SignOutButton } from "@/components/auth/SignOutButton";
import { prisma } from "@/lib/db/prisma";
import { getProtectedNavigationForUser } from "@/lib/protected-navigation";
import { getProtectedNotificationProjection } from "@/lib/protected-presentation";

export default async function StoreLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const user = await requireAuth();
  const avatar = await prisma.user.findUnique({
    where: { id: user.id },
    select: { avatarMediaReference: true },
  });
  const requestHeaders = await headers();
  const explicitStoreId = requestHeaders.get("x-kt-store-context")?.trim() || null;
  let access;
  try {
    access = await storeAccess(user.id, undefined, explicitStoreId);
  } catch (error) {
    // Suspended/disabled business owners must be able to see the reason for
    // the restriction without entering the protected store workspace.
    if (user.role === UserRole.STORE && error instanceof PlatformError && error.code === "STORE_SUSPENDED") {
      const restrictedStore = await prisma.store.findFirst({
        where: { ownerUserId: user.id, status: { in: ["SUSPENDED", "DISABLED"] } },
        select: { id: true },
      });
      if (restrictedStore) redirect("/store-status");
    }
    redirect("/business-workspaces");
  }

  const [profile, navigation, notifications] = await Promise.all([
    prisma.storeProfile.findUnique({
      where: { userId: access.store.ownerUserId ?? user.id },
    }),
    getProtectedNavigationForUser({
      userId: user.id,
      role: UserRole.STORE,
      context: "STORE",
    }),
    getProtectedNotificationProjection(user.id, "/store/notifications"),
  ]);
  const displayName = access.owner
    ? (profile?.storeName ?? user.name ?? user.email)
    : (user.name ?? user.email);
  if (!access.owner) {
    const visible = (href: string) =>
      href === "/store/workspace" ||
      membershipAllows(access.permissions, moduleForStorePath(href));
    navigation.groups = navigation.groups
      .map((g) => ({ ...g, items: g.items.filter((i) => visible(i.href)) }))
      .filter((g) => g.items.length);
    navigation.mobileNavigation = navigation.mobileNavigation.filter((i) =>
      visible(i.href),
    );
  }

  const workspaceHref = (href: string) => scopeStoreHref(href, access.store.id);
  navigation.groups = navigation.groups.map(g=>({...g,items:g.items.map(item=>({...item,href:workspaceHref(item.href)}))}));
  navigation.mobileNavigation=navigation.mobileNavigation.map(item=>({...item,href:workspaceHref(item.href)}));
  return (
    <EditorialOperationsShell
      context="STORE"
      contextLabel="Store account"
      mobileNavigation={navigation.mobileNavigation}
      navigation={navigation.groups}
      navigationFooter={<div className="space-y-2"><Link className="block text-sm underline" href="/business-workspaces">Switch business</Link><SignOutButton /></div>}
      notifications={{...notifications,href:workspaceHref(notifications.href)}}
      primaryAction={
        access.owner || membershipAllows(access.permissions, "deliveries")
          ? { label: "New Delivery", href: workspaceHref("/store/new-delivery") }
          : undefined
      }
      user={{
        avatarUrl: getProfileAvatarUrl(avatar?.avatarMediaReference),
        displayName,
        roleLabel: access.owner ? "Business owner" : "Business employee",
      }}
    >
      {children}
    </EditorialOperationsShell>
  );
}
