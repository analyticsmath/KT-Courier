import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { LedgerMoney } from "@/lib/ledger/money";
import { PARCEL_DIGITAL_EXCLUDED_CAPABILITIES } from "@/services/release-authority/src/launch-profiles.mjs";
import { GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY } from "@/lib/governance/commercial-scope";
import { createOrder } from "@/lib/services/orders.service";
import { spendWalletForParcelOrderWithinTransaction } from "@/lib/services/wallet-spending.service";

const { resolveSubject } = vi.hoisted(() => ({ resolveSubject: vi.fn() }));
vi.mock("@/lib/db/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/services/payment-subject.service", () => ({ resolveOrderPaymentSubject: resolveSubject }));

const payer = { id: "scope-customer", email: "scope@example.test", name: "Scope customer", role: "CUSTOMER", status: "ACTIVE" };
const parcel = { id: "scope-order", orderNumber: "KT-SCOPE", customerId: payer.id, storeId: null, cashOnDelivery: null, isQaAcceptance: false };
function transaction() {
  return {
    $queryRaw: vi.fn(async () => []),
    $executeRaw: vi.fn(async () => 1),
    systemSetting: { findUnique: vi.fn(async ({ where }: { where: { key: string } }) =>
      where.key === GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY ? { value: {
        status: "APPROVED", mode: "PARCEL_DIGITAL_V1", version: 3,
        excludedCapabilities: [...PARCEL_DIGITAL_EXCLUDED_CAPABILITIES],
        requestedByUserId: "maker", approvedByUserId: "checker",
        requestedAt: "2026-12-01T10:00:00.000Z", approvedAt: "2026-12-01T11:00:00.000Z",
        reason: "Reviewed parcel card and wallet scope", approvalNote: "Independent review",
        revokedByUserId: null, revokedAt: null,
      } } : null) },
    order: {
      findUnique: vi.fn(async () => parcel), findUniqueOrThrow: vi.fn(async () => parcel),
      create: vi.fn(), update: vi.fn(), updateMany: vi.fn(),
    },
    address: { create: vi.fn() },
    payment: { findUnique: vi.fn(async () => null), create: vi.fn() },
    wallet: { findUnique: vi.fn(async () => ({
      id: "wallet-scope", status: "ACTIVE",
      accounts: [{ id: "available-scope", status: "ACTIVE", allowNegative: false, currentBalance: new Prisma.Decimal("100.00") }],
    })) },
    ledgerJournal: { create: vi.fn() },
    ledgerAccount: { updateMany: vi.fn() },
    ledgerEntry: { createMany: vi.fn() },
  };
}
beforeEach(() => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("KT_DATABASE_CLASSIFICATION", "production");
  vi.stubEnv("KT_RUNTIME_ENV", "");
  vi.stubEnv("KT_STAGING_DEMO_ENABLED", "false");
  vi.stubEnv("KT_COMMERCIAL_LAUNCH_PROFILE", "PARCEL_DIGITAL_V1");
  resolveSubject.mockReset().mockResolvedValue({
    subjectType: "ORDER", subjectId: parcel.id, payerUserId: payer.id,
    storeId: null, walletOwnerType: "CUSTOMER", walletOwnerId: payer.id,
    currency: "ZAR", amount: LedgerMoney.parse("12.50"),
  });
});

describe("scope changes between public authorization and transaction admission", () => {
  it("does not create an order when the signed v2 grant races an approved v3 scope", async () => {
    const tx = transaction();
    await expect(createOrder(payer as never, {
      deliveryType: "PARCEL_DOCUMENT", paymentMethod: "DIGITAL_ONLY", pricingQuoteId: "scope-quote",
      pickupAddress: { line1: "1 Example Road", city: "Johannesburg" },
      dropoffAddress: { line1: "2 Example Road", city: "Pretoria" },
    } as never, false, tx as never, undefined, undefined, { launchScopeVersion: 2 }))
      .rejects.toMatchObject({ code: "RELEASE_AUTHORIZATION_SCOPE_MISMATCH" });
    expect(tx.order.create).not.toHaveBeenCalled();
    expect(tx.address.create).not.toHaveBeenCalled();
  });

  it.each([undefined, 2])("does not debit/reserve wallet funds without the current signed version (%s)", async version => {
    const tx = transaction();
    await expect(spendWalletForParcelOrderWithinTransaction(tx as never, {
      payer, orderId: parcel.id, idempotencyKey: "wallet:scope:race", walletAmount: "12.50",
      admission: { launchScopeVersion: version },
    })).rejects.toMatchObject({ code: "PAYMENT_PROVIDER_PRODUCTION_NOT_READY", message: "RELEASE_AUTHORIZATION_SCOPE_MISMATCH" });
    expect(tx.payment.create).not.toHaveBeenCalled();
    expect(tx.ledgerJournal.create).not.toHaveBeenCalled();
    expect(tx.ledgerAccount.updateMany).not.toHaveBeenCalled();
    expect(tx.ledgerEntry.createMany).not.toHaveBeenCalled();
    expect(tx.order.update).not.toHaveBeenCalled();
  });
});
