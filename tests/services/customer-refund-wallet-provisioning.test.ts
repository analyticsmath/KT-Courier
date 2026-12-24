import { describe, expect, it, vi } from "vitest";
import { ensureCustomerRefundWallet } from "@/lib/services/customer-wallet.service";

const calls = vi.hoisted(() => ({ pending: 0, peak: 0, purposes: [] as string[] }));
vi.mock("@/lib/db/prisma", () => ({
  prisma: { user: { findFirst: async () => ({ id: "customer" }) } },
}));
vi.mock("@/lib/services/wallet-statement.service", () => ({ readWalletStatementInTx: vi.fn() }));
vi.mock("@/lib/services/wallet-account.service", () => ({
  ensureWalletForOwner: async () => ({ id: "wallet" }),
  ensureLedgerAccount: async (input: { purpose: string; walletId: string }) => {
    calls.purposes.push(input.purpose);
    calls.pending += 1;
    calls.peak = Math.max(calls.peak, calls.pending);
    await Promise.resolve();
    calls.pending -= 1;
    return input;
  },
  ensureLedgerAccountInTx: vi.fn(),
  ensureWalletForOwnerInTx: vi.fn(),
}));

describe("first refund wallet provisioning", () => {
  it("opens one ledger account at a time and preserves the three distinct balances", async () => {
    const result = await ensureCustomerRefundWallet("customer");
    expect(calls.peak).toBe(1);
    expect(calls.purposes).toEqual(["CUSTOMER_WALLET_AVAILABLE", "HELD", "CUSTOMER_REFUND_HELD"]);
    expect(result).toMatchObject({
      wallet: { id: "wallet" },
      available: { walletId: "wallet", purpose: "CUSTOMER_WALLET_AVAILABLE" },
      reserved: { walletId: "wallet", purpose: "HELD" },
      refundHeld: { walletId: "wallet", purpose: "CUSTOMER_REFUND_HELD" },
    });
  });
});
