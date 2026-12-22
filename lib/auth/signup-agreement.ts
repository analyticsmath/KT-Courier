import { z } from "zod";

export const SignupAgreementSchema = z.object({
  adult: z.literal(true),
  capacityToContract: z.literal(true),
  termsAccepted: z.literal(true),
  privacyAcknowledged: z.literal(true),
  termsReference: z.string().min(1).max(256),
  privacyReference: z.string().min(1).max(256),
}).strict();
export type SignupAgreement = z.infer<typeof SignupAgreementSchema>;
export type SignupAgreementDisplay = Readonly<{
  terms: { reference: string; version: string };
  privacy: { reference: string; version: string };
}>;
