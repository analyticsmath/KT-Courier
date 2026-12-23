import { z } from "zod";

export const PARCEL_HANDLING_POLICY_KEY = "PARCEL_DELIVERY";
export const ParcelClassificationSchema = z.object({
  id: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/),
  label: z.string().trim().min(2).max(80),
}).strict();
export type ParcelClassification = z.infer<typeof ParcelClassificationSchema>;
export function parcelClassifications(packaging: unknown): ParcelClassification[] {
  if (!packaging || typeof packaging !== "object" || !("allowedClassifications" in packaging)) return [];
  const result = z.array(ParcelClassificationSchema).min(1).max(100).safeParse(packaging.allowedClassifications);
  if (!result.success || new Set(result.data.map(c => c.id)).size !== result.data.length || result.data.some(c => c.id === "OTHER" || c.id === "UNCERTAIN")) return [];
  return result.data;
}
export const ParcelHandlingDeclarationSchema = z.object({
  policyVersion: z.number().int().positive(),
  classification: z.string().trim().min(2).max(80),
  fragile: z.boolean(),
  highValue: z.boolean(),
  declaredValue: z.string().regex(/^\d{1,16}(\.\d{1,2})?$/).optional(),
  packagingConfirmed: z.literal(true),
  insuranceRequested: z.boolean(),
}).strict();
export type ParcelHandlingDeclaration = z.infer<typeof ParcelHandlingDeclarationSchema>;
export type ParcelHandlingPolicy = {
  versionNumber: number;
  prohibitedClassifications: string[];
  allowedClassifications: ParcelClassification[];
  fragileHandlingRequired: boolean;
  highValueDeclarationRequired: boolean;
  declaredValueMinimum: string | null;
  declaredValueMaximum: string | null;
  insuranceMode: string;
  insuranceCoverageLimit: string | null;
  packagingInstructions: string | null;
};
