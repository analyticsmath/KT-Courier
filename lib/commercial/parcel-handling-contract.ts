import { z } from "zod";

export const PARCEL_HANDLING_POLICY_KEY = "PARCEL_DELIVERY";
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
  fragileHandlingRequired: boolean;
  highValueDeclarationRequired: boolean;
  declaredValueMinimum: string | null;
  declaredValueMaximum: string | null;
  insuranceMode: string;
  insuranceCoverageLimit: string | null;
  packagingInstructions: string | null;
};
