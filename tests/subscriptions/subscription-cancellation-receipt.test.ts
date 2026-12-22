import { describe, expect, it, vi } from "vitest";
import { createPrismaSubscriptionCancellationRepository } from "@/lib/subscriptions/prisma-subscription-lifecycle.repository";

const request = { contractReference: "subcon_owned", payerUserId: "payer", storePayerAuthorised: false, operationId: "cancel-123", legalPolicyVersion: "v1" };
const effectiveAt = new Date("2027-01-22T10:00:00.000Z");
const contract = { id: "contract", publicReference: request.contractReference, payerUserId: "payer", storeId: null, status: "ACTIVE", currentPeriodEnd: effectiveAt, contractTermType: "ROLLING_MONTH_TO_MONTH", paymentAuthority: null };
const history = { toStatus: "CANCELLATION_SCHEDULED", actorUserId: "payer" };
function setup(receipt: unknown = null, prior: unknown = null, notice: unknown = null) {
  const tx = {
    $queryRaw: vi.fn(),
    subscriptionContract: { findUnique: vi.fn().mockResolvedValue(contract), update: vi.fn() },
    subscriptionContractStatusHistory: { findUnique: vi.fn().mockResolvedValue(prior), create: vi.fn() },
    subscriptionOperationReceipt: { findUnique: vi.fn().mockResolvedValue(receipt), create: vi.fn() },
    subscriptionCancellationNotice: { findUnique: vi.fn().mockResolvedValue(notice), create: vi.fn() },
    subscriptionRenewalJob: { updateMany: vi.fn() },
    subscriptionEventIntent: { create: vi.fn() },
  };
  const repository = createPrismaSubscriptionCancellationRepository({ $transaction: (run: (t: typeof tx) => unknown) => run(tx) });
  return { tx, repository };
}

describe("subscription cancellation operation receipt binding (repository unit tests)", () => {
  it("commits exact contract, payer, operation and legal-policy hash", async () => {
    const { tx, repository } = setup();
    const result = await repository.requestRollingCancellation(request);
    expect(result).toMatchObject({ outcome: "SCHEDULED", effectiveAt });
    const data = tx.subscriptionOperationReceipt.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ contractId: contract.id, operationId: request.operationId, operationType: "CANCELLATION_REQUEST", requestHash: expect.stringMatching(/^[a-f0-9]{64}$/), safeEvidence: { effectiveAt: effectiveAt.toISOString() } });
    const retry = setup(data, history);
    expect(await retry.repository.requestRollingCancellation(request)).toMatchObject({ outcome: "REPLAY", effectiveAt });
    expect(retry.tx.subscriptionContract.update).not.toHaveBeenCalled();
    await expect(retry.repository.requestRollingCancellation({ ...request, legalPolicyVersion: "v2" })).rejects.toMatchObject({ code: "SUBSCRIPTION_CONTRACT_CONFLICT" });
  });
  it("rejects a receipt belonging to another contract or another action without any writes", async () => {
    for (const receipt of [{ contractId: "foreign", operationType: "CANCELLATION_REQUEST" }, { contractId: contract.id, operationType: "CANCELLATION_EFFECTIVE" }]) {
      const { tx, repository } = setup(receipt, history);
      await expect(repository.requestRollingCancellation(request)).rejects.toMatchObject({ code: "SUBSCRIPTION_CONTRACT_CONFLICT" });
      expect(tx.subscriptionContract.update).not.toHaveBeenCalled();
      expect(tx.subscriptionCancellationNotice.create).not.toHaveBeenCalled();
    }
  });
  it("replays legacy receipt only with matching owned policy notice", async () => {
    const receipt = { contractId: contract.id, operationType: "CANCELLATION_REQUEST", outcome: "SCHEDULED", requestHash: `CANCELLATION_REQUEST:${request.operationId}`, safeEvidence: { effectiveAt: effectiveAt.toISOString() } };
    const notice = { contractId: contract.id, legalPolicyVersion: request.legalPolicyVersion, safeEvidence: { operationId: request.operationId } };
    const { repository } = setup(receipt, history, notice);
    expect(await repository.requestRollingCancellation(request)).toMatchObject({ outcome: "REPLAY", effectiveAt });
    await expect(repository.requestRollingCancellation({ ...request, legalPolicyVersion: "v2" })).rejects.toMatchObject({ code: "SUBSCRIPTION_CONTRACT_CONFLICT" });
  });
});
