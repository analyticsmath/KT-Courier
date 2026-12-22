import { z } from "zod";

export const SPECIALIST_DELIVERY_TYPES = {
  BULK: "Bulk consignments",
  RECURRING: "Recurring business collections",
  STOCK_TRANSFER: "Stock transfers",
  MOVING: "Moving services",
  FREIGHT: "Freight",
  SPECIAL_HANDLING: "Specialized / regulated handling",
  INTERNATIONAL: "International delivery",
} as const;
export type SpecialistDeliveryType = keyof typeof SPECIALIST_DELIVERY_TYPES;

export const SPECIALIST_DECISIONS = {
  NEEDS_INFORMATION: "More information required",
  CAPACITY_CONFIRMED: "Capacity reviewed and confirmed",
  QUOTE_PREPARED: "Individual quotation prepared",
  DECLINED: "Unavailable / declined",
} as const;
export type SpecialistDecision = keyof typeof SPECIALIST_DECISIONS;

export const ENQUIRY_TYPES = [
  "delivery_question",
  "business_account",
  "existing_order",
  "pricing",
  "general_support",
  "specialist_delivery",
] as const;

const locality = z.string().trim().min(2).max(160);
export const SpecialistDeliverySchema = z.strictObject({
  kind: z.enum(Object.keys(SPECIALIST_DELIVERY_TYPES) as [SpecialistDeliveryType, ...SpecialistDeliveryType[]]),
  collectionLocality: locality,
  destinationLocality: locality,
  collectionDate: z.iso.date().optional(),
  pieceCount: z.number().int().min(1).max(100000),
  totalWeightKg: z.number().positive().max(1000000),
  dimensions: z.string().trim().min(1).max(200),
  frequency: z.string().trim().min(1).max(200).optional(),
  manualReviewAcknowledged: z.literal(true, { error: "Confirm that this request needs manual review." }),
  permittedContentsAcknowledged: z.literal(true, { error: "Confirm the contents declaration." }),
}).superRefine((input, context) => {
  if (input.kind === "RECURRING" && !input.frequency) {
    context.addIssue({ code: "custom", path: ["frequency"], message: "Provide the expected collection frequency." });
  }
});
export type SpecialistDeliveryInput = z.infer<typeof SpecialistDeliverySchema>;

export const SpecialistReviewSchema = z.strictObject({
  decision: z.enum(Object.keys(SPECIALIST_DECISIONS) as [SpecialistDecision, ...SpecialistDecision[]]),
  version: z.number().int().nonnegative(),
  note: z.string().trim().min(10).max(2000),
});
export type SpecialistReviewInput = z.infer<typeof SpecialistReviewSchema>;

export function canReviewSpecialistDelivery(current: SpecialistDecision | null, next: SpecialistDecision): boolean {
  if (current === "DECLINED" || current === "QUOTE_PREPARED") return false;
  if (next === "QUOTE_PREPARED") return current === "CAPACITY_CONFIRMED";
  return true;
}

export const ContactFormSchema = z.object({
  name: z.string().trim().min(2, "Name is required").max(150),
  email: z.string().trim().email("A valid email address is required").max(200),
  phone: z.string().trim().max(30).optional(),
  enquiryType: z.enum(ENQUIRY_TYPES, {
    error: "Please select an enquiry type",
  }),
  message: z
    .string().trim()
    .min(10, "Message must be at least 10 characters")
    .max(5000, "Message must be under 5000 characters"),
  specialistDelivery: SpecialistDeliverySchema.optional(),
}).superRefine((input, context) => {
  if ((input.enquiryType === "specialist_delivery") !== Boolean(input.specialistDelivery)) {
    context.addIssue({ code: "custom", path: ["specialistDelivery"], message: "Specialist delivery requests require their own shipment details." });
  }
});

export type ContactFormInput = z.infer<typeof ContactFormSchema>;
