import type { ContactMessage } from "@/types/db";
import type { ContactMessageStatus } from "@/types/db";
import { SpecialistDeliverySchema, SPECIALIST_DECISIONS, type SpecialistDeliveryInput, type SpecialistDecision } from "@/lib/validation/contact";

// ─── DTO ──────────────────────────────────────────────────────────────────────

export interface ContactMessageDto {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  enquiryType: string;
  message: string;
  status: ContactMessageStatus;
  createdAt: Date;
  updatedAt: Date;
  specialistDelivery: SpecialistDeliveryInput | null;
  specialistDecision: SpecialistDecision | null;
  specialistReviewNote: string | null;
  specialistReviewedAt: Date | null;
  specialistReviewVersion: number;
}

/** Shorter summary for list views — message body truncated. */
export interface ContactMessageSummaryDto {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  enquiryType: string;
  messageSummary: string;
  specialistDecision: SpecialistDecision | null;
  status: ContactMessageStatus;
  createdAt: Date;
}

function decision(value: string | null): SpecialistDecision | null {
  return value && Object.hasOwn(SPECIALIST_DECISIONS, value) ? value as SpecialistDecision : null;
}

// ─── Mappers ──────────────────────────────────────────────────────────────────

export function toContactMessageDto(msg: ContactMessage): ContactMessageDto {
  return {
    id: msg.id,
    name: msg.name,
    email: msg.email,
    phone: msg.phone,
    enquiryType: msg.enquiryType,
    message: msg.message,
    status: msg.status,
    createdAt: msg.createdAt,
    updatedAt: msg.updatedAt,
    specialistDelivery: SpecialistDeliverySchema.safeParse(msg.specialistDelivery).data ?? null,
    specialistDecision: decision(msg.specialistDecision),
    specialistReviewNote: msg.specialistReviewNote,
    specialistReviewedAt: msg.specialistReviewedAt,
    specialistReviewVersion: msg.specialistReviewVersion,
  };
}

export function toContactMessageSummaryDto(
  msg: ContactMessage
): ContactMessageSummaryDto {
  return {
    id: msg.id,
    name: msg.name,
    email: msg.email,
    phone: msg.phone,
    enquiryType: msg.enquiryType,
    specialistDecision: decision(msg.specialistDecision),
    messageSummary:
      msg.message.length > 120 ? msg.message.slice(0, 120) + "…" : msg.message,
    status: msg.status,
    createdAt: msg.createdAt,
  };
}
