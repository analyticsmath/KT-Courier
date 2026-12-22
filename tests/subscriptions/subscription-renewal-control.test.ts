import { describe, expect, it, vi } from "vitest";
import type { prisma } from "@/lib/db/prisma";
import { sealSubscriptionAuthorization, subscriptionAuthorizationFingerprint } from "@/lib/subscriptions/providers/paystack-authorization-vault";
import { setSubscriptionRenewalState } from "@/lib/subscriptions/subscription-renewal-control.service";

const next = new Date("2099-02-01T00:00:00.000Z");
const request = { contractReference: "sub-owned", actorUserId: "owner", subjectType: "CUSTOMER", action: "PAUSE", operationId: "pause-op", expectedVersion: 4, acknowledged: true } as const;
function fixture(status: "ACTIVE" | "PAUSED" = "ACTIVE") {
  const token = { kind: "AUTHORIZED", email: "payer@example.test", environment: "SANDBOX", authorizationCode: "AUTH_123", signature: "SIG_123" } as const;
  const contract = { id: "contract", publicReference: "sub-owned", subjectType: "CUSTOMER", payerUserId: "owner", customerUserId: "owner", storeId: null, version: 4, status, contractTermType: "ROLLING_MONTH_TO_MONTH", cancellationScheduledAt: null, commercialFingerprint: "approved-plan", currentPeriodEnd: next, paidThroughAt: next, paymentAuthority: { id: "authority", publicReference: "auth-ref", provider: "PAYSTACK", mode: "PLATFORM_SCHEDULED_TOKEN", status, authorisedAt: new Date(), providerTokenReferenceEncrypted: sealSubscriptionAuthorization("auth-ref", token, { NOTIFICATION_SECURITY_PAYLOAD_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64") }), providerTokenFingerprint: subscriptionAuthorizationFingerprint("auth-ref", token) } };
  const tx = {
    $queryRaw: vi.fn(),
    subscriptionContract: { findUnique: vi.fn().mockResolvedValue(contract), update: vi.fn() },
    subscriptionPaymentAuthority: { update: vi.fn() },
    subscriptionContractChange: { create: vi.fn() },
    subscriptionContractStatusHistory: { create: vi.fn() },
    subscriptionOperationReceipt: { findUnique: vi.fn().mockResolvedValue(null), create: vi.fn() },
    subscriptionBillingCycle: { findMany: vi.fn().mockResolvedValue([{ periodStart: next, billingDate: next, status: "SCHEDULED", invoice: { status: "ISSUED", payment: null }, renewalJob: { status: "PENDING", attemptCount: 0 } }]) },
    store: { findUnique: vi.fn().mockResolvedValue({ ownerUserId: "owner" }) },
    userPermission: { findFirst: vi.fn().mockResolvedValue(null) },
    subscriptionStoreBillingAuthority: { findFirst: vi.fn().mockResolvedValue(null) },
  };
  return { contract, tx, db: { $transaction: (run: (t: typeof tx) => unknown) => run(tx) } as unknown as typeof prisma };
}

describe("renewal controls (transactional repository unit tests)", () => {
  it("pauses future renewal without altering paid period, invoice or ledger even when sales are locked", async () => {
    const { tx, db } = fixture();
    const ready = vi.fn().mockResolvedValue(false);
    expect(await setSubscriptionRenewalState(request, db, ready)).toMatchObject({ outcome: "APPLIED", evidence: { status: "PAUSED", version: 5, paidThroughAt: next.toISOString() } });
    expect(ready).not.toHaveBeenCalled();
    expect(tx.subscriptionContract.update).toHaveBeenCalledWith({ where: { id: "contract" }, data: { status: "PAUSED", version: { increment: 1 } } });
    expect(tx.subscriptionPaymentAuthority.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: "PAUSED", pausedAt: expect.any(Date), version: { increment: 1 } } }));
    expect(tx.subscriptionContractChange.create).toHaveBeenCalledOnce();
    const receipt = tx.subscriptionOperationReceipt.create.mock.calls[0][0].data;
    tx.subscriptionOperationReceipt.findUnique.mockResolvedValue(receipt);
    expect(await setSubscriptionRenewalState(request, db, ready)).toMatchObject({ outcome: "REPLAY", evidence: { status: "PAUSED", version: 5 } });
    expect(tx.subscriptionContract.update).toHaveBeenCalledOnce();
    await expect(setSubscriptionRenewalState({ ...request, expectedVersion: 5 }, db, ready)).rejects.toMatchObject({ code: "SUBSCRIPTION_CONTRACT_CONFLICT" });
  });
  it("does not permit another actor or a store actor without the exact authority", async () => {
    const { tx, db, contract } = fixture();
    await expect(setSubscriptionRenewalState({ ...request, actorUserId: "other" }, db)).rejects.toMatchObject({ code: "SUBSCRIPTION_ACCESS_DENIED" });
    tx.subscriptionContract.findUnique.mockResolvedValue({ ...contract, subjectType: "STORE", customerUserId: null, storeId: "store" });
    tx.userPermission.findFirst.mockResolvedValue({ effect: "DENY" });
    await expect(setSubscriptionRenewalState({ ...request, subjectType: "STORE" }, db)).rejects.toMatchObject({ code: "SUBSCRIPTION_ACCESS_DENIED" });
    expect(tx.subscriptionContract.update).not.toHaveBeenCalled();
  });
  it("fences a prepared or due next invoice, expired paid period and stale version", async () => {
    const { tx, db, contract } = fixture();
    await expect(setSubscriptionRenewalState({ ...request, expectedVersion: 3 }, db)).rejects.toMatchObject({ code: "SUBSCRIPTION_CONTRACT_CONFLICT" });
    tx.subscriptionBillingCycle.findMany.mockResolvedValue([{ periodStart: next, billingDate: next, status: "SCHEDULED", invoice: { status: "ISSUED", payment: { id: "payment" } }, renewalJob: null }]);
    await expect(setSubscriptionRenewalState(request, db)).rejects.toMatchObject({ code: "SUBSCRIPTION_CONTRACT_CONFLICT" });
    tx.subscriptionContract.findUnique.mockResolvedValue({ ...contract, currentPeriodEnd: new Date(0), paidThroughAt: new Date(0) });
    await expect(setSubscriptionRenewalState(request, db)).rejects.toMatchObject({ code: "SUBSCRIPTION_CONTRACT_CONFLICT" });
    expect(tx.subscriptionContract.update).not.toHaveBeenCalled();
  });
  it("resumes only with current approval, a valid stored recurring token and a future unprepared cycle", async () => {
    const { tx, db, contract } = fixture("PAUSED");
    const resume = { ...request, action: "RESUME", operationId: "resume-op" } as const;
    await expect(setSubscriptionRenewalState(resume, db, async () => false)).rejects.toMatchObject({ code: "CONSOLIDATED_VALIDATION_NOT_APPROVED" });
    vi.stubEnv("NOTIFICATION_SECURITY_PAYLOAD_ENCRYPTION_KEY", Buffer.alloc(32, 1).toString("base64"));
    try {
      tx.subscriptionContract.findUnique.mockResolvedValue({ ...contract, paymentAuthority: { ...contract.paymentAuthority, providerTokenFingerprint: "wrong" } });
      await expect(setSubscriptionRenewalState(resume, db, async () => true)).rejects.toMatchObject({ code: "SUBSCRIPTION_CONTRACT_CONFLICT" });
      expect(tx.subscriptionContract.update).not.toHaveBeenCalled();
      tx.subscriptionContract.findUnique.mockResolvedValue(contract);
      expect(await setSubscriptionRenewalState(resume, db, async () => true)).toMatchObject({ outcome: "APPLIED", evidence: { status: "ACTIVE", version: 5 } });
      expect(tx.subscriptionPaymentAuthority.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: "ACTIVE", pausedAt: null, version: { increment: 1 } } }));
    } finally { vi.unstubAllEnvs(); }
  });
});
