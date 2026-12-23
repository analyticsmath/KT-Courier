import { orderCollectionFulfilmentBlock } from "./collection-slot-fulfilment";
import { recordAdminAlertIntentInTx } from "@/lib/notifications/admin-alert-dispatch.service";
import { prisma } from "@/lib/db/prisma";
import {
  OrderAssignmentStatus,
  OrderAssignmentEventType,
  OrderStatus,
  DriverStatus,
  OrderOperationalEventType,
} from "@/types/db";
import type { PrismaClient } from "@prisma/client";
import type { StartPickupInput, CompletePickupInput, FailPickupInput } from "@/lib/validation/pickup";
import { verifyDeliveryOtpInTx } from "@/lib/services/delivery-otp.service";
import { requiresSenderPickupOtp } from "@/lib/driver-operations/pickup-otp-rollout";
import { toWorkbenchAssignmentDto, type WorkbenchAssignmentDto } from "@/lib/dto/pickup.dto";
import {
  isPickupEligible,
  isPickupBlocked,
} from "@/lib/constants/pickup";
import { OrderTransitionError } from "@/lib/orders/order-state-machine";
import { transitionOrderStatusInTx } from "@/lib/services/order-status.service";
import { assertAcceptedCurrentDriver } from "@/lib/driver-operations/authority";
import { completeOperationReceiptInTx, createOperationReceiptInTx, findOperationReplay, getCompletedOperationResult, isOperationReceiptConflict, type DriverOperationSnapshot } from "@/lib/driver-operations/idempotency";
import { DriverOperationError } from "@/lib/driver-operations/errors";
import { assertDriverReplayAuthority } from "@/lib/driver-operations/replay-authority";

type TxClient = Omit<PrismaClient, "$connect" | "$disconnect" | "$on" | "$transaction" | "$use" | "$extends">;

// ─── Shared include for workbench queries ─────────────────────────────────────

export const WORKBENCH_ASSIGNMENT_INCLUDE = {
  order: {
    include: {
      pickupAddress: true,
      dropoffAddress: true,
      deliveryRegion: { select: { name: true } },
      marketplaceStoreOrderBridge: { select: { id: true } },
    },
  },
  operationalEvents: {
    include: { driverProfile: { select: { driverCode: true, displayName: true } } },
    orderBy: { occurredAt: "asc" as const },
  },
} as const;

// ─── Guard: verify driver owns assignment and is eligible for pickup ───────────

interface PickupEligibilityCheck {
  ok: boolean;
  error?: string;
  assignment?: Awaited<ReturnType<typeof getPickupAssignment>>;
}

async function getPickupAssignment(assignmentId: string, driverProfileId: string) {
  return prisma.orderAssignment.findFirst({
    where: { id: assignmentId, driverProfileId },
    include: {
      ...WORKBENCH_ASSIGNMENT_INCLUDE,
      driverProfile: {
        select: {
          id: true,
          userId: true,
          status: true,
          availability: true,
          driverCode: true,
          displayName: true,
        },
      },
    },
  });
}

export async function assertPickupEligibility(
  assignmentId: string,
  driverProfileId: string
): Promise<PickupEligibilityCheck> {
  const assignment = await getPickupAssignment(assignmentId, driverProfileId);

  if (!assignment) {
    return { ok: false, error: "Assignment not found." };
  }

  if (assignment.driverProfile.status !== DriverStatus.ACTIVE) {
    return {
      ok: false,
      error: `Driver is not active. Current status: ${assignment.driverProfile.status}.`,
    };
  }

  if (assignment.status !== OrderAssignmentStatus.ACCEPTED) {
    return {
      ok: false,
      error: `Assignment must be ACCEPTED to perform pickup actions. Current status: ${assignment.status}.`,
    };
  }

  const scheduleBlock = orderCollectionFulfilmentBlock(assignment.order, "PICKUP");
  if (scheduleBlock) return { ok: false, error: scheduleBlock };
  const orderStatus = assignment.order.status;

  if (isPickupBlocked(orderStatus)) {
    return {
      ok: false,
      error: `Pickup cannot be performed. Order is in status: ${orderStatus}.`,
    };
  }

  if (!isPickupEligible(orderStatus)) {
    return {
      ok: false,
      error: `Order is not in a pickup-eligible status. Current status: ${orderStatus}.`,
    };
  }

  return { ok: true, assignment };
}

// ─── Helper: create operational event in a transaction ────────────────────────

async function createOperationalEventInTx(
  tx: TxClient,
  params: {
    orderId: string;
    assignmentId: string;
    driverProfileId: string;
    actorUserId: string;
    actorRole: string;
    eventType: OrderOperationalEventType;
    statusBefore?: OrderStatus | null;
    statusAfter?: OrderStatus | null;
    publicNote?: string | null;
    internalNote?: string | null;
    failureReason?: import("@/types/db").PickupFailureReason | null;
    parcelCondition?: import("@/types/db").ParcelCondition | null;
    parcelCount?: number | null;
    latitude?: number | null;
    longitude?: number | null;
  }
) {
  return tx.orderOperationalEvent.create({
    data: {
      orderId: params.orderId,
      assignmentId: params.assignmentId,
      driverProfileId: params.driverProfileId,
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      eventType: params.eventType,
      statusBefore: params.statusBefore ?? null,
      statusAfter: params.statusAfter ?? null,
      occurredAt: new Date(),
      publicNote: params.publicNote ?? null,
      internalNote: params.internalNote ?? null,
      failureReason: params.failureReason ?? null,
      parcelCondition: params.parcelCondition ?? null,
      parcelCount: params.parcelCount ?? null,
      latitude: params.latitude ?? null,
      longitude: params.longitude ?? null,
    },
  });
}

// ─── Helper: create assignment event in a transaction ─────────────────────────

async function createAssignmentEventInTx(
  tx: TxClient,
  params: {
    assignmentId: string;
    orderId: string;
    driverProfileId: string;
    actorUserId: string;
    actorRole: string;
    eventType: OrderAssignmentEventType;
    note?: string | null;
  }
) {
  return tx.orderAssignmentEvent.create({
    data: {
      assignmentId: params.assignmentId,
      orderId: params.orderId,
      driverProfileId: params.driverProfileId,
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      eventType: params.eventType,
      previousStatus: OrderAssignmentStatus.ACCEPTED,
      newStatus: OrderAssignmentStatus.ACCEPTED,
      note: params.note ?? null,
    },
  });
}

// ─── START PICKUP ─────────────────────────────────────────────────────────────
// Rules:
//   - Assignment must be ACCEPTED
//   - Order must be CONFIRMED or PICKUP_SCHEDULED
//   - If CONFIRMED → transition to PICKUP_SCHEDULED
//   - Create operational event PICKUP_STARTED
//   - Create assignment event PICKUP_STARTED
//   - Does not change the driver's future-offer preference

export async function startPickup(
  assignmentId: string,
  driverProfileId: string,
  driverUserId: string,
  input: StartPickupInput
): Promise<{ ok: true; assignment: WorkbenchAssignmentDto; operationResult?: DriverOperationSnapshot } | { ok: false; error: string }> {
  try {
    const replayResult = await findOperationReplay(input.operationId, input);
    if (replayResult) {
      await assertDriverReplayAuthority(assignmentId, driverProfileId, driverUserId, replayResult);
      const replay = await prisma.orderAssignment.findFirst({ where: { id: assignmentId, driverProfileId }, include: WORKBENCH_ASSIGNMENT_INCLUDE });
      return replay ? { ok: true, assignment: toWorkbenchAssignmentDto(replay), operationResult: replayResult } : { ok: false, error: "Assignment not found." };
    }
    await assertAcceptedCurrentDriver(assignmentId, driverProfileId, input.assignmentVersion);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Pickup operation was rejected." };
  }
  const check = await assertPickupEligibility(assignmentId, driverProfileId);
  if (!check.ok || !check.assignment) return { ok: false, error: check.error! };

  const assignment = check.assignment;
  const order = assignment.order;
  const statusBefore = order.status;
  let statusAfter: OrderStatus = statusBefore;

  if (statusBefore === OrderStatus.CONFIRMED) statusAfter = OrderStatus.PICKUP_SCHEDULED;

  try {
    await prisma.$transaction(async (tx) => {
      await createOperationReceiptInTx(tx, { operationId: input.operationId, payload: input, orderId: order.id, assignmentId, driverProfileId, type: "PICKUP_START" });
      if (statusAfter !== statusBefore) {
        await transitionOrderStatusInTx(tx, {
          orderId: order.id,
          fromStatus: statusBefore,
          toStatus: statusAfter,
          actorUserId: driverUserId,
          actorRole: "DRIVER",
          note: "Pickup started - driver en route to pickup location.",
          source: "driver_pickup_start",
          context: {
            actorIsAssignedDriver: true,
            hasAcceptedAssignment: true,
          },
        });
      }

      await createOperationalEventInTx(tx, {
        orderId: order.id,
        assignmentId,
        driverProfileId,
        actorUserId: driverUserId,
        actorRole: "DRIVER",
        eventType: OrderOperationalEventType.PICKUP_STARTED,
        statusBefore,
        statusAfter,
        publicNote: "Pickup is in progress.",
        internalNote: input.driverNote ?? null,
        latitude: input.latitude ?? null,
        longitude: input.longitude ?? null,
      });

      await createAssignmentEventInTx(tx, {
        assignmentId,
        orderId: order.id,
        driverProfileId,
        actorUserId: driverUserId,
        actorRole: "DRIVER",
        eventType: OrderAssignmentEventType.PICKUP_STARTED,
        note: input.driverNote ?? null,
      });
      await recordAdminAlertIntentInTx(tx, {
        eventType: "PARCEL_PICKUP_STARTED",
        aggregateReference: `pickup-started:${assignmentId}`,
        title: "Driver started pickup",
        summary: "The driver is on the way to collect the parcel.",
        relatedOrderId: order.id,
        adminPath: `/admin/orders/${order.id}`,
      });

      await completeOperationReceiptInTx(tx, input.operationId, {
        type: "PICKUP_START", orderId: order.id, assignmentId, driverProfileId,
        orderStatus: statusAfter, assignmentStatus: OrderAssignmentStatus.ACCEPTED, completedAt: new Date().toISOString(),
      });
    });
  } catch (error) {
    if (isOperationReceiptConflict(error)) {
      const replay = await findOperationReplay(input.operationId, input);
      const current = await prisma.orderAssignment.findFirst({ where: { id: assignmentId, driverProfileId }, include: WORKBENCH_ASSIGNMENT_INCLUDE });
      if (replay && current) {
        await assertDriverReplayAuthority(assignmentId, driverProfileId, driverUserId, replay);
        return { ok: true, assignment: toWorkbenchAssignmentDto(current), operationResult: replay };
      }
    }
    if (error instanceof OrderTransitionError) {
      return { ok: false, error: error.message };
    }
    throw error;
  }

  const updated = await prisma.orderAssignment.findFirst({
    where: { id: assignmentId },
    include: WORKBENCH_ASSIGNMENT_INCLUDE,
  });

  return { ok: true, assignment: toWorkbenchAssignmentDto(updated!), operationResult: await getCompletedOperationResult(input.operationId) ?? undefined };
}

// ─── COMPLETE PICKUP ──────────────────────────────────────────────────────────
// Rules:
//   - Assignment must be ACCEPTED
//   - Order must be PICKUP_SCHEDULED (or CONFIRMED if pickup was never started explicitly)
//   - Transition order to PICKED_UP
//   - Create OrderStatusHistory
//   - Create operational event PICKUP_COMPLETED
//   - Create assignment event PICKUP_COMPLETED
//   - Driver preference remains unchanged
//   - Send non-blocking status email

export async function completePickup(
  assignmentId: string,
  driverProfileId: string,
  driverUserId: string,
  input: CompletePickupInput
): Promise<{ ok: true; assignment: WorkbenchAssignmentDto; operationResult?: DriverOperationSnapshot } | { ok: false; error: string }> {
  try {
    const replayResult = await findOperationReplay(input.operationId, input);
    if (replayResult) {
      await assertDriverReplayAuthority(assignmentId, driverProfileId, driverUserId, replayResult);
      const replay = await prisma.orderAssignment.findFirst({ where: { id: assignmentId, driverProfileId }, include: WORKBENCH_ASSIGNMENT_INCLUDE });
      return replay ? { ok: true, assignment: toWorkbenchAssignmentDto(replay), operationResult: replayResult } : { ok: false, error: "Assignment not found." };
    }
    await assertAcceptedCurrentDriver(assignmentId, driverProfileId, input.assignmentVersion);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Pickup operation was rejected." };
  }
  const check = await assertPickupEligibility(assignmentId, driverProfileId);
  if (!check.ok || !check.assignment) return { ok: false, error: check.error! };

  const assignment = check.assignment;
  const order = assignment.order;
  const statusBefore = order.status;

  // Marketplace pickup has a store-issued challenge and a bridge projection.
  // It must enter through the combined handoff command below, never through
  // this generic driver route, otherwise the two authorities could diverge.
  const marketplaceDatabase = prisma as unknown as {
    marketplaceStoreOrderDeliveryBridge?: { findFirst: (args: unknown) => Promise<{ id: string } | null> };
  };
  const marketplaceBridge = await marketplaceDatabase.marketplaceStoreOrderDeliveryBridge?.findFirst({
    where: { courierOrderId: order.id },
    select: { id: true },
  });
  if (marketplaceBridge) {
    return { ok: false, error: "Marketplace pickups must be completed through the verified store handoff." };
  }

  // This release gate allows existing in-flight work and historical API clients
  // to remain usable until sender addresses and pickup email delivery are
  // independently certified. When active, no parcel pickup bypasses the OTP.
  const senderOtpRequired = requiresSenderPickupOtp(order.createdAt);
  if (senderOtpRequired && !/^\d{6}$/.test(input.pickupOtpCode ?? "")) {
    return { ok: false, error: "Ask the sender for their six-digit parcel pickup confirmation code." };
  }

  // Ensure we can reach PICKED_UP from current status
  // CONFIRMED → PICKUP_SCHEDULED → PICKED_UP; we may need two hops if order is still CONFIRMED
  // Preferred path: if order is CONFIRMED, transition CONFIRMED→PICKUP_SCHEDULED first
  let intermediateStatus: OrderStatus | null = null;
  const targetStatus = OrderStatus.PICKED_UP;
  if (statusBefore === OrderStatus.CONFIRMED) intermediateStatus = OrderStatus.PICKUP_SCHEDULED;

  try {
    const pickupOutcome = await prisma.$transaction(async (tx) => {
      if (senderOtpRequired) {
        const verified = await verifyDeliveryOtpInTx(tx, order.id, input.pickupOtpCode!, assignmentId, "PICKUP");
        // Preserve invalid-attempt counters while never creating a pickup
        // receipt or custody transition on rejected codes.
        if (!verified.ok) return { otpError: verified.error ?? "Sender pickup code is invalid." };
      }
      await createOperationReceiptInTx(tx, { operationId: input.operationId, payload: input, orderId: order.id, assignmentId, driverProfileId, type: "PICKUP_CONFIRM" });
      if (intermediateStatus) {
        await transitionOrderStatusInTx(tx, {
          orderId: order.id,
          fromStatus: statusBefore,
          toStatus: intermediateStatus,
          actorUserId: driverUserId,
          actorRole: "DRIVER",
          note: "Order moved to pickup scheduled before pickup completion.",
          source: "driver_pickup_complete_intermediate",
          context: {
            actorIsAssignedDriver: true,
            hasAcceptedAssignment: true,
          },
        });
      }

      await transitionOrderStatusInTx(tx, {
        orderId: order.id,
        fromStatus: intermediateStatus ?? statusBefore,
        toStatus: targetStatus,
        actorUserId: driverUserId,
        actorRole: "DRIVER",
        note: input.publicNote ?? "Parcel collected by driver.",
        internalNote: input.driverNote,
        source: "driver_pickup_complete",
        context: {
          actorIsAssignedDriver: true,
          hasAcceptedAssignment: true,
          hasPickupProof: true,
        },
      });

      await tx.order.update({ where: { id: order.id }, data: { custodyEstablishedAt: new Date() } });

      await createOperationalEventInTx(tx, {
        orderId: order.id,
        assignmentId,
        driverProfileId,
        actorUserId: driverUserId,
        actorRole: "DRIVER",
        eventType: OrderOperationalEventType.PICKUP_COMPLETED,
        statusBefore,
        statusAfter: targetStatus,
        publicNote: input.publicNote ?? "Parcel has been collected.",
        internalNote: input.driverNote ?? null,
        parcelCondition: input.parcelCondition,
        parcelCount: input.parcelCount,
        latitude: input.latitude ?? null,
        longitude: input.longitude ?? null,
      });

      await createAssignmentEventInTx(tx, {
        assignmentId,
        orderId: order.id,
        driverProfileId,
        actorUserId: driverUserId,
        actorRole: "DRIVER",
        eventType: OrderAssignmentEventType.PICKUP_COMPLETED,
        note: input.publicNote ?? null,
      });

      await completeOperationReceiptInTx(tx, input.operationId, {
        type: "PICKUP_CONFIRM", orderId: order.id, assignmentId, driverProfileId,
        orderStatus: targetStatus, assignmentStatus: OrderAssignmentStatus.ACCEPTED, completedAt: new Date().toISOString(),
      });
      return { otpError: null };
    });
    if (pickupOutcome.otpError) return { ok: false, error: pickupOutcome.otpError };
  } catch (error) {
    if (isOperationReceiptConflict(error)) {
      const replay = await findOperationReplay(input.operationId, input);
      const current = await prisma.orderAssignment.findFirst({ where: { id: assignmentId, driverProfileId }, include: WORKBENCH_ASSIGNMENT_INCLUDE });
      if (replay && current) {
        await assertDriverReplayAuthority(assignmentId, driverProfileId, driverUserId, replay);
        return { ok: true, assignment: toWorkbenchAssignmentDto(current), operationResult: replay };
      }
    }
    if (error instanceof OrderTransitionError) {
      return { ok: false, error: error.message };
    }
    throw error;
  }

  const updated = await prisma.orderAssignment.findFirst({
    where: { id: assignmentId },
    include: WORKBENCH_ASSIGNMENT_INCLUDE,
  });

  return { ok: true, assignment: toWorkbenchAssignmentDto(updated!), operationResult: await getCompletedOperationResult(input.operationId) ?? undefined };
}

/**
 * Canonical courier-side half of a marketplace pickup. The caller owns the
 * encompassing serializable transaction and has already acquired the
 * marketplace order, bridge, assignment and challenge locks. Keeping this in
 * the existing custody authority avoids a second pickup aggregate or a nested
 * transaction.
 */
export async function completeMarketplacePickupInTx(
  tx: TxClient,
  input: Readonly<{
    assignmentId: string;
    assignmentVersion: number;
    driverProfileId: string;
    driverUserId: string;
    operationId: string;
    receiptPayload: unknown;
    parcelCount: number;
  }>,
): Promise<DriverOperationSnapshot> {
  const assignment = await tx.orderAssignment.findFirst({
    where: { id: input.assignmentId, driverProfileId: input.driverProfileId },
    include: {
      order: { select: { id: true, orderNumber: true, status: true, parcelCount: true, currentDriverProfileId: true } },
      driverProfile: { select: { userId: true, status: true, user: { select: { status: true, role: true } } } },
    },
  });

  if (!assignment) throw new DriverOperationError("Assignment not found.", "DRIVER_OPERATION_FORBIDDEN");
  if (assignment.version !== input.assignmentVersion) throw new DriverOperationError("Assignment is stale. Refresh the workbench and retry.", "DRIVER_OPERATION_STALE");
  if (assignment.status !== OrderAssignmentStatus.ACCEPTED || assignment.order.currentDriverProfileId !== input.driverProfileId) {
    throw new DriverOperationError("Only the current accepted driver can operate this order.", "DRIVER_OPERATION_FORBIDDEN");
  }
  if (
    assignment.driverProfile.userId !== input.driverUserId ||
    assignment.driverProfile.status !== DriverStatus.ACTIVE ||
    assignment.driverProfile.user.status !== "ACTIVE" ||
    assignment.driverProfile.user.role !== "DRIVER"
  ) {
    throw new DriverOperationError("Driver profile is not active.", "DRIVER_OPERATION_FORBIDDEN");
  }
  const pickupEligibleStatuses: OrderStatus[] = [OrderStatus.CONFIRMED, OrderStatus.PICKUP_SCHEDULED];
  if (!pickupEligibleStatuses.includes(assignment.order.status)) {
    throw new DriverOperationError("Order is not eligible for pickup.", "DRIVER_OPERATION_STALE");
  }
  if (assignment.order.parcelCount !== input.parcelCount) {
    throw new DriverOperationError("Package count does not match the canonical courier order.", "DRIVER_OPERATION_FORBIDDEN");
  }

  const statusBefore = assignment.order.status;
  const intermediateStatus = statusBefore === OrderStatus.CONFIRMED ? OrderStatus.PICKUP_SCHEDULED : null;
  const targetStatus = OrderStatus.PICKED_UP;

  if (intermediateStatus) {
    await transitionOrderStatusInTx(tx, {
      orderId: assignment.order.id,
      fromStatus: statusBefore,
      toStatus: intermediateStatus,
      actorUserId: input.driverUserId,
      actorRole: "DRIVER",
      note: "Marketplace pickup moved to the scheduled state before verified handoff.",
      source: "marketplace_store_handoff_intermediate",
      context: { actorIsAssignedDriver: true, hasAcceptedAssignment: true },
    });
  }

  await transitionOrderStatusInTx(tx, {
    orderId: assignment.order.id,
    fromStatus: intermediateStatus ?? statusBefore,
    toStatus: targetStatus,
    actorUserId: input.driverUserId,
    actorRole: "DRIVER",
    note: "Marketplace store handoff verified.",
    source: "marketplace_store_handoff",
    context: { actorIsAssignedDriver: true, hasAcceptedAssignment: true, hasPickupProof: true },
  });
  await tx.order.update({ where: { id: assignment.order.id }, data: { custodyEstablishedAt: new Date() } });

  await createOperationalEventInTx(tx, {
    orderId: assignment.order.id,
    assignmentId: assignment.id,
    driverProfileId: input.driverProfileId,
    actorUserId: input.driverUserId,
    actorRole: "DRIVER",
    eventType: OrderOperationalEventType.PICKUP_COMPLETED,
    statusBefore,
    statusAfter: targetStatus,
    publicNote: "Parcel has been collected.",
    internalNote: "Marketplace store handoff verified.",
    parcelCondition: "NOT_RECORDED",
    parcelCount: input.parcelCount,
  });
  await createAssignmentEventInTx(tx, {
    assignmentId: assignment.id,
    orderId: assignment.order.id,
    driverProfileId: input.driverProfileId,
    actorUserId: input.driverUserId,
    actorRole: "DRIVER",
    eventType: OrderAssignmentEventType.PICKUP_COMPLETED,
    note: "Marketplace store handoff verified.",
  });

  const snapshot: DriverOperationSnapshot = {
    type: "PICKUP_CONFIRM",
    orderId: assignment.order.id,
    assignmentId: assignment.id,
    driverProfileId: input.driverProfileId,
    orderStatus: targetStatus,
    assignmentStatus: OrderAssignmentStatus.ACCEPTED,
    completedAt: new Date().toISOString(),
  };
  await createOperationReceiptInTx(tx, {
    operationId: input.operationId,
    payload: input.receiptPayload,
    orderId: assignment.order.id,
    assignmentId: assignment.id,
    driverProfileId: input.driverProfileId,
    type: "PICKUP_CONFIRM",
  });
  await completeOperationReceiptInTx(tx, input.operationId, snapshot);
  return snapshot;
}

// ─── FAIL PICKUP ──────────────────────────────────────────────────────────────
// Rules:
//   - Assignment must be ACCEPTED
//   - Order must be CONFIRMED or PICKUP_SCHEDULED
//   - Do NOT change order status (keep for admin review)
//   - Create operational event PICKUP_FAILED
//   - Create assignment event PICKUP_FAILED
//   - Driver availability: return AVAILABLE only if no other active accepted assignments

export async function failPickup(
  assignmentId: string,
  driverProfileId: string,
  driverUserId: string,
  input: FailPickupInput
): Promise<{ ok: true; assignment: WorkbenchAssignmentDto } | { ok: false; error: string }> {
  const check = await assertPickupEligibility(assignmentId, driverProfileId);
  if (!check.ok || !check.assignment) return { ok: false, error: check.error! };

  const assignment = check.assignment;
  const order = assignment.order;

  await prisma.$transaction(async (tx) => {
    await createOperationalEventInTx(tx, {
      orderId: order.id,
      assignmentId,
      driverProfileId,
      actorUserId: driverUserId,
      actorRole: "DRIVER",
      eventType: OrderOperationalEventType.PICKUP_FAILED,
      statusBefore: order.status,
      statusAfter: null,
      publicNote: "Pickup could not be completed. KT Couriers will review the request.",
      internalNote: input.note,
      failureReason: input.failureReason,
      latitude: input.latitude ?? null,
      longitude: input.longitude ?? null,
    });

    await createAssignmentEventInTx(tx, {
      assignmentId,
      orderId: order.id,
      driverProfileId,
      actorUserId: driverUserId,
      actorRole: "DRIVER",
      eventType: OrderAssignmentEventType.PICKUP_FAILED,
      note: input.note,
    });
  });

  const updated = await prisma.orderAssignment.findFirst({
    where: { id: assignmentId },
    include: WORKBENCH_ASSIGNMENT_INCLUDE,
  });

  return { ok: true, assignment: toWorkbenchAssignmentDto(updated!) };
}
