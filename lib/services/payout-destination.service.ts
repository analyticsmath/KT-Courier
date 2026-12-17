import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { assertMaskedDestinationMetadata, assertPayoutDestinationExternalReference } from "@/lib/withdrawals/payout-reference-policy";
import { isWithdrawalOwnerType } from "@/lib/withdrawals/withdrawal-owner-policy";
import { WithdrawalError } from "@/lib/withdrawals/errors";

function destinationReference(): string {
  return `PD-${randomUUID().replaceAll("-", "").toUpperCase()}`;
}

type DestinationTx = Prisma.TransactionClient;
const entityType = "PayoutDestination";

function operationHash(command: unknown) {
  return createHash("sha256").update(JSON.stringify(command)).digest("hex");
}

/** Bind the finance operation to its authenticated actor and canonical command.
 * The activity receipt is written inside the same transaction as the mutation.
 */
async function findDestinationReplay(tx: DestinationTx, actorUserId: string, operationId: string, requestHash: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${"payout-destination:" + actorUserId + ":" + operationId}, 0))`;
  const receipt = await tx.adminActivityLog.findFirst({
    where: { actorUserId, entityType, metadata: { path: ["operationId"], equals: operationId } },
    select: { entityId: true, metadata: true },
  });
  if (!receipt) return null;
  const metadata = receipt.metadata as { requestHash?: string } | null;
  if (metadata?.requestHash !== requestHash || !receipt.entityId) {
    throw new WithdrawalError("WITHDRAWAL_DESTINATION_INVALID", "This payout destination operation ID has already been used for another command.");
  }
  const destination = await tx.payoutDestination.findUnique({ where: { id: receipt.entityId } });
  if (!destination) throw new WithdrawalError("WITHDRAWAL_DESTINATION_INVALID", "The recorded payout destination is unavailable.");
  return destination;
}

async function recordDestinationOperation(tx: DestinationTx, actorUserId: string, operationId: string, requestHash: string, destination: { id: string; status: string }, action: "CREATE" | "ACTIVATE" | "SUSPEND" | "REVOKE", previousStatus: string | null) {
  await tx.adminActivityLog.create({ data: {
    actorUserId, action: action === "CREATE" ? "CREATE" : "STATUS_CHANGE", entityType, entityId: destination.id,
    message: `Payout destination ${action.toLowerCase()} recorded`,
    metadata: { operationId, requestHash, command: action, previousStatus, status: destination.status },
  } });
}

export async function registerPayoutDestination(input: Readonly<{
  actorUserId: string;
  operationId?: string;
  ownerType: string;
  ownerId: string;
  externalReference: string;
  maskedLabel: string;
  institutionName?: string;
  accountLast4?: string;
  countryCode?: string;
}>) {
  const ownerType = input.ownerType;
  if (!isWithdrawalOwnerType(ownerType)) throw new WithdrawalError("WITHDRAWAL_DESTINATION_INVALID", "Only supported owners may have payout destinations.");
  const externalReference = assertPayoutDestinationExternalReference(input.externalReference);
  assertMaskedDestinationMetadata({ maskedLabel: input.maskedLabel, accountLast4: input.accountLast4 });
  const countryCode = (input.countryCode ?? "ZA").trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(countryCode)) throw new WithdrawalError("WITHDRAWAL_DESTINATION_INVALID", "Country code must be a two-letter code.");

  const operationId = input.operationId ?? randomUUID();
  const requestHash = operationHash(["CREATE", ownerType, input.ownerId, externalReference, input.maskedLabel.trim(), input.institutionName?.trim() || null, input.accountLast4?.trim() || null, countryCode]);
  try {
    return await prisma.$transaction(async (tx) => {
      const replay = await findDestinationReplay(tx, input.actorUserId, operationId, requestHash);
      if (replay) return replay;
      const wallet = await tx.wallet.findUnique({
        where: { ownerType_ownerId_currency: { ownerType, ownerId: input.ownerId, currency: "ZAR" } },
        select: { id: true, status: true },
      });
      if (!wallet || wallet.status !== "ACTIVE") throw new WithdrawalError("WITHDRAWAL_DESTINATION_INVALID", "A matching active owner wallet is required.");
      const destination = await tx.payoutDestination.create({
        data: {
          publicReference: destinationReference(),
          walletId: wallet.id,
          ownerType,
          ownerId: input.ownerId,
          method: "MANUAL_EXTERNAL",
          providerCode: "MANUAL_FINANCE",
          externalReference,
          maskedLabel: input.maskedLabel.trim(),
          institutionName: input.institutionName?.trim() || undefined,
          accountLast4: input.accountLast4?.trim() || undefined,
          countryCode,
          currency: "ZAR",
          status: "PENDING_REVIEW",
        },
      });
      await recordDestinationOperation(tx, input.actorUserId, operationId, requestHash, destination, "CREATE", null);
      return destination;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
  } catch (error) {
    if ((error as { code?: string })?.code === "P2002") throw new WithdrawalError("WITHDRAWAL_DESTINATION_INVALID", "This opaque payout destination reference is already registered.");
    throw error;
  }
}

export async function transitionPayoutDestination(input: Readonly<{
  actorUserId: string;
  operationId?: string;
  publicReference: string;
  action: "ACTIVATE" | "SUSPEND" | "REVOKE";
}>) {
  const operationId = input.operationId ?? randomUUID();
  const requestHash = operationHash([input.action, input.publicReference]);
  return prisma.$transaction(async (tx) => {
    const replay = await findDestinationReplay(tx, input.actorUserId, operationId, requestHash);
    if (replay) return replay;
    const destination = await tx.payoutDestination.findUnique({ where: { publicReference: input.publicReference } });
    if (!destination) throw new WithdrawalError("WITHDRAWAL_DESTINATION_INVALID", "Payout destination was not found.");
    if (input.action === "ACTIVATE" && destination.status === "REVOKED") throw new WithdrawalError("WITHDRAWAL_DESTINATION_INVALID", "A revoked payout destination cannot be reactivated.");
    const nextStatus = input.action === "ACTIVATE" ? "ACTIVE" : input.action === "SUSPEND" ? "SUSPENDED" : "REVOKED";
    const result = destination.status === nextStatus || destination.status === "REVOKED" ? destination : await tx.payoutDestination.update({
      where: { id: destination.id },
      data: input.action === "ACTIVATE"
        ? { status: "ACTIVE", verifiedAt: new Date(), verifiedByUserId: input.actorUserId, disabledAt: null, disabledByUserId: null, version: { increment: 1 } }
        : { status: nextStatus, disabledAt: new Date(), disabledByUserId: input.actorUserId, version: { increment: 1 } },
    });
    await recordDestinationOperation(tx, input.actorUserId, operationId, requestHash, result, input.action, destination.status);
    return result;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
