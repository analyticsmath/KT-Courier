import type { Prisma } from "@prisma/client";
import { recordAdminAlertIntentInTx } from "./admin-alert-dispatch.service";

/** Append both audiences in the cash transaction. The normal outbox workers
 * handle delivery; no provider call can precede the custody commit. */
export async function recordCourierCashEventInTx(
  tx: Prisma.TransactionClient,
  input: Readonly<{
    orderId: string;
    orderNumber: string;
    codReference: string;
    sourceEventOperationId: string;
    eventType: "COLLECTED" | "COLLECTION_FAILED";
    amountZar?: string;
  }>,
): Promise<void> {
  const collected = input.eventType === "COLLECTED";
  const eventType = collected ? "COURIER_CASH_COLLECTED" : "COURIER_CASH_COLLECTION_FAILED";
  const operationId = `courier-cash:${input.sourceEventOperationId}`;
  await tx.notificationEventIntent.upsert({
    where: { operationId },
    update: {},
    create: {
      sourceAuthority: "COURIER_ORDER",
      eventType,
      aggregateReference: input.orderId,
      operationId,
      safePayload: { sourceEventOperationId: input.sourceEventOperationId },
    },
  });
  await recordAdminAlertIntentInTx(tx, {
    eventType: collected ? "COD_CASH_COLLECTED" : "COD_COLLECTION_FAILED",
    aggregateReference: `cod-collection:${input.sourceEventOperationId}`,
    relatedOrderId: input.orderId,
    adminPath: `/admin/orders/${input.orderId}`,
    title: collected
      ? `Cash collected (${input.orderNumber})`
      : `Cash collection incomplete (${input.orderNumber})`,
    summary: collected
      ? `R${input.amountZar} collected into driver custody. Bank remittance still requires independent verification.`
      : "The assigned driver recorded an unsuccessful cash collection. Review the delivery before completing handover.",
    metadata: {
      orderNumber: input.orderNumber,
      codReference: input.codReference,
      sourceEventOperationId: input.sourceEventOperationId,
      ...(collected ? { amountZar: input.amountZar } : {}),
    },
  });
}
