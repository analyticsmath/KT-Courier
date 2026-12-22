import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { recordAdminAlertIntentInTx } from "@/lib/notifications/admin-alert-dispatch.service";

const notices = {
  accrued: { eventType: "KT50_REWARD_ACCRUED", title: "KT50 earning accrued", body: "A source-backed KT50 earning has been recorded and remains subject to the applicable hold and review." },
  released: { eventType: "KT50_REWARD_RELEASED", title: "KT50 earning released", body: "A held KT50 earning has been released. Withdrawal remains subject to payout eligibility and verification." },
  reversed: { eventType: "KT50_REWARD_REVERSED", title: "KT50 earning reversed", body: "A source-backed KT50 earning has been reversed following confirmed source invalidation." },
} as const;

/** Materialize the recipient's own inbox and configurable administrator
 * event in the journal transaction. No referred-person or payment data leaves
 * the source ledger and no message claims a bank payout occurred. */
export async function recordRewardNotice(tx: Prisma.TransactionClient, input: { phase: keyof typeof notices; reference: string; userId: string }) {
  const notice = notices[input.phase];
  const messageId = "kt50-inbox:" + input.phase + ":" + input.reference + ":" + input.userId;
  await tx.notificationInboxItem.upsert({ where: { messageId }, update: {}, create: {
    messageId, publicReference: "ninbox_" + createHash("sha256").update(messageId).digest("hex").slice(0, 24),
    ownerUserId: input.userId, title: notice.title, body: notice.body, state: "UNREAD", actionRoute: "/promoter/earnings/" + encodeURIComponent(input.reference),
  } });
  await recordAdminAlertIntentInTx(tx, { eventType: notice.eventType, aggregateReference: input.reference, title: notice.title, summary: notice.body });
}
