import { PlatformError } from "@/lib/client-platform/contracts";
import { prisma } from "@/lib/db/prisma";
import { resolveCurrentServerReleaseSha, settleSandboxGatewayVerification } from "@/lib/payments/sandbox-acceptance.service";
import { acceptanceStorageKey, parseAcceptanceRecord, recordAcceptanceEvidence } from "./evidence";

/** Turn the operator's actual hosted test result into a review draft. Client
 * input cannot select a SHA, amount, observation time, or verification mode. */
export async function prefillSandboxAcceptanceDraft(actorUserId: string, reference: string) {
  const releaseSha = resolveCurrentServerReleaseSha();
  const result = await settleSandboxGatewayVerification(reference, { actorId: actorUserId, refresh: false });
  const now = new Date();
  const observedAt = result?.verifiedAt ? Date.parse(result.verifiedAt) : NaN;
  if (!releaseSha || !result || result.reference !== reference || result.releaseSha !== releaseSha ||
      result.status !== "SUCCEEDED" || result.providerDomain !== "test" || result.currency !== "ZAR" ||
      !result.ledgerJournalId || !result.resultDigest || !Number.isFinite(observedAt) || observedAt > now.getTime()) {
    throw new PlatformError("SANDBOX_PAYMENT_EVIDENCE_INVALID", "Complete the isolated Paystack test on the current release first.", 409);
  }
  // A draft's validity starts at the provider-confirmed time, not the time an
  // old result was reopened. Never silently extend an expired acceptance.
  const expiresAt = new Date(observedAt + 14 * 86_400_000);
  if (expiresAt <= now) throw new PlatformError("EVIDENCE_EXPIRED", "Run a fresh isolated Paystack test before saving evidence.", 409);
  const priorRow = await prisma.systemSetting.findUnique({ where: { key: acceptanceStorageKey("payment_integration_acceptance") } });
  const prior = priorRow ? parseAcceptanceRecord(priorRow.value) : null;
  // Preserve another operator's current draft or approval. Do not downgrade an
  // approved payment gate when a second sandbox probe is completed.
  if (prior && prior.evidence.releaseSha === releaseSha && prior.status !== "REVOKED" &&
      prior.verificationMode === "SERVER_VERIFIED" && Date.parse(prior.evidence.expiresAt) > now.getTime()) {
    return { record: prior, existing: true };
  }
  const record = await recordAcceptanceEvidence(actorUserId, {
    expectedVersion: prior?.version ?? 0,
    evidence: {
      kind: "SANDBOX",
      key: "payment_integration_acceptance",
      releaseSha,
      observedAt: new Date(observedAt).toISOString(),
      expiresAt: expiresAt.toISOString(),
      evidenceReference: `sandbox:${reference}`,
      reason: "Hosted Paystack test-mode payment verified against the isolated ledger and exact release provenance; independent review required.",
      genuineOperatorAcceptance: true,
      provider: "PAYSTACK",
      paymentReference: reference,
      amount: result.amount,
      currency: "ZAR",
    },
  });
  return { record, existing: false };
}
