/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import {
  createCashOnDeliveryObligation,
  recordCashCollection,
  reconcileCashCollection,
  adjustCashOnDelivery,
  recordCashCollectionFailure,
} from "@/lib/services/cash-on-delivery.service";
import { prisma } from "@/lib/db/prisma";

vi.mock("@/lib/notifications/courier-cash-publication", () => ({
  recordCourierCashEventInTx: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/db/prisma", () => {
  const mockPrisma: any = {
    $transaction: vi.fn(async (cb: any) => cb(mockPrisma)),
    $queryRaw: vi.fn(async (query: any) => {
      const q = typeof query === "string" ? query : (query?.strings?.join(" ") ?? "");
      if (q.includes("LedgerAccount")) {
        const ids = Array.isArray(query?.values) && query.values.length > 0 ? query.values : ["acc_driver", "acc_held", "acc_cash", "acc_suspense", "acc_adj"];
        return ids.map((id: string) => ({ id }));
      }
      return [{ id: "cod_001" }];
    }),
    user: {
      findUnique: vi.fn(async () => ({ id: "usr_admin", status: "ACTIVE" })),
    },
    driverProfile: {
      findUnique: vi.fn(async () => ({ id: "drv_001", status: "ACTIVE", cashLimitAmount: new Prisma.Decimal("1000.00") })),
    },
    orderAssignment: { findMany: vi.fn(async () => []) },
    order: { findMany: vi.fn() },
    cashOnDeliveryReconciliation: { findUnique: vi.fn(async () => null) },
    cashOnDeliveryEvent: { findUnique: vi.fn(async () => null) },
    cashOnDelivery: {
      findUnique: vi.fn(),
      create: vi.fn(async (args: any) => ({
        id: "cod_001",
        publicReference: "COD-001",
        ...args?.data,
      })),
      update: vi.fn(async (args: any) => ({
        id: args?.where?.id ?? "cod_001",
        ...args?.data,
      })),
    },
    wallet: {
      findUnique: vi.fn(async (args: any) => ({
        id: `wallet_${args?.where?.ownerType_ownerId_currency?.ownerType ?? "owner"}`,
        ownerType: args?.where?.ownerType_ownerId_currency?.ownerType ?? "PLATFORM",
        ownerId: args?.where?.ownerType_ownerId_currency?.ownerId ?? "platform",
        currency: "ZAR",
        status: "ACTIVE",
      })),
      create: vi.fn(),
    },
    ledgerAccount: {
      aggregate: vi.fn(async () => ({ _sum: { currentBalance: new Prisma.Decimal("0.00") } })),
      findUnique: vi.fn(async (args: any) => {
        if (args?.where?.walletId_purpose_currency || args?.where?.code) {
          return null;
        }
        return {
          id: args?.where?.id ?? "acc_mock",
          code: args?.where?.id ?? "ACC_MOCK",
          category: "ASSET",
          currency: "ZAR",
          status: "ACTIVE",
          allowNegative: true,
          currentBalance: new Prisma.Decimal("10000.00"),
          debitTotal: new Prisma.Decimal("0.00"),
          creditTotal: new Prisma.Decimal("10000.00"),
          version: 1,
          wallet: { id: "wallet_platform", ownerType: "PLATFORM", ownerId: "platform", currency: "ZAR", status: "ACTIVE" },
        };
      }),
      findMany: vi.fn(async (args: any) => {
        const ids = args?.where?.id?.in ?? ["acc_1", "acc_2", "acc_3"];
        return ids.map((id: string) => ({
          id,
          category: "ASSET",
          currency: "ZAR",
          status: "ACTIVE",
          allowNegative: true,
          currentBalance: new Prisma.Decimal("10000.00"),
          debitTotal: new Prisma.Decimal("0.00"),
          creditTotal: new Prisma.Decimal("10000.00"),
          version: 1,
          wallet: { id: "wallet_platform", ownerType: "PLATFORM", ownerId: "platform", currency: "ZAR", status: "ACTIVE" },
        }));
      }),
      create: vi.fn(async (args: any) => ({
        id: `acc_${args?.data?.code}`,
        category: args?.data?.category,
        currency: "ZAR",
        status: "ACTIVE",
        allowNegative: true,
        currentBalance: new Prisma.Decimal("10000.00"),
        debitTotal: new Prisma.Decimal("0.00"),
        creditTotal: new Prisma.Decimal("10000.00"),
        version: 1,
        wallet: { id: "wallet_platform", ownerType: "PLATFORM", ownerId: "platform", currency: "ZAR", status: "ACTIVE" },
        ...args?.data,
      })),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    ledgerJournal: {
      findUnique: vi.fn(async (args: any) => {
        if (args?.where?.idempotencyKey) return null;
        return {
          id: args?.where?.id ?? "jnl_cod_001",
          reference: "JNL-COD-001",
          journalType: { code: "GENERAL" },
          currency: "ZAR",
          actorUserId: "usr_admin",
          actorType: "FINANCE_ADMIN",
          idempotencyKey: "idem_key",
          sourceReference: "src_ref",
          correlationId: "corr_id",
          memo: "memo",
          metadata: {},
          policyVersion: 1,
          totalDebits: new Prisma.Decimal("700.00"),
          totalCredits: new Prisma.Decimal("700.00"),
          originalJournal: null,
          reversalJournal: null,
          postedAt: new Date(),
          createdAt: new Date(),
          entries: [],
        };
      }),
      create: vi.fn(async (args: any) => ({
        id: "jnl_cod_001",
        reference: "JNL-COD-001",
        ...args?.data,
      })),
    },
    ledgerEntry: {
      createMany: vi.fn(async () => ({ count: 3 })),
    },
  };
  return { prisma: mockPrisma };
});


const defaultJournalLookup = vi.mocked(prisma.ledgerJournal.findUnique).getMockImplementation()!;
function seedCollectedEvidence(row: { id: string; publicReference: string; collectorDriverId: string; [key: string]: unknown }) {
  const amount = new Prisma.Decimal((row.cashCollected as Prisma.Decimal | undefined) ?? "700");
  const collectionId = `collection-${row.id}`;
  const shortageId = `shortage-${row.id}`;
  const operation = `collection-op-${row.id}`;
  const discrepancy = row.remittanceDiscrepancy as Prisma.Decimal | undefined;
  const collected = {
    ...row, cashObligation: amount, cashCollected: amount, order: { isQaAcceptance: false },
    collectedAt: new Date(), collectionOperationId: operation, collectionJournalId: collectionId,
    ...(discrepancy ? {
      suspenseJournalId: shortageId, cashReconciled: amount.sub(discrepancy), reconciliationStatus: "UNDER_RECONCILIATION",
    } : {}),
  };
  vi.mocked(prisma.cashOnDelivery.findUnique).mockResolvedValue(collected as never);
  const source = `COD:${row.publicReference}:`;
  const collection = {
    id: collectionId, type: "GENERAL", currency: "ZAR", reversalJournal: null, reversalOfJournalId: null,
    sourceReference: `${source}COLLECTION`, idempotencyKey: `cod-collect:${operation}`,
    correlationId: row.publicReference, totalDebits: amount, totalCredits: amount,
    entries: [
      { direction: "DEBIT", lineCode: "DRIVER_CASH_CUSTODY", amount, account: { code: "DRIVER-COD-CASH-DRV001", purpose: "CASH_CLEARING", category: "ASSET", currency: "ZAR", wallet: { ownerType: "DRIVER", ownerId: row.collectorDriverId, isQaIsolated: false } } },
      { direction: "CREDIT", lineCode: "CUSTOMER_FUNDS_HELD", amount, account: { code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY", currency: "ZAR", wallet: { ownerType: "PLATFORM", ownerId: "platform", isQaIsolated: false } } },
    ],
  };
  const suspense = discrepancy && {
    id: shortageId, type: "GENERAL", currency: "ZAR", reversalJournal: null, reversalOfJournalId: null,
    sourceReference: `${source}RECONCILIATION`, correlationId: row.publicReference, totalDebits: amount, totalCredits: amount,
    entries: [
      { accountId: "acc_PLATFORM-CASH-SHORT-OVER-SUSPENSE-ZAR", direction: "DEBIT", lineCode: "COD_SHORTAGE_SUSPENSE", amount: discrepancy },
      { accountId: "acc_DRIVER-COD-CASH-DRV001", direction: "CREDIT", lineCode: "DRIVER_CUSTODY_RELEASED", amount },
      { accountId: "acc_PLATFORM-CASH-CLEARING-ZAR", direction: "DEBIT", lineCode: "PLATFORM_CASH_RECEIVED", amount: amount.sub(discrepancy) },
    ],
  };
  vi.mocked(prisma.ledgerJournal.findUnique).mockImplementation((args) => {
    if (args.where.id === collectionId) return Promise.resolve(collection) as never;
    if (args.where.id === shortageId) return Promise.resolve(suspense) as never;
    return defaultJournalLookup(args);
  });
  return { collection, suspense };
}

describe("Phase 1: Cash On Delivery Reconciliation & Suspense Accounting", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.ledgerJournal.findUnique).mockImplementation(defaultJournalLookup);
    (prisma.cashOnDeliveryEvent.findUnique as any).mockResolvedValue(null);
    (prisma.cashOnDeliveryReconciliation.findUnique as any).mockResolvedValue(null);
  });

  describe("createCashOnDeliveryObligation Boundary", () => {
    it("correctly computes cash obligation for split deposit orders", async () => {
      const result = await createCashOnDeliveryObligation({
        orderId: "ord_split_001",
        policyMode: "DEPOSIT_PLUS_COD",
        authoritativePayable: "1200.00",
        digitalRequired: "400.00",
        digitalPaid: "400.00",
      });

      expect(prisma.cashOnDelivery.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            orderId: "ord_split_001",
            policyMode: "DEPOSIT_PLUS_COD",
            authoritativePayable: new Prisma.Decimal("1200.00"),
            digitalRequired: new Prisma.Decimal("400.00"),
            digitalPaid: new Prisma.Decimal("400.00"),
            cashObligation: new Prisma.Decimal("800.00"),
            status: "PENDING",
          }),
        }),
      );
      expect(result.id).toBe("cod_001");
    });

    it("cannot represent a 100% cash obligation with an online deposit", async () => {
      await expect(createCashOnDeliveryObligation({
        orderId: "ord-invalid-full-cod", policyMode: "FULL_COD",
        authoritativePayable: "205.85", digitalRequired: "20.00",
      })).rejects.toMatchObject({ code: "COD_AMOUNT_MISMATCH" });
      expect(prisma.cashOnDelivery.create).not.toHaveBeenCalled();
    });
    it("rejects overpaid digital requirement or negative cash obligation", async () => {
      await expect(
        createCashOnDeliveryObligation({
          orderId: "ord_invalid",
          policyMode: "DEPOSIT_PLUS_COD",
          authoritativePayable: "500.00",
          digitalRequired: "600.00", // Required exceeds payable!
        }),
      ).rejects.toThrow("COD payment split is invalid.");
    });
  });

  describe("recordCashCollection Boundary", () => {
    it("refuses unready collection before creating any custody account", async () => {
      (prisma.cashOnDelivery.findUnique as any).mockResolvedValue({ id: "cod-pending", status: "PENDING", order: { currentDriverProfileId: null, status: "PENDING" } });
      await expect(recordCashCollection({ orderId: "order-pending", collectorDriverId: "drv_001", actorUserId: "driver-user", amount: "10.00", operationId: "denied-operation" })).rejects.toMatchObject({ code: "COD_COLLECTOR_NOT_AUTHORIZED" });
      expect(prisma.wallet.create).not.toHaveBeenCalled(); expect(prisma.ledgerAccount.create).not.toHaveBeenCalled(); expect(prisma.ledgerJournal.create).not.toHaveBeenCalled();
    });
    it("debits driver custody and credits customer funds held on collection", async () => {
      const mockCod = {
        id: "cod_collect",
        publicReference: "COD-COLL-001",
        orderId: "ord_001",
        status: "READY_FOR_COLLECTION",
        policyMode: "FULL_COD",
        digitalRequired: new Prisma.Decimal(0),
        cashObligation: new Prisma.Decimal("500.00"),
        cashCollected: new Prisma.Decimal("0.00"),
        order: { currentDriverProfileId: "drv_001", status: "IN_TRANSIT" },
      };

      (prisma.cashOnDelivery.findUnique as any).mockResolvedValue(mockCod);
      (prisma.order.findMany as any).mockResolvedValue([{ id: "ord_001", cashOnDelivery: mockCod, payments: [], marketplaceStoreOrderBridge: null }]);

      await recordCashCollection({
        orderId: "ord_001",
        collectorDriverId: "drv_001",
        actorUserId: "usr_admin",
        amount: "500.00",
        operationId: "op-collect-001",
      });

      expect(prisma.ledgerJournal.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            currency: "ZAR",
            type: "GENERAL",
          }),
        }),
      );
      expect(prisma.ledgerAccount.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ purpose: "COD_SHORTAGE_SUSPENSE", code: "PLATFORM-CASH-SHORT-OVER-SUSPENSE-ZAR", allowNegative: false }) }));

      expect(prisma.ledgerEntry.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.arrayContaining([
            expect.objectContaining({
              direction: "DEBIT",
              lineCode: "DRIVER_CASH_CUSTODY",
            }),
            expect.objectContaining({
              direction: "CREDIT",
              lineCode: "CUSTOMER_FUNDS_HELD",
            }),
          ]),
        }),
      );

      expect(prisma.cashOnDelivery.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "cod_collect" },
          data: expect.objectContaining({
            status: "COLLECTED",
            collectorDriverId: "drv_001",
          }),
        }),
      );
    });
  });

  it.each([
    { received: "500.00", partial: false, total: "700.00", discrepancy: "0.00", status: "RECONCILED" },
    { received: "450.00", partial: false, total: "650.00", discrepancy: "50.00", status: "UNDER_RECONCILIATION" },
    { received: "500.00", partial: true, total: "700.00", discrepancy: "0.00", status: "RECONCILED" },
  ])("settles only the remaining R500 after a prior R200 remittance ($received, batch=$partial)", async ({ received, partial, total, discrepancy, status }) => {
    seedCollectedEvidence({
      id: "cod-partial", publicReference: "COD-PARTIAL", orderId: "ord-partial",
      status: "COLLECTED", collectorDriverId: "drv_001",
      cashCollected: new Prisma.Decimal("700"), cashReconciled: new Prisma.Decimal("200"),
      reconciliationJournalId: null, suspenseJournalId: null,
    });
    await reconcileCashCollection({
      orderId: "ord-partial", actorUserId: "usr_admin", receivedAmount: received,
      operationId: "final-partial-remit", allowPartial: partial,
    });
    expect(prisma.ledgerEntry.createMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.arrayContaining([
        expect.objectContaining({ lineCode: "DRIVER_CUSTODY_RELEASED", amount: new Prisma.Decimal("500") }),
        expect.objectContaining({ lineCode: "PLATFORM_CASH_RECEIVED", amount: new Prisma.Decimal(received) }),
      ]),
    }));
    expect(prisma.cashOnDelivery.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        cashReconciled: new Prisma.Decimal(total), status,
        remittanceDiscrepancy: new Prisma.Decimal(discrepancy),
        reconciliations: { create: expect.objectContaining({
          expectedAmount: new Prisma.Decimal("500"), receivedAmount: new Prisma.Decimal(received),
        }) },
      }),
    }));
  });

  describe("reconcileCashCollection Boundary with Shortage Suspense", () => {
    it("posts 3-way split suspense journal on shortage and transitions to UNDER_RECONCILIATION", async () => {
      const mockCod = {
        id: "cod_short",
        publicReference: "COD-SHORT-001",
        orderId: "ord_short",
        status: "COLLECTED",
        collectorDriverId: "drv_001",
        cashCollected: new Prisma.Decimal("700.00"),
        reconciliationJournalId: null,
        suspenseJournalId: null,
      };

      seedCollectedEvidence(mockCod);

      await reconcileCashCollection({
        orderId: "ord_short",
        actorUserId: "usr_admin",
        receivedAmount: "600.00", // 100 shortage!
        operationId: "op-recon-short-001",
        evidenceReference: "DEP-SLIP-777",
      });

      // 3-way balanced journal:
      // DEBIT platform cash: 600
      // DEBIT suspense: 100
      // CREDIT driver custody: 700
      expect(prisma.ledgerEntry.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.arrayContaining([
            expect.objectContaining({
              direction: "DEBIT",
              lineCode: "PLATFORM_CASH_RECEIVED",
            }),
            expect.objectContaining({
              direction: "DEBIT",
              lineCode: "COD_SHORTAGE_SUSPENSE",
            }),
            expect.objectContaining({
              direction: "CREDIT",
              lineCode: "DRIVER_CUSTODY_RELEASED",
            }),
          ]),
        }),
      );

      expect(prisma.cashOnDelivery.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "cod_short" },
          data: expect.objectContaining({
            cashReconciled: new Prisma.Decimal("600.00"),
            remittanceDiscrepancy: new Prisma.Decimal("100.00"),
            status: "UNDER_RECONCILIATION",
            reconciliationStatus: "UNDER_RECONCILIATION",
            suspenseJournalId: "jnl_cod_001",
          }),
        }),
      );
    });
  });

  it.each(["foreign", "reversed"] as const)("refuses remittance against %s collection evidence even if aggregate driver custody exists", async (kind) => {
    const row = { id: "cod-no-receipt", publicReference: "COD-NO-RECEIPT", orderId: "order", status: "COLLECTED", collectorDriverId: "drv_001", cashCollected: new Prisma.Decimal(100) };
    const { collection } = seedCollectedEvidence(row);
    if (kind === "foreign") collection.sourceReference = "COD:FOREIGN:COLLECTION";
    else Object.assign(collection, { reversalJournal: { id: "reversal-1" } });
    await expect(reconcileCashCollection({ orderId: "order", actorUserId: "usr_admin", receivedAmount: "100.00", operationId: "invalid-remit" })).rejects.toMatchObject({ code: "COD_NOT_RECONCILABLE" });
    expect(prisma.ledgerJournal.create).not.toHaveBeenCalled();
    expect(prisma.cashOnDelivery.update).not.toHaveBeenCalled();
  });

  describe("adjustCashOnDelivery Boundary", () => {
    it("refuses adjustment of another COD's suspense journal", async () => {
      const { suspense } = seedCollectedEvidence({ id: "cod-foreign-suspense", publicReference: "COD-FOREIGN-SUSPENSE", orderId: "order", status: "UNDER_RECONCILIATION", collectorDriverId: "drv_001", remittanceDiscrepancy: new Prisma.Decimal(50), adjustmentJournalId: null });
      if (!suspense) throw new Error("Expected suspense fixture");
      suspense.correlationId = "COD-OTHER";
      await expect(adjustCashOnDelivery({ orderId: "order", actorUserId: "usr_admin", adjustmentReason: "Synthetic evidence mismatch", adjustmentType: "RECOVER_FROM_DRIVER", operationId: "foreign-shortage" })).rejects.toMatchObject({ code: "COD_NOT_ADJUSTABLE" });
      expect(prisma.ledgerJournal.create).not.toHaveBeenCalled();
      expect(prisma.cashOnDelivery.update).not.toHaveBeenCalled();
    });
    it("binds replay to the full immutable adjustment payload and actor", async () => {
      const input = { orderId: "order", actorUserId: "reviewer", adjustmentReason: "Synthetic shortage", adjustmentType: "RECOVER_FROM_DRIVER" as const, operationId: "operation-adjustment" };
      const requestHash = createHash("sha256").update(JSON.stringify({ orderId: input.orderId, reason: input.adjustmentReason, type: input.adjustmentType, notes: null })).digest("hex");
      (prisma.cashOnDelivery.findUnique as any).mockResolvedValue({ id: "cod", status: "RECONCILED", adjustmentJournalId: "journal" });
      (prisma.cashOnDeliveryEvent.findUnique as any).mockResolvedValue({ cashOnDeliveryId: "cod", eventType: "ADMIN_ADJUSTED", requestHash, actorUserId: input.actorUserId });
      await expect(adjustCashOnDelivery(input)).resolves.toMatchObject({ id: "cod" });
      await expect(adjustCashOnDelivery({ ...input, adjustmentType: "FORGIVE_SHORTAGE" })).rejects.toMatchObject({ code: "COD_ADJUSTMENT_CONFLICT" });
      await expect(adjustCashOnDelivery({ ...input, actorUserId: "other" })).rejects.toMatchObject({ code: "COD_ADJUSTMENT_CONFLICT" });
      expect(prisma.cashOnDelivery.update).not.toHaveBeenCalled();
    });
    it("clears suspense to platform adjustment on FORGIVE_SHORTAGE and transitions to RECONCILED", async () => {
      const mockCod = {
        id: "cod_adj",
        publicReference: "COD-ADJ-001",
        orderId: "ord_adj",
        status: "UNDER_RECONCILIATION",
        collectorDriverId: "drv_001",
        remittanceDiscrepancy: new Prisma.Decimal("100.00"),
        adjustmentJournalId: null,
      };

      seedCollectedEvidence(mockCod);

      await adjustCashOnDelivery({
        orderId: "ord_adj",
        actorUserId: "usr_admin",
        adjustmentType: "FORGIVE_SHORTAGE",
        adjustmentReason: "Approved by finance manager for route cash drawer round-off",
        operationId: "op-adj-001",
      });

      // Adjustment clears suspense:
      // DEBIT platform adjustment: 100
      // CREDIT shortage suspense: 100
      expect(prisma.ledgerEntry.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.arrayContaining([
            expect.objectContaining({
              direction: "DEBIT",
              lineCode: "PLATFORM_SHORTAGE_WRITEOFF",
            }),
            expect.objectContaining({
              direction: "CREDIT",
              lineCode: "COD_SHORTAGE_SUSPENSE_CLEARED",
            }),
          ]),
        }),
      );

      expect(prisma.cashOnDelivery.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "cod_adj" },
          data: expect.objectContaining({
            status: "RECONCILED",
            reconciliationStatus: "RECONCILED",
            adjustmentJournalId: "jnl_cod_001",
          }),
        }),
      );
    });

    it("clears suspense to platform cash on RECOVER_FROM_DRIVER", async () => {
      const mockCod = {
        id: "cod_recover",
        publicReference: "COD-REC-001",
        orderId: "ord_recover",
        status: "UNDER_RECONCILIATION",
        collectorDriverId: "drv_001",
        remittanceDiscrepancy: new Prisma.Decimal("50.00"),
        adjustmentJournalId: null,
      };

      seedCollectedEvidence(mockCod);

      await adjustCashOnDelivery({
        orderId: "ord_recover",
        actorUserId: "usr_admin",
        adjustmentType: "RECOVER_FROM_DRIVER",
        adjustmentReason: "Driver handed over missing R50 cash next morning",
        operationId: "op-rec-001",
      });

      expect(prisma.ledgerEntry.createMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.arrayContaining([
            expect.objectContaining({
              direction: "DEBIT",
              lineCode: "RECOVERED_CASH_RECEIVED",
            }),
            expect.objectContaining({
              direction: "CREDIT",
              lineCode: "COD_SHORTAGE_SUSPENSE_CLEARED",
            }),
          ]),
        }),
      );

      expect(prisma.cashOnDelivery.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "cod_recover" },
          data: expect.objectContaining({
            status: "RECONCILED",
            reconciliationStatus: "RECONCILED",
          }),
        }),
      );
    });
  });

  it("replays only the same bound remittance receipt after reconciliation", async () => {
    const input = { orderId: "order", actorUserId: "reviewer", receivedAmount: "10.00", operationId: "remittance-operation", evidenceReference: "synthetic-receipt" };
    const requestHash = createHash("sha256").update(JSON.stringify({ orderId: input.orderId, received: input.receivedAmount, evidenceReference: input.evidenceReference })).digest("hex");
    (prisma.cashOnDelivery.findUnique as any).mockResolvedValue({ id: "cod", collectorDriverId: "driver", status: "RECONCILED", reconciliationJournalId: "journal" });
    (prisma.cashOnDeliveryReconciliation.findUnique as any).mockResolvedValue({ cashOnDeliveryId: "cod", collectorDriverId: "driver", reconciledByUserId: input.actorUserId, requestHash });
    await expect(reconcileCashCollection(input)).resolves.toMatchObject({ id: "cod" });
    await expect(reconcileCashCollection({ ...input, receivedAmount: "10.01" })).rejects.toMatchObject({ code: "COD_RECONCILIATION_CONFLICT" });
    await expect(reconcileCashCollection({ ...input, evidenceReference: "changed" })).rejects.toMatchObject({ code: "COD_RECONCILIATION_CONFLICT" });
    expect(prisma.cashOnDelivery.update).not.toHaveBeenCalled();
  });

  it("replays a failed collection without inventing money and denies a changed failure", async () => {
    const input = { orderId: "order", collectorDriverId: "driver", actorUserId: "driver-user", reasonCode: "INSUFFICIENT_CASH" as const, operationId: "failure-operation" };
    const requestHash = createHash("sha256").update(JSON.stringify({ orderId: input.orderId, collectorDriverId: input.collectorDriverId, reasonCode: input.reasonCode })).digest("hex");
    (prisma.cashOnDelivery.findUnique as any).mockResolvedValue({ id: "cod", status: "COLLECTION_FAILED", order: { currentDriverProfileId: "driver", status: "IN_TRANSIT" } });
    (prisma.cashOnDeliveryEvent.findUnique as any).mockResolvedValue({ cashOnDeliveryId: "cod", eventType: "COLLECTION_FAILED", actorUserId: input.actorUserId, requestHash });
    await expect(recordCashCollectionFailure(input)).resolves.toMatchObject({ id: "cod" });
    await expect(recordCashCollectionFailure({ ...input, reasonCode: "CUSTOMER_REFUSED" })).rejects.toMatchObject({ code: "COD_COLLECTION_CONFLICT" });
    expect(prisma.cashOnDelivery.update).not.toHaveBeenCalled();
  });
});
