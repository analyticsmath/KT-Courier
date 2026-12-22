import type { Prisma } from "@prisma/client";
import { canonicalPromoterQualification } from "./canonical-reconciliation";

/** All of a pooled bonus's individual source sales must remain valid. A
 * temporary dispute/reservation blocks release; a confirmed loss reverses the
 * reward (or opens a reconciliation case if it was already paid). */
export async function supplementalFundingValidity(tx: Prisma.TransactionClient, funding: readonly { sourceQualificationId: string | null }[]): Promise<"VALID" | "BLOCKED" | "INVALID"> {
  if (!funding.length || funding.some(row => !row.sourceQualificationId)) return "BLOCKED";
  const ids = [...new Set(funding.map(row => row.sourceQualificationId!))];
  const qualifications = await tx.promoterQualification.findMany({ where: { id: { in: ids } }, include: { attribution: { include: { programVersion: true } } } });
  if (qualifications.length !== ids.length) return "BLOCKED";
  let blocked = false;
  for (const q of qualifications) {
    if (["REVERSED", "INVALIDATED"].includes(q.status) || q.attribution.status === "INVALIDATED") return "INVALID";
    const payment = q.paymentId ? await tx.payment.findUnique({ where: { id: q.paymentId }, select: { totalRefundedAmount: true, totalRefundReservedAmount: true, disputes: { select: { status: true } } } }) : null;
    if (payment?.totalRefundedAmount.gt(0) || payment?.disputes.some(row => row.status === "LOST")) return "INVALID";
    if (q.status !== "RELEASED" || !payment || payment.totalRefundReservedAmount.gt(0) || !await canonicalPromoterQualification(tx, q, q.attribution)) blocked = true;
  }
  return blocked ? "BLOCKED" : "VALID";
}
