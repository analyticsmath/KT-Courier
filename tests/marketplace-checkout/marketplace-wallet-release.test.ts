import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ release: vi.fn() }));
vi.mock("@/lib/services/wallet-spending.service", () => ({
  releaseWalletSpendWithinTransaction: mocks.release,
}));

import { releaseMarketplaceWalletReservationInTx } from "@/lib/services/marketplace-wallet-release.service";

const meta = { walletSplit: true, walletAmount: "20.00", walletOwnerId: "customer", walletOwnerType: "CUSTOMER", walletReserveOperationId: "prepare", walletReserveJournalId: "reserve" };
const payment = { id: "payment", publicReference: "PAY-1", userId: "customer", status: "FAILED", creationIdempotencyKey: "prepare", metadata: meta, attempts: [{ status: "FAILED" }] };
const checkout = { id: "checkout", customerUserId: "customer", publicReference: "mck_aBc123", payment };
const evidence = { category: "WALLET_SPEND_RESERVATION", ownerType: "CUSTOMER", ownerId: "customer", subjectType: "MARKETPLACE_CHECKOUT", subjectId: "checkout", subjectReference: "mck_aBc123", amount: "20.00" };
const account = (purpose: string) => ({ purpose, category: "LIABILITY", currency: "ZAR", wallet: { ownerType: "CUSTOMER", ownerId: "customer", isQaIsolated: false } });
const entries = (isRelease: boolean) => [{ direction: "DEBIT", amount: new Prisma.Decimal(20), account: account(isRelease ? "HELD" : "CUSTOMER_WALLET_AVAILABLE") }, { direction: "CREDIT", amount: new Prisma.Decimal(20), account: account(isRelease ? "CUSTOMER_WALLET_AVAILABLE" : "HELD") }];
const reserve = { entries: entries(false), reversalOfJournalId: null, reversalJournal: null, id: "reserve", idempotencyKey: "wallet-reserve:prepare", sourceReference: "WALLET_RESERVE:MCK_ABC123", currency: "ZAR", type: "ACCOUNT_TRANSFER", totalDebits: new Prisma.Decimal(20), totalCredits: new Prisma.Decimal(20), metadata: evidence };
const release = { ...reserve, entries: entries(true), id: "released", sourceReference: "WALLET_RELEASE:MCK_ABC123", idempotencyKey: "wallet-release:legacy-cancel", metadata: { ...evidence, category: "WALLET_SPEND_RELEASE" } };
const findCheckout = vi.fn(), findJournal = vi.fn(), updatePayment = vi.fn();
const tx = { marketplaceCheckout: { findUnique: findCheckout }, ledgerJournal: { findUnique: findJournal }, payment: { update: updatePayment } } as unknown as Prisma.TransactionClient;

describe("marketplace cancellation wallet authority", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findCheckout.mockResolvedValue(checkout);
    findJournal.mockImplementation(async ({ where }) => where.id === "reserve" ? reserve : null);
    mocks.release.mockResolvedValue({ journalId: "released" });
  });
  it("restores funds using the original payment operation and canonical customer and records the receipt", async () => {
    await releaseMarketplaceWalletReservationInTx(tx, "checkout", "CHECKOUT_CANCELLED");
    expect(mocks.release).toHaveBeenCalledWith(tx, expect.objectContaining({ amount: "20.00", owner: { ownerId: "customer", ownerType: "CUSTOMER" }, operationId: "prepare", subject: { subjectType: "MARKETPLACE_CHECKOUT", subjectId: "checkout", subjectReference: "mck_aBc123" } }));
    expect(updatePayment).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "payment" }, data: expect.objectContaining({ metadata: expect.objectContaining({ walletReservationReleased: true, walletReleaseJournalId: "released" }) }) }));
  });
  it("recognizes a previous valid legacy release without debiting again", async () => {
    findJournal.mockImplementation(async ({ where }) => where.id ? reserve : where.sourceReference ? release : null);
    await releaseMarketplaceWalletReservationInTx(tx, "checkout", "ADMIN_RECONCILIATION");
    expect(mocks.release).not.toHaveBeenCalled();
    expect(findJournal).toHaveBeenCalledWith(expect.objectContaining({ where: { sourceReference: "WALLET_RELEASE:MCK_ABC123" } }));
    expect(updatePayment).toHaveBeenCalledOnce();
  });
  it.each(["SUCCEEDED", "UNKNOWN", "REQUESTING", "PENDING"])("refuses a %s provider attempt even if the payment row says failed", async status => {
    findCheckout.mockResolvedValue({ ...checkout, payment: { ...payment, attempts: [{ status }] } });
    await expect(releaseMarketplaceWalletReservationInTx(tx, "checkout", "CHECKOUT_EXPIRED")).rejects.toMatchObject({ code: "CHECKOUT_REVIEW_REQUIRED" });
    expect(mocks.release).not.toHaveBeenCalled();
  });
  it("rejects a mismatched customer before accessing the journal", async () => {
    findCheckout.mockResolvedValue({ ...checkout, payment: { ...payment, metadata: { ...meta, walletOwnerId: "other" } } });
    await expect(releaseMarketplaceWalletReservationInTx(tx, "checkout", "CHECKOUT_CANCELLED")).rejects.toMatchObject({ code: "CHECKOUT_REVIEW_REQUIRED" });
    expect(findJournal).not.toHaveBeenCalled();
  });
  it("rejects a previous consumption and mismatched global release key", async () => {
    findJournal.mockImplementation(async ({ where }) => where.id ? reserve : where.idempotencyKey?.startsWith("wallet-consume:") ? { id: "consumed" } : null);
    await expect(releaseMarketplaceWalletReservationInTx(tx, "checkout", "CHECKOUT_CANCELLED")).rejects.toMatchObject({ code: "CHECKOUT_REVIEW_REQUIRED" });
    findJournal.mockImplementation(async ({ where }) => where.id ? reserve : where.idempotencyKey === "wallet-release:prepare" ? { id: "other-release" } : null);
    await expect(releaseMarketplaceWalletReservationInTx(tx, "checkout", "CHECKOUT_CANCELLED")).rejects.toMatchObject({ code: "CHECKOUT_REVIEW_REQUIRED" });
    expect(mocks.release).not.toHaveBeenCalled();
  });
  it("rejects wrong journal amount rather than taking another reservation's pooled funds", async () => {
    findJournal.mockResolvedValue({ ...reserve, totalDebits: new Prisma.Decimal(21) });
    await expect(releaseMarketplaceWalletReservationInTx(tx, "checkout", "CHECKOUT_CANCELLED")).rejects.toMatchObject({ code: "CHECKOUT_REVIEW_REQUIRED" });
    expect(mocks.release).not.toHaveBeenCalled();
  });
  it("rejects a reversed journal or a wallet belonging to someone else", async () => {
    findJournal.mockResolvedValue({ ...reserve, reversalJournal: { id: "reversal" } });
    await expect(releaseMarketplaceWalletReservationInTx(tx, "checkout", "CHECKOUT_CANCELLED")).rejects.toMatchObject({ code: "CHECKOUT_REVIEW_REQUIRED" });
    const wrong = entries(false);
    wrong[0].account.wallet.ownerId = "other";
    findJournal.mockResolvedValue({ ...reserve, entries: wrong });
    await expect(releaseMarketplaceWalletReservationInTx(tx, "checkout", "CHECKOUT_CANCELLED")).rejects.toMatchObject({ code: "CHECKOUT_REVIEW_REQUIRED" });
    expect(mocks.release).not.toHaveBeenCalled();
  });
  it("does nothing when a checkout has no payment or the payment was provider-only", async () => {
    findCheckout.mockResolvedValue({ ...checkout, payment: null });
    await releaseMarketplaceWalletReservationInTx(tx, "checkout", "CHECKOUT_EXPIRED");
    findCheckout.mockResolvedValue({ ...checkout, payment: { ...payment, metadata: {} } });
    await releaseMarketplaceWalletReservationInTx(tx, "checkout", "CHECKOUT_EXPIRED");
    expect(findJournal).not.toHaveBeenCalled();
    expect(updatePayment).not.toHaveBeenCalled();
  });
});
