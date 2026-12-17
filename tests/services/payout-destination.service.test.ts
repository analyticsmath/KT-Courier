import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const tx = {
    $executeRaw: vi.fn(),
    adminActivityLog: { findFirst: vi.fn(), create: vi.fn() },
    wallet: { findUnique: vi.fn() },
    payoutDestination: { create: vi.fn(), findUnique: vi.fn(), update: vi.fn() },
  };
  return {
    tx,
    prisma: {
      $transaction: vi.fn(),
      payoutDestination: { findUnique: vi.fn() },
    },
  };
});

vi.mock("@/lib/db/prisma", () => ({ prisma: mocks.prisma }));

import { registerPayoutDestination, transitionPayoutDestination } from "@/lib/services/payout-destination.service";

describe("payout destination service", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.tx.adminActivityLog.findFirst.mockResolvedValue(null);
    mocks.prisma.$transaction.mockImplementation(async (callback: (tx: typeof mocks.tx) => unknown) => callback(mocks.tx));
  });

  it("covers masked opaque registration and lifecycle transitions", async () => {
    mocks.tx.wallet.findUnique.mockResolvedValue({ id: "wallet-1", status: "ACTIVE" });
    mocks.tx.payoutDestination.create.mockResolvedValue({
      id: "pd-1",
      publicReference: "PD-12345",
      walletId: "wallet-1",
      ownerType: "STORE",
      ownerId: "store-1",
      maskedLabel: "Standard Bank ****1234",
      status: "PENDING_REVIEW",
    });

    const registered = await registerPayoutDestination({
      actorUserId: "user-1",
      ownerType: "STORE",
      ownerId: "store-1",
      externalReference: "manual-finance:sb-acc-1",
      maskedLabel: "Standard Bank ****1234",
      accountLast4: "1234",
    });

    expect(registered.status).toBe("PENDING_REVIEW");
    expect(mocks.tx.adminActivityLog.create).toHaveBeenCalledWith({ data: expect.objectContaining({ actorUserId: "user-1", action: "CREATE", entityId: "pd-1", metadata: expect.objectContaining({ command: "CREATE" }) }) });
    expect(mocks.tx.payoutDestination.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        maskedLabel: "Standard Bank ****1234",
        accountLast4: "1234",
        status: "PENDING_REVIEW",
      }),
    });
  });

  it("handles lifecycle transitions (ACTIVATE, SUSPEND, REVOKE)", async () => {
    const existing = {
      id: "pd-1",
      publicReference: "PD-12345",
      status: "PENDING_REVIEW",
    };
    mocks.tx.payoutDestination.findUnique.mockResolvedValue(existing);
    mocks.tx.payoutDestination.update.mockResolvedValue({ ...existing, status: "ACTIVE" });

    const activated = await transitionPayoutDestination({
      actorUserId: "admin-1",
      publicReference: "PD-12345",
      action: "ACTIVATE",
    });

    expect(activated.status).toBe("ACTIVE");
    expect(mocks.tx.payoutDestination.update).toHaveBeenCalledWith({
      where: { id: "pd-1" },
      data: expect.objectContaining({
        status: "ACTIVE",
        verifiedByUserId: "admin-1",
      }),
    });
  });

  it("does not reactivate a suspended destination on a delayed replay of an earlier activation", async () => {
    const command = { actorUserId: "admin-1", operationId: "activate-operation-1", publicReference: "PD-12345", action: "ACTIVATE" as const };
    const initial = { id: "pd-1", status: "PENDING_REVIEW", publicReference: "PD-12345" };
    mocks.tx.payoutDestination.findUnique.mockResolvedValue(initial);
    mocks.tx.payoutDestination.update.mockResolvedValue({ ...initial, status: "ACTIVE" });
    await transitionPayoutDestination(command);
    const receipt = mocks.tx.adminActivityLog.create.mock.calls[0][0].data;
    expect(receipt.metadata).toMatchObject({ operationId: command.operationId, command: "ACTIVATE", previousStatus: "PENDING_REVIEW" });
    mocks.tx.adminActivityLog.findFirst.mockResolvedValue(receipt);
    mocks.tx.payoutDestination.findUnique.mockResolvedValue({ ...initial, status: "SUSPENDED" });
    mocks.tx.payoutDestination.update.mockClear();
    expect(await transitionPayoutDestination(command)).toMatchObject({ status: "SUSPENDED" });
    expect(mocks.tx.payoutDestination.update).not.toHaveBeenCalled();
    await expect(transitionPayoutDestination({ ...command, action: "REVOKE" })).rejects.toMatchObject({ code: "WITHDRAWAL_DESTINATION_INVALID" });
  });

  it("does not overwrite an existing approval when activation is repeated with a new operation ID", async () => {
    const row = { id: "pd-1", status: "ACTIVE", publicReference: "PD-12345", verifiedByUserId: "original-reviewer" };
    mocks.tx.payoutDestination.findUnique.mockResolvedValue(row);
    expect(await transitionPayoutDestination({ actorUserId: "admin-2", publicReference: row.publicReference, action: "ACTIVATE" })).toBe(row);
    expect(mocks.tx.payoutDestination.update).not.toHaveBeenCalled();
    expect(mocks.tx.adminActivityLog.create).toHaveBeenCalledOnce();
  });

  it("rejects invalid owner or non-opaque external references", async () => {
    await expect(
      registerPayoutDestination({
        actorUserId: "user-1",
        ownerType: "CUSTOMER",
        ownerId: "cust-1",
        externalReference: "manual-finance:sb-1",
        maskedLabel: "Bank ****1234",
      })
    ).rejects.toMatchObject({ code: "WITHDRAWAL_DESTINATION_INVALID" });

    await expect(
      registerPayoutDestination({
        actorUserId: "user-1",
        ownerType: "STORE",
        ownerId: "store-1",
        externalReference: "invalid-reference",
        maskedLabel: "Bank ****1234",
      })
    ).rejects.toMatchObject({ code: "WITHDRAWAL_DESTINATION_INVALID" });
  });
});
