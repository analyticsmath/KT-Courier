import { beforeEach, describe, expect, it, vi } from "vitest";

const mock = vi.hoisted(() => {
  const read = vi.fn();
  const update = vi.fn();
  const create = vi.fn();
  const prior = vi.fn();
  const audit = vi.fn();
  const user = vi.fn();
  const intent = vi.fn();
  const emit = vi.fn();
  const tx = {
    user: { findUnique: user },
    customerLoyaltyAccount: { findUnique: read, create, update },
    adminActivityLog: { findFirst: prior, create: audit },
  };
  return { read, update, create, prior, audit, user, intent, emit, tx };
});
vi.mock("@/lib/db/prisma", () => ({
  prisma: { $transaction: (fn: (tx: typeof mock.tx) => unknown) => fn(mock.tx) },
}));
vi.mock("@/lib/notifications/admin-alert-dispatch.service", () => ({
  recordAdminAlertIntentInTx: mock.intent,
  emitAdminAlertNonBlocking: mock.emit,
}));
import { adjustCustomerLoyaltyPoints } from "@/lib/rewards/customer-loyalty-admin.service";

const command = { customerUserId: "customer-a", actorUserId: "admin-a",
  deltaPoints: 50n, reason: "Customer reward", operationId: "96361af2-582b-4ccb-89ed-22891f972420" };

describe("Admin loyalty adjustment recoverable operation receipt", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mock.user.mockResolvedValue({ id: "customer-a", role: "CUSTOMER", status: "ACTIVE" });
    mock.prior.mockResolvedValue(null);
    mock.read.mockResolvedValue({ availablePoints: 100n, debtPoints: 0n, lifetimeEarnedPoints: 100n, lifetimeReversedPoints: 0n, version: 1 });
    mock.update.mockResolvedValue({ availablePoints: 150n, debtPoints: 0n, lifetimeEarnedPoints: 150n, lifetimeReversedPoints: 0n, version: 2 });
  });
  it("returns the original audited balance without applying a replay twice", async () => {
    const first = await adjustCustomerLoyaltyPoints(command);
    const meta = mock.audit.mock.calls[0][0].data.metadata;
    mock.prior.mockResolvedValue({ metadata: meta });
    const replay = await adjustCustomerLoyaltyPoints(command);
    expect(first).toMatchObject({ availablePoints: "150", replayed: false });
    expect(replay).toMatchObject({ availablePoints: "150", version: 2, replayed: true });
    expect(mock.update).toHaveBeenCalledTimes(1);
    expect(mock.audit).toHaveBeenCalledTimes(1);
    expect(mock.intent).toHaveBeenCalledTimes(1);
    expect(mock.prior).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ actorUserId: "admin-a", entityId: "customer-a", metadata: { path: ["operationId"], equals: command.operationId } }),
    }));
  });
  it("rejects the same operation ID with different points", async () => {
    await adjustCustomerLoyaltyPoints(command);
    mock.prior.mockResolvedValue({ metadata: mock.audit.mock.calls[0][0].data.metadata });
    await expect(adjustCustomerLoyaltyPoints({ ...command, deltaPoints: 51n })).rejects.toThrow("LOYALTY_OPERATION_CONFLICT");
    expect(mock.update).toHaveBeenCalledTimes(1);
  });
  it("rejects inactive or non-customer targets before mutating the ledger", async () => {
    mock.user.mockResolvedValue({ id: "customer-a", role: "STORE", status: "ACTIVE" });
    await expect(adjustCustomerLoyaltyPoints(command)).rejects.toThrow(/active customer/i);
    expect(mock.update).not.toHaveBeenCalled();
  });
});
