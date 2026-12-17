import { beforeEach, describe, expect, it, vi } from "vitest";
import { prefillSandboxAcceptanceDraft } from "@/lib/production-readiness/sandbox-prefill";

const f = vi.hoisted(() => ({
  release: "a".repeat(40),
  reference: `pay_sbox_${"b".repeat(24)}`,
  lookup: vi.fn(), prior: vi.fn(), save: vi.fn(),
}));
vi.mock("@/lib/db/prisma", () => ({ prisma: { systemSetting: { findUnique: f.prior } } }));
vi.mock("@/lib/payments/sandbox-acceptance.service", () => ({
  resolveCurrentServerReleaseSha: () => f.release,
  settleSandboxGatewayVerification: f.lookup,
}));
vi.mock("@/lib/production-readiness/evidence", () => ({
  acceptanceStorageKey: () => "payment-key", parseAcceptanceRecord: (value: unknown) => value,
  recordAcceptanceEvidence: f.save,
}));

function verifiedResult() {
  return { reference: f.reference, releaseSha: f.release, status: "SUCCEEDED", providerDomain: "test", currency: "ZAR", amount: "10.00", ledgerJournalId: "journal", resultDigest: "d".repeat(64), verifiedAt: new Date(Date.now() - 60_000).toISOString() };
}

describe("one-click isolated Paystack evidence draft", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    f.lookup.mockResolvedValue(verifiedResult());
    f.prior.mockResolvedValue(null);
    f.save.mockResolvedValue({ status: "DRAFT" });
  });
  it("derives exact evidence from the operator's own verified test; only saves a draft", async () => {
    const result = verifiedResult();
    f.lookup.mockResolvedValue(result);
    await expect(prefillSandboxAcceptanceDraft("operator", f.reference)).resolves.toEqual({ record: { status: "DRAFT" }, existing: false });
    expect(f.lookup).toHaveBeenCalledWith(f.reference, { actorId: "operator", refresh: false });
    expect(f.save).toHaveBeenCalledWith("operator", { expectedVersion: 0, evidence: expect.objectContaining({ kind: "SANDBOX", key: "payment_integration_acceptance", releaseSha: f.release, observedAt: result.verifiedAt, paymentReference: f.reference, amount: "10.00", currency: "ZAR" }) });
  });
  it.each([{ status: "PENDING" }, { providerDomain: "live" }, { releaseSha: "c".repeat(40) }, { resultDigest: null }, { ledgerJournalId: null }])("rejects unusable server result %j", async override => {
    f.lookup.mockResolvedValue({ ...verifiedResult(), ...override });
    await expect(prefillSandboxAcceptanceDraft("operator", f.reference)).rejects.toMatchObject({ code: "SANDBOX_PAYMENT_EVIDENCE_INVALID" });
    expect(f.save).not.toHaveBeenCalled();
  });
  it("rejects missing or foreign operator result", async () => {
    f.lookup.mockResolvedValue(null);
    await expect(prefillSandboxAcceptanceDraft("operator", f.reference)).rejects.toMatchObject({ code: "SANDBOX_PAYMENT_EVIDENCE_INVALID" });
    expect(f.save).not.toHaveBeenCalled();
  });
  it("does not renew expired evidence by reopening an old verified payment", async () => {
    f.lookup.mockResolvedValue({ ...verifiedResult(), verifiedAt: new Date(Date.now() - 15 * 86_400_000).toISOString() });
    await expect(prefillSandboxAcceptanceDraft("operator", f.reference)).rejects.toMatchObject({ code: "EVIDENCE_EXPIRED" });
    expect(f.save).not.toHaveBeenCalled();
  });
  it.each(["APPROVED", "DRAFT"])("preserves a current independently governed %s record", async status => {
    const prior = { status, version: 7, verificationMode: "SERVER_VERIFIED", evidence: { releaseSha: f.release, expiresAt: new Date(Date.now() + 60_000).toISOString() } };
    f.prior.mockResolvedValue({ value: prior });
    await expect(prefillSandboxAcceptanceDraft("operator", f.reference)).resolves.toEqual({ record: prior, existing: true });
    expect(f.save).not.toHaveBeenCalled();
  });
  it("uses the old record version when replacing stale evidence", async () => {
    f.prior.mockResolvedValue({ value: { status: "APPROVED", version: 7, verificationMode: "SERVER_VERIFIED", evidence: { releaseSha: "c".repeat(40), expiresAt: new Date(Date.now() + 60_000).toISOString() } } });
    await prefillSandboxAcceptanceDraft("operator", f.reference);
    expect(f.save).toHaveBeenCalledWith("operator", expect.objectContaining({ expectedVersion: 7 }));
  });
});
