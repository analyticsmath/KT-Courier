import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { prepareCustomerOrderNotifications } from "./customer-order-configuration";
import { prepareRequiredDomainNotifications } from "./required-domain-configuration";

// The full catalog can exceed Prisma's five-second interactive default on a
// cold database. Keep the limit local to this transaction and below the
// launch subprocess deadline. A failed run rolls back every draft.
export const notificationDraftTransaction = { timeout: 30_000 } as const;

export async function prepareNotificationReviewDrafts(actorUserId?: string) {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('client-customer-notification-preparation')::bigint)`);
    await prepareCustomerOrderNotifications(tx);
    await prepareRequiredDomainNotifications(tx);
    if (actorUserId) {
      await tx.adminActivityLog.create({ data: {
        actorUserId, action: "UPDATE", entityType: "NotificationGovernance",
        entityId: "required-domain-definitions", message: "Prepared current source-defined notification review drafts.",
        metadata: { action: "PREPARE_REQUIRED_NOTIFICATION_DRAFTS", commercialActivation: false },
      } });
    }
  }, notificationDraftTransaction);
}
