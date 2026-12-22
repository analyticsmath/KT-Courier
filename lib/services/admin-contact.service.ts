import { prisma } from "@/lib/db/prisma";
import { ContactMessageStatus, Prisma } from "@/types/db";
import {
  toContactMessageDto,
  toContactMessageSummaryDto,
  type ContactMessageDto,
  type ContactMessageSummaryDto,
} from "@/lib/dto/contact.dto";
import { canReviewSpecialistDelivery, type ContactFormInput, type SpecialistReviewInput, type SpecialistDecision } from "@/lib/validation/contact";
import { recordAdminActivity } from "./admin-activity.service";
import { AdminActionType } from "@/types/db";
import { recordAdminAlertIntentInTx } from "@/lib/notifications/admin-alert-dispatch.service";

// ─── Public: create from contact form ────────────────────────────────────────

export async function createContactMessage(
  input: ContactFormInput
): Promise<ContactMessageDto> {
  const msg = await prisma.$transaction(async tx => {
    const created = await tx.contactMessage.create({
      data: {
      name: input.name,
      email: input.email,
      phone: input.phone ?? null,
      enquiryType: input.enquiryType,
      message: input.message,
      status: ContactMessageStatus.NEW,
      specialistDelivery: input.specialistDelivery ?? undefined,
      },
    });
    await recordAdminAlertIntentInTx(tx, {
      eventType: "NEW_SUPPORT_MESSAGE",
      aggregateReference: `contact:${created.id}`,
      title: input.specialistDelivery ? "New specialist delivery request" : "New contact enquiry",
      summary: "A new enquiry is awaiting review. Sign in to the contact inbox to view the request.",
      adminPath: `/admin/contact-messages/${created.id}`,
      metadata: { enquiryType: input.enquiryType },
    });
    return created;
  });
  return toContactMessageDto(msg);
}

// ─── Admin: list messages ─────────────────────────────────────────────────────

export interface ContactMessageFilters {
  status?: ContactMessageStatus;
  enquiryType?: string;
  search?: string;
  page: number;
  pageSize: number;
}

export async function listContactMessages(
  filters: ContactMessageFilters
): Promise<{ data: ContactMessageSummaryDto[]; total: number }> {
  const skip = (filters.page - 1) * filters.pageSize;

  const where: Prisma.ContactMessageWhereInput = {};

  if (filters.status) where.status = filters.status;
  if (filters.enquiryType) where.enquiryType = filters.enquiryType;

  if (filters.search) {
    const q = filters.search.trim();
    where.OR = [
      { name: { contains: q, mode: "insensitive" } },
      { email: { contains: q, mode: "insensitive" } },
      { message: { contains: q, mode: "insensitive" } },
    ];
  }

  const [messages, total] = await Promise.all([
    prisma.contactMessage.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip,
      take: filters.pageSize,
    }),
    prisma.contactMessage.count({ where }),
  ]);

  return { data: messages.map(toContactMessageSummaryDto), total };
}

// ─── Admin: get single message ────────────────────────────────────────────────

export async function getContactMessage(
  id: string
): Promise<ContactMessageDto | null> {
  const msg = await prisma.contactMessage.findUnique({ where: { id } });
  return msg ? toContactMessageDto(msg) : null;
}

// ─── Admin: update status ─────────────────────────────────────────────────────

const ALLOWED_STATUS_TRANSITIONS: Record<ContactMessageStatus, ContactMessageStatus[]> = {
  NEW: [ContactMessageStatus.READ, ContactMessageStatus.ARCHIVED],
  READ: [ContactMessageStatus.RESPONDED, ContactMessageStatus.ARCHIVED],
  RESPONDED: [ContactMessageStatus.ARCHIVED],
  ARCHIVED: [],
};

export async function updateContactMessageStatus(
  actorUserId: string,
  id: string,
  newStatus: ContactMessageStatus
): Promise<{ message: ContactMessageDto } | { error: string }> {
  const existing = await prisma.contactMessage.findUnique({ where: { id } });
  if (!existing) return { error: "Contact message not found." };

  const allowed = ALLOWED_STATUS_TRANSITIONS[existing.status] ?? [];
  if (!allowed.includes(newStatus)) {
    return {
      error: `Cannot change status from ${existing.status} to ${newStatus}.`,
    };
  }

  if (existing.specialistDelivery && newStatus === ContactMessageStatus.ARCHIVED &&
      !["DECLINED", "QUOTE_PREPARED"].includes(existing.specialistDecision ?? "")) {
    return { error: "Complete the specialist capacity review before archiving this request." };
  }
  const changed = await prisma.contactMessage.updateMany({
    where: { id, status: existing.status, specialistReviewVersion: existing.specialistReviewVersion },
    data: { status: newStatus },
  });
  if (changed.count !== 1) return { error: "The request changed. Refresh before updating." };
  const updated = await prisma.contactMessage.findUniqueOrThrow({ where: { id } });

  await recordAdminActivity({
    actorUserId,
    action: AdminActionType.STATUS_CHANGE,
    entityType: "ContactMessage",
    entityId: id,
    message: `Marked contact message as ${newStatus}.`,
    metadata: { from: existing.status, to: newStatus },
  });

  return { message: toContactMessageDto(updated) };
}

/** A specialist request never creates a delivery, payment or reservation. */
export async function reviewSpecialistDelivery(
  actorUserId: string,
  id: string,
  input: SpecialistReviewInput,
): Promise<{ message: ContactMessageDto } | { error: string }> {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.contactMessage.findUnique({ where: { id } });
    if (!existing || existing.enquiryType !== "specialist_delivery" || !existing.specialistDelivery) {
      return { error: "Specialist request not found." };
    }
    if (existing.status === ContactMessageStatus.ARCHIVED || existing.specialistReviewVersion !== input.version ||
        !canReviewSpecialistDelivery(existing.specialistDecision as SpecialistDecision | null, input.decision)) {
      return { error: "This decision is unavailable for the current review. Refresh the request." };
    }
    const result = await tx.contactMessage.updateMany({
      where: { id, specialistReviewVersion: input.version, status: existing.status },
      data: {
        specialistDecision: input.decision,
        specialistReviewNote: input.note,
        specialistReviewedAt: new Date(),
        specialistReviewedByUserId: actorUserId,
        specialistReviewVersion: { increment: 1 },
        status: existing.status === ContactMessageStatus.NEW ? ContactMessageStatus.READ : existing.status,
      },
    });
    if (result.count !== 1) return { error: "The request changed. Refresh before reviewing." };
    await tx.adminActivityLog.create({
      data: {
        actorUserId,
        action: AdminActionType.STATUS_CHANGE,
        entityType: "ContactMessage",
        entityId: id,
        message: "Reviewed specialist delivery capacity or quotation.",
        metadata: { previous: existing.specialistDecision, decision: input.decision, version: input.version + 1 },
      },
    });
    return { message: toContactMessageDto(await tx.contactMessage.findUniqueOrThrow({ where: { id } })) };
  });
}
