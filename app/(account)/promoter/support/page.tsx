import type { Metadata } from "next";
import { requireRole } from "@/lib/auth/guards";
import { UserRole } from "@/types/db";
import { listConversations } from "@/lib/client-platform/conversations.service";
import { PromoterSupportPage } from "@/components/protected-v2/promoter";

export const metadata: Metadata = { title: "Promoter support" };

export default async function Page() {
  const user = await requireRole(UserRole.PROMOTER);
  const conversations = (await listConversations(user, "personal")).filter(row => row.kind === "SUPPORT");
  return <PromoterSupportPage conversations={conversations.map(row => ({ ...row, closedAt: row.closedAt?.toISOString() ?? null }))} />;
}
