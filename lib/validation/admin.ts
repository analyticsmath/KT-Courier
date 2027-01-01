import { validStoreBusinessPhone } from "@/lib/storefront/store-business-contact";
import { z } from "zod";
import { StoreOperatingHoursSchema } from "@/lib/qa-acceptance/operating-hours";

// ─── Admin user update ────────────────────────────────────────────────────────

// Role changes are deferred to Phase 1.10 (admin hardening).
// Only name, phone, and status are allowed in this phase.
export const AdminUserUpdateSchema = z.object({
  name: z.string().max(100, "Name is too long").trim().optional(),
  phone: z.string().max(30, "Phone is too long").trim().optional(),
  status: z
    .enum(["ACTIVE", "SUSPENDED", "DISABLED"], {
      error: 'Status must be ACTIVE, SUSPENDED, or DISABLED.',
    })
    .optional(),
});

export type AdminUserUpdateInput = z.infer<typeof AdminUserUpdateSchema>;

// ─── Admin store update ───────────────────────────────────────────────────────

export const AdminStoreUpdateSchema = z.object({
  expectedContactVersion: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  expectedHoursVersion: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  name: z.string().min(2, "Store name must be at least 2 characters").max(100).trim().optional(),
  contactName: z.string().max(100).trim().optional(),
  contactEmail: z
    .union([z.string().email("Enter a valid email address").trim(), z.literal("")])
    .optional(),
  contactPhone: z.string().max(30).trim().refine(value => value === "" || validStoreBusinessPhone(value), "Enter a valid business phone number").optional(),
  addressLine1: z.string().max(200).trim().optional(),
  addressLine2: z.string().max(200).trim().optional(),
  city: z.string().max(100).trim().optional(),
  province: z.string().max(100).trim().optional(),
  postalCode: z.string().max(20).trim().optional(),
  operatingHours: StoreOperatingHoursSchema.optional(),
}).strict();

export type AdminStoreUpdateInput = z.infer<typeof AdminStoreUpdateSchema>;

// ─── Store status update ──────────────────────────────────────────────────────

export const StoreStatusUpdateSchema = z.object({
  expectedStatus: z.enum(["PENDING", "ACTIVE", "SUSPENDED", "DISABLED"]).optional(),
  expectedUpdatedAt: z.string().datetime().optional(),
  status: z.enum(["PENDING", "ACTIVE", "SUSPENDED", "DISABLED"], {
    error: 'Status must be PENDING, ACTIVE, SUSPENDED, or DISABLED.',
  }),
  reason: z.string().trim().max(500).optional(),
}).strict().superRefine((value, context) => {
  if (["SUSPENDED", "DISABLED"].includes(value.status) && (!value.reason || value.reason.length < 12)) {
    context.addIssue({ code: "custom", path: ["reason"], message: "A reason of at least 12 characters is required to restrict a store." });
  }
  if (value.status === "ACTIVE" && value.reason !== undefined && value.reason.length < 12) {
    context.addIssue({ code: "custom", path: ["reason"], message: "A review statement of at least 12 characters is required when recording an approval reason." });
  }
});

export type StoreStatusUpdateInput = z.infer<typeof StoreStatusUpdateSchema>;

// ─── Store featured toggle ────────────────────────────────────────────────────

export const StoreFeaturedUpdateSchema = z.object({
  featured: z.boolean(),
});

export const StoreRecommendationUpdateSchema = z.object({ recommendedRank: z.number().int().min(1).max(10000).nullable() }).strict();

export type StoreFeaturedUpdateInput = z.infer<typeof StoreFeaturedUpdateSchema>;
