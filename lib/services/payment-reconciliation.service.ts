import { randomBytes } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import type { PaymentReconciliationReasonCode } from "@/lib/payments/types";
import { reconciliationPriority, reconciliationSummary } from "@/lib/payments/reconciliation-policy";
import { recordAdminAlertIntentInTx } from "@/lib/notifications/admin-alert-dispatch.service";

export type OpenReconciliationInput = Readonly<{
  paymentId: string;
  attemptId?: string | null;
  webhookEventId?: string | null;
  reason: PaymentReconciliationReasonCode;
  provider?: "PAYFAST" | "PAYSTACK";
  safeEvidence?: Readonly<Record<string, string | number | boolean | null>>;
}>;

function publicReference(): string {
  return `prc_${randomBytes(18).toString("base64url")}`;
}

function caseKey(input: OpenReconciliationInput): string {
  const provider = (input.provider ?? "PAYSTACK").toLowerCase();
  return `${provider}:${input.paymentId}:${input.attemptId ?? "payment"}:${input.reason}`;
}

async function writeReconciliationHistory(
  tx: Prisma.TransactionClient,
  input: OpenReconciliationInput,
  reconciliationCase: { publicReference: string },
  reasonCode: string,
): Promise<void> {
  const payment = await tx.payment.findUnique({ where: { id: input.paymentId }, select: { status: true } });
  if (!payment) return;
  await tx.paymentStatusHistory.create({
    data: {
      paymentId: input.paymentId,
      attemptId: input.attemptId ?? null,
      fromStatus: payment.status,
      toStatus: payment.status,
      reasonCode,
      actorType: "SYSTEM",
      metadata: {
        reconciliationCaseReference: reconciliationCase.publicReference,
        reconciliationReason: input.reason,
        webhookEventReference: typeof input.safeEvidence?.eventReference === "string" ? input.safeEvidence.eventReference : null,
      },
    },
  });
}

export async function openPaymentReconciliationCaseWithinTransaction(
  tx: Prisma.TransactionClient,
  input: OpenReconciliationInput,
) {
  const now = new Date();
  const key = caseKey(input);
  const provider = input.provider ?? "PAYSTACK";
  const existing = await tx.paymentReconciliationCase.findUnique({ where: { caseKey: key } });
  if (existing) {
    const wasResolved = existing.status === "CLOSED" || existing.status === "RESOLVED";
    const updated = await tx.paymentReconciliationCase.update({
      where: { id: existing.id },
      data: {
        status: wasResolved ? "OPEN" : existing.status,
        lastObservedAt: now,
        observationCount: { increment: 1 },
        summary: reconciliationSummary(input.reason, provider),
        resolvedAt: null,
        resolutionCode: null,
      },
    });
    if (wasResolved) await writeReconciliationHistory(tx, input, updated, `${provider}_RECONCILIATION_REOPENED`);
    await recordAdminAlertIntentInTx(tx, {
      eventType: "PAYMENT_RECONCILIATION_ALERT",
      aggregateReference: updated.publicReference,
      title: `Payment reconciliation required (${input.reason})`,
      summary: reconciliationSummary(input.reason, provider),
      adminPath: "/admin/payment-reconciliation",
      metadata: {
        provider,
        reason: input.reason,
        paymentId: input.paymentId,
      },
    });
    return updated;
  }
  const created = await tx.paymentReconciliationCase.create({
    data: {
      publicReference: publicReference(),
      caseKey: key,
      paymentId: input.paymentId,
      attemptId: input.attemptId ?? null,
      webhookEventId: input.webhookEventId ?? null,
      provider,
      reason: input.reason,
      status: "OPEN",
      priority: reconciliationPriority(input.reason),
      summary: reconciliationSummary(input.reason, provider),
      safeEvidence: input.safeEvidence as Prisma.InputJsonValue | undefined,
      openedAt: now,
      lastObservedAt: now,
    },
  });
  await writeReconciliationHistory(tx, input, created, `${provider}_RECONCILIATION_OPENED`);
  await recordAdminAlertIntentInTx(tx, {
    eventType: "PAYMENT_RECONCILIATION_ALERT",
    aggregateReference: created.publicReference,
    title: `Payment reconciliation opened (${input.reason})`,
    summary: reconciliationSummary(input.reason, provider),
    adminPath: "/admin/payment-reconciliation",
    metadata: {
      provider,
      reason: input.reason,
      paymentId: input.paymentId,
    },
  });
  return created;
}

export async function openPaymentReconciliationCase(input: OpenReconciliationInput) {
  return prisma.$transaction(
    (tx) => openPaymentReconciliationCaseWithinTransaction(tx, input),
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

export async function resolvePaymentReconciliationCasesWithinTransaction(
  tx: Prisma.TransactionClient,
  paymentId: string,
  attemptId: string,
  resolutionCode: "VERIFIED_COMPLETE" | "VERIFIED_FAILED",
): Promise<void> {
  const [cases, payment] = await Promise.all([
    tx.paymentReconciliationCase.findMany({
      where: { paymentId, attemptId, status: { in: ["OPEN", "MONITORING"] } },
      select: { publicReference: true, reason: true },
    }),
    tx.payment.findUnique({ where: { id: paymentId }, select: { status: true, provider: true } }),
  ]);
  await tx.paymentReconciliationCase.updateMany({
    where: { paymentId, attemptId, status: { in: ["OPEN", "MONITORING"] } },
    data: { status: "RESOLVED", resolvedAt: new Date(), resolutionCode },
  });
  if (payment && cases.length > 0) {
    await tx.paymentStatusHistory.createMany({
      data: cases.map((entry) => ({
        paymentId,
        attemptId,
        fromStatus: payment.status,
        toStatus: payment.status,
        reasonCode: (payment.provider === "PAYFAST" ? "PAYFAST_RECONCILIATION_RESOLVED" : "PAYSTACK_RECONCILIATION_RESOLVED"),
        actorType: "SYSTEM" as const,
        metadata: {
          reconciliationCaseReference: entry.publicReference,
          reconciliationReason: entry.reason,
          resolutionCode,
        },
      })),
    });
  }
}
