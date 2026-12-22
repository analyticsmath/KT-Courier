import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { requireRole } from "@/lib/auth/guards";
import { getOrder } from "@/lib/services/orders.service";
import { listDeliverySupportConversations } from "@/lib/client-platform/conversations.service";
import { UserRole } from "@/types/db";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
import { Conversations } from "@/components/forms/Conversations";

export const metadata: Metadata = { title: "Delivery support" };

export default async function OrderExceptionPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const user = await requireRole(UserRole.CUSTOMER);
  const order = await getOrder(user, id);
  if (!order) notFound();
  const conversations = await listDeliverySupportConversations(user, order.id);
  return <ProtectedPageFrame>
    <ProtectedPageHeader eyebrow="Delivery support" title={`Help with ${order.orderNumber}`} description="Private conversation with KT Couriers about this delivery. Request help with collection, rescheduling, tracking, missing or damaged parcels, or payment." actions={<Link className="underline" href={`/account/orders/${order.id}`}>Back to delivery</Link>}/>
    <OperationalPanel title="Private support" description="Your request does not automatically change the delivery, create a refund or reschedule a driver. KT support will review the recorded order and respond here. The driver does not receive messages in this thread.">
      <Conversations scope="personal" supportOrderId={order.id} initialConversations={conversations.map(row => ({ ...row, closedAt: row.closedAt?.toISOString() ?? null }))}/>
    </OperationalPanel>
  </ProtectedPageFrame>;
}
