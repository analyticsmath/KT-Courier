import { describe, expect, it, vi } from "vitest";
import { GOVERNED_COMMERCE_CONTROL_KEY } from "@/lib/governance/commercial-scope";
import {
  CONTROLLED_ACCEPTANCE_MAX_AMOUNT_CENTS,
  CONTROLLED_ACCEPTANCE_MAX_ORDERS,
  CONTROLLED_ACCEPTANCE_SETTING_KEY,
  approveControlledAcceptanceWindow,
  consumeControlledAcceptanceSlot,
  evaluateControlledAcceptanceAccess,
  executeWithControlledAcceptanceCourierSlot,
  getControlledAcceptanceStatus,
  isControlledAcceptancePaymentAuthorized,
  releaseControlledAcceptanceSlot,
  requestControlledAcceptanceWindow,
  revokeControlledAcceptanceWindow,
} from "@/lib/payments/controlled-acceptance.service";

const SHA = "e55900617c757e295e7840c85a5e5ab59630802b";

function makeInMemoryDb(options: {
  users?: Record<string, { id: string; role: string; isQaAcceptance: boolean }>;
  stores?: Record<string, { id: string; isQaAcceptance: boolean; status: string }>;
  orders?: Record<string, { id: string; reference: string; userId: string; totalAmount: number; isQaAcceptance: boolean }>;
  payments?: Record<string, {
    id: string;
    userId: string | null;
    orderId: string | null;
    marketplaceCheckoutId: string | null;
    amount: number;
    isQaAcceptance: boolean;
    order?: { id: string; storeId: string | null; totalAmount: number; isQaAcceptance: boolean } | null;
    marketplaceCheckout?: { id: string; customerUserId: string | null; grandTotal: number; isQaAcceptance: boolean; storeGroups: Array<{ storeId: string }> } | null;
  }>;
} = {}) {
  const settings = new Map<string, { key: string; label: string; type: string; value: unknown }>();
  const auditLogs: Array<Record<string, unknown>> = [];

  const users = options.users ?? {
    "admin-1": { id: "admin-1", role: "SUPER_ADMIN", isQaAcceptance: false },
    "admin-2": { id: "admin-2", role: "ADMIN", isQaAcceptance: false },
    "cust-1": { id: "cust-1", role: "CUSTOMER", isQaAcceptance: false },
    "cust-other": { id: "cust-other", role: "CUSTOMER", isQaAcceptance: false },
    "qa-cust": { id: "qa-cust", role: "CUSTOMER", isQaAcceptance: true },
  };
  const stores = options.stores ?? {
    "store-real-1": { id: "store-real-1", isQaAcceptance: false, status: "ACTIVE" },
    "store-qa-1": { id: "store-qa-1", isQaAcceptance: true, status: "ACTIVE" },
  };

  type MemDb = {
    $executeRaw: ReturnType<typeof vi.fn>;
    $transaction: <T>(fn: (tx: MemDb) => Promise<T>) => Promise<T>;
    systemSetting: {
      findUnique: ({ where }: { where: { key: string } }) => Promise<{ key: string; label: string; type: string; value: unknown } | null>;
      upsert: ({ where, create, update }: { where: { key: string }; create: { key: string; label: string; type: string; value: unknown }; update: { value: unknown } }) => Promise<{ key: string; label: string; type: string; value: unknown }>;
    };
    adminActivityLog: {
      create: ({ data }: { data: Record<string, unknown> }) => Promise<Record<string, unknown>>;
    };
    user: {
      findMany: ({ where }: { where: { id: { in: string[] } } }) => Promise<Array<{ id: string; role: string; isQaAcceptance: boolean }>>;
    };
    store: {
      findMany: ({ where }: { where: { id: { in: string[] } } }) => Promise<Array<{ id: string; isQaAcceptance: boolean; status: string }>>;
    };
    order: {
      findUnique: ({ where }: { where: { id: string } }) => Promise<{ id: string; reference: string; userId: string; totalAmount: number; isQaAcceptance: boolean } | null>;
    };
    payment: {
      findUnique: ({ where }: { where: { id: string } }) => Promise<unknown>;
    };
    __auditLogs: Array<Record<string, unknown>>;
    __settings: Map<string, { key: string; label: string; type: string; value: unknown }>;
  };

  const db: MemDb = {
    $executeRaw: vi.fn(async () => 1),
    $transaction: async <T>(fn: (tx: MemDb) => Promise<T>) => fn(db),
    systemSetting: {
      findUnique: async ({ where }: { where: { key: string } }) => settings.get(where.key) ?? null,
      upsert: async ({ where, create, update }: { where: { key: string }; create: { key: string; label: string; type: string; value: unknown }; update: { value: unknown } }) => {
        const existing = settings.get(where.key);
        const next = existing
          ? { ...existing, value: update.value }
          : { key: create.key, label: create.label, type: create.type, value: create.value };
        settings.set(where.key, next);
        return next;
      },
    },
    adminActivityLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        auditLogs.push(data);
        return data;
      },
    },
    user: {
      findMany: async ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in.map((id) => users[id]).filter(Boolean),
    },
    store: {
      findMany: async ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in.map((id) => stores[id]).filter(Boolean),
    },
    order: {
      findUnique: async ({ where }: { where: { id: string } }) => options.orders?.[where.id] ?? null,
    },
    payment: {
      findUnique: async ({ where }: { where: { id: string } }) => options.payments?.[where.id] ?? null,
    },
    __auditLogs: auditLogs,
    __settings: settings,
  };

  return db;
}

const prodEnv = {
  NODE_ENV: "production",
  KT_DATABASE_CLASSIFICATION: "production",
  KT_COMMERCE_ENABLED: "false",
  PAYSTACK_MODE: "live",
  PAYSTACK_SECRET_KEY: "sk_live_controlled_test_fixture",
  PAYMENT_APP_ORIGIN: "https://ktcouriers.com",
  RAILWAY_GIT_COMMIT_SHA: SHA,
};

describe("Decision 3: Dual-Control Bounded Controlled Production Acceptance (KT_COMMERCE_ENABLED=false)", () => {
  it("enforces dual control (maker != checker), hard caps, and rejects QA accounts/stores", async () => {
    const now = new Date("2026-12-03T12:00:00.000Z");
    const db = makeInMemoryDb();

    // Rejects over-cap amount (> R250 / 25,000 cents)
    await expect(
      requestControlledAcceptanceWindow(
        {
          actorUserId: "admin-1",
          operationId: "req-over-cap",
          requestReason: "Accept live R300 charge",
          allowedUserIds: ["cust-1"],
          maxAmountCents: CONTROLLED_ACCEPTANCE_MAX_AMOUNT_CENTS + 1,
          maxOrders: 1,
        },
        { db: db as never, now, env: prodEnv },
      ),
    ).rejects.toMatchObject({ code: "CONTROLLED_ACCEPTANCE_LIMIT_EXCEEDED" });

    // Rejects over-cap orders (> 5)
    await expect(
      requestControlledAcceptanceWindow(
        {
          actorUserId: "admin-1",
          operationId: "req-over-orders",
          requestReason: "Too many orders",
          allowedUserIds: ["cust-1"],
          maxAmountCents: 1000,
          maxOrders: CONTROLLED_ACCEPTANCE_MAX_ORDERS + 1,
        },
        { db: db as never, now, env: prodEnv },
      ),
    ).rejects.toMatchObject({ code: "CONTROLLED_ACCEPTANCE_LIMIT_EXCEEDED" });

    // Rejects QA acceptance users & QA acceptance stores
    await expect(
      requestControlledAcceptanceWindow(
        {
          actorUserId: "admin-1",
          operationId: "req-qa-user",
          requestReason: "Must reject QA account",
          allowedUserIds: ["qa-cust"],
          maxAmountCents: 1000,
          maxOrders: 2,
        },
        { db: db as never, now, env: prodEnv },
      ),
    ).rejects.toMatchObject({ code: "CONTROLLED_ACCEPTANCE_QA_FORBIDDEN" });

    await expect(
      requestControlledAcceptanceWindow(
        {
          actorUserId: "admin-1",
          operationId: "req-qa-store",
          requestReason: "Must reject QA store",
          allowedUserIds: ["cust-1"],
          allowedStoreIds: ["store-qa-1"],
          maxAmountCents: 1000,
          maxOrders: 2,
        },
        { db: db as never, now, env: prodEnv },
      ),
    ).rejects.toMatchObject({ code: "CONTROLLED_ACCEPTANCE_QA_FORBIDDEN" });

    // Valid maker request creates PENDING_APPROVAL window (NOT active yet)
    const pending = await requestControlledAcceptanceWindow(
      {
        actorUserId: "admin-1",
        operationId: "req-valid-1",
        requestReason: "Phase 3 R50 real acceptance checkout",
        allowedUserIds: ["cust-1"],
        allowedStoreIds: ["store-real-1"],
        maxAmountCents: 5000,
        maxOrders: 2,
        durationMinutes: 60,
      },
      { db: db as never, now, env: prodEnv },
    );
    expect(pending.status).toBe("PENDING_APPROVAL");
    expect(pending.releaseSha).toBe(SHA);

    const beforeApprove = await evaluateControlledAcceptanceAccess(
      { userId: "cust-1", amountCents: 1000 },
      { db: db as never, now, env: prodEnv },
    );
    expect(beforeApprove.eligible).toBe(false);
    expect(beforeApprove.reason).toBe("CONTROLLED_ACCEPTANCE_NOT_ACTIVE");

    // Maker cannot self-approve
    await expect(
      approveControlledAcceptanceWindow(
        { actorUserId: "admin-1", operationId: "app-self", windowId: pending.windowId },
        { db: db as never, now, env: prodEnv },
      ),
    ).rejects.toMatchObject({ code: "CONTROLLED_ACCEPTANCE_MAKER_CHECKER_CONFLICT" });

    // Distinct checker activates the bounded window
    const active = await approveControlledAcceptanceWindow(
      { actorUserId: "admin-2", operationId: "app-valid-1", windowId: pending.windowId },
      { db: db as never, now, env: prodEnv },
    );
    expect(active.status).toBe("ACTIVE");
    expect(active.approvedByUserId).toBe("admin-2");
    expect(db.__settings.get(CONTROLLED_ACCEPTANCE_SETTING_KEY)).toBeDefined();
    expect(db.__auditLogs.length).toBeGreaterThanOrEqual(2);
  });

  it("enforces user/store allowlists, per-order cap, maxOrders exhaustion, replay idempotency, SHA match, expiry, and instant revoke", async () => {
    const now = new Date("2026-12-03T12:00:00.000Z");
    const db = makeInMemoryDb();

    const pending = await requestControlledAcceptanceWindow(
      {
        actorUserId: "admin-1",
        operationId: "req-2",
        requestReason: "Bounded real checkout verification",
        allowedUserIds: ["cust-1"],
        allowedStoreIds: ["store-real-1"],
        maxAmountCents: 2500,
        maxOrders: 2,
        durationMinutes: 30,
      },
      { db: db as never, now, env: prodEnv },
    );
    await approveControlledAcceptanceWindow(
      { actorUserId: "admin-2", operationId: "app-2", windowId: pending.windowId },
      { db: db as never, now, env: prodEnv },
    );

    // Non-allowlisted user is denied
    const unauthUser = await evaluateControlledAcceptanceAccess(
      { userId: "cust-other", amountCents: 1000 },
      { db: db as never, now, env: prodEnv },
    );
    expect(unauthUser).toMatchObject({ eligible: false, reason: "CONTROLLED_ACCEPTANCE_USER_NOT_ALLOWED" });

    // Non-allowlisted store is denied
    const badStore = await evaluateControlledAcceptanceAccess(
      { userId: "cust-1", storeIds: ["store-unlisted"], amountCents: 1000 },
      { db: db as never, now, env: prodEnv },
    );
    expect(badStore).toMatchObject({ eligible: false, reason: "CONTROLLED_ACCEPTANCE_STORE_NOT_ALLOWED" });

    // Over per-order amount cap is denied
    const overAmount = await evaluateControlledAcceptanceAccess(
      { userId: "cust-1", amountCents: 2501 },
      { db: db as never, now, env: prodEnv },
    );
    expect(overAmount).toMatchObject({ eligible: false, reason: "CONTROLLED_ACCEPTANCE_AMOUNT_EXCEEDED" });

    // Server SHA drift is denied
    const shaDrift = await evaluateControlledAcceptanceAccess(
      { userId: "cust-1", amountCents: 1000 },
      { db: db as never, now, env: { ...prodEnv, RAILWAY_GIT_COMMIT_SHA: "f".repeat(40) } },
    );
    expect(shaDrift).toMatchObject({ eligible: false, reason: "CONTROLLED_ACCEPTANCE_SHA_MISMATCH" });

    // Consume 1st slot for courier order + idempotent replay on same subject
    const slot1 = await consumeControlledAcceptanceSlot(
      {
        userId: "cust-1",
        amountCents: 1500,
        kind: "COURIER_ORDER",
        subjectId: "ord-live-1",
        reference: "KT-ACC-1",
        operationId: "slot-ord-1",
      },
      { db: db as never, now, env: prodEnv },
    );
    expect(slot1.ordersUsed).toBe(1);
    expect(slot1.replayed).toBe(false);

    const slot1Replay = await consumeControlledAcceptanceSlot(
      {
        userId: "cust-1",
        amountCents: 1500,
        kind: "COURIER_ORDER",
        subjectId: "ord-live-1",
        reference: "KT-ACC-1",
        operationId: "slot-ord-1",
      },
      { db: db as never, now, env: prodEnv },
    );
    expect(slot1Replay.ordersUsed).toBe(1);
    expect(slot1Replay.replayed).toBe(true);

    // Consume 2nd slot -> saturates maxOrders=2
    const slot2 = await consumeControlledAcceptanceSlot(
      {
        userId: "cust-1",
        storeIds: ["store-real-1"],
        amountCents: 2000,
        kind: "MARKETPLACE_CHECKOUT",
        subjectId: "chk-live-1",
        reference: "MCHK-ACC-1",
        operationId: "slot-chk-1",
      },
      { db: db as never, now, env: prodEnv },
    );
    expect(slot2.ordersUsed).toBe(2);
    expect(slot2.status).toBe("EXHAUSTED");

    // 3rd order MUST be rejected cleanly
    await expect(
      consumeControlledAcceptanceSlot(
        {
          userId: "cust-1",
          amountCents: 1000,
          kind: "COURIER_ORDER",
          subjectId: "ord-live-3",
          reference: "KT-ACC-3",
          operationId: "slot-ord-3",
        },
        { db: db as never, now, env: prodEnv },
      ),
    ).rejects.toMatchObject({ code: "CONTROLLED_ACCEPTANCE_ORDER_LIMIT_REACHED" });

    // Already-consumed order #1 remains eligible to complete payment checkout session!
    const existingSubject = await evaluateControlledAcceptanceAccess(
      {
        userId: "cust-1",
        amountCents: 1500,
        subject: { kind: "COURIER_ORDER", subjectId: "ord-live-1" },
      },
      { db: db as never, now, env: prodEnv },
    );
    expect(existingSubject.eligible).toBe(true);
    expect(existingSubject.alreadyConsumedSubject).toBe(true);

    // Release on rollback restores capacity cleanly
    await releaseControlledAcceptanceSlot(
      { windowId: pending.windowId, subjectId: "chk-live-1" },
      { db: db as never, now },
    );
    const afterRelease = await getControlledAcceptanceStatus({ db: db as never, now, env: prodEnv });
    expect(afterRelease.window?.ordersUsed).toBe(1);
    expect(afterRelease.window?.status).toBe("ACTIVE");

    // Expiry blocks further slots
    const afterExpiry = await evaluateControlledAcceptanceAccess(
      { userId: "cust-1", amountCents: 1000 },
      { db: db as never, now: new Date(now.getTime() + 31 * 60_000), env: prodEnv },
    );
    expect(afterExpiry).toMatchObject({ eligible: false, reason: "CONTROLLED_ACCEPTANCE_EXPIRED" });

    // Single-operator instant revoke immediately blocks new slots
    const revoked = await revokeControlledAcceptanceWindow(
      { actorUserId: "admin-1", operationId: "rev-1", windowId: pending.windowId, revokeReason: "Acceptance complete" },
      { db: db as never, now },
    );
    expect(revoked.status).toBe("REVOKED");
    const afterRevoke = await evaluateControlledAcceptanceAccess(
      { userId: "cust-1", amountCents: 1000 },
      { db: db as never, now, env: prodEnv },
    );
    expect(afterRevoke).toMatchObject({ eligible: false, reason: "CONTROLLED_ACCEPTANCE_REVOKED" });
  });

  it("authorizes payment checkout session lookup for consumed order/checkout subjects within bounds", async () => {
    const now = new Date("2026-12-03T12:00:00.000Z");
    const db = makeInMemoryDb({
      payments: {
        "pay-courier-1": {
          id: "pay-courier-1",
          userId: "cust-1",
          orderId: "ord-live-1",
          marketplaceCheckoutId: null,
          amount: 15,
          isQaAcceptance: false,
          order: { id: "ord-live-1", storeId: null, totalAmount: 15, isQaAcceptance: false },
          marketplaceCheckout: null,
        },
        "pay-other-user": {
          id: "pay-other-user",
          userId: "cust-other",
          orderId: "ord-other",
          marketplaceCheckoutId: null,
          amount: 15,
          isQaAcceptance: false,
          order: { id: "ord-other", storeId: null, totalAmount: 15, isQaAcceptance: false },
          marketplaceCheckout: null,
        },
      },
    });

    const pending = await requestControlledAcceptanceWindow(
      {
        actorUserId: "admin-1",
        operationId: "req-pay-1",
        requestReason: "Verify payment checkout session binding",
        allowedUserIds: ["cust-1"],
        maxAmountCents: 2000,
        maxOrders: 1,
      },
      { db: db as never, now, env: prodEnv },
    );
    await approveControlledAcceptanceWindow(
      { actorUserId: "admin-2", operationId: "app-pay-1", windowId: pending.windowId },
      { db: db as never, now, env: prodEnv },
    );
    await consumeControlledAcceptanceSlot(
      {
        userId: "cust-1",
        amountCents: 1500,
        kind: "COURIER_ORDER",
        subjectId: "ord-live-1",
        reference: "KT-ACC-PAY-1",
        operationId: "slot-pay-1",
      },
      { db: db as never, now, env: prodEnv },
    );

    expect(
      await isControlledAcceptancePaymentAuthorized("pay-courier-1", "cust-1", { db: db as never, now, env: prodEnv }),
    ).toBe(true);
    expect(
      await isControlledAcceptancePaymentAuthorized("pay-other-user", "cust-other", { db: db as never, now, env: prodEnv }),
    ).toBe(false);
  });

  it("enforces fail-closed SHA presence, subject authorization without slot-count fallthrough, replay conflict 409, split/gross caps, and post-commit preservation", async () => {
    const now = new Date("2026-12-03T12:00:00.000Z");
    const db = makeInMemoryDb({
      users: {
        "admin-1": { id: "admin-1", role: "SUPER_ADMIN", isQaAcceptance: false },
        "admin-2": { id: "admin-2", role: "ADMIN", isQaAcceptance: false },
        "cust-1": { id: "cust-1", role: "CUSTOMER", isQaAcceptance: false },
        "inactive-cust": { id: "inactive-cust", role: "CUSTOMER", isQaAcceptance: false, status: "SUSPENDED" } as never,
      },
      stores: {
        "store-real-1": { id: "store-real-1", isQaAcceptance: false, status: "ACTIVE" },
        "store-suspended": { id: "store-suspended", isQaAcceptance: false, status: "SUSPENDED" },
      },
      payments: {
        "pay-split-over-cap": {
          id: "pay-split-over-cap",
          userId: "cust-1",
          orderId: "ord-consumed-split",
          marketplaceCheckoutId: null,
          amount: 10, // Card portion within R50 cap...
          isQaAcceptance: false,
          order: { id: "ord-consumed-split", storeId: null, totalAmount: 80, isQaAcceptance: false }, // ...but gross order R80 exceeds R50 cap!
          marketplaceCheckout: null,
        },
        "pay-split-within-cap": {
          id: "pay-split-within-cap",
          userId: "cust-1",
          orderId: "ord-consumed-split",
          marketplaceCheckoutId: null,
          amount: 10,
          isQaAcceptance: false,
          order: { id: "ord-consumed-split", storeId: null, totalAmount: 45, isQaAcceptance: false },
          marketplaceCheckout: null,
        },
      },
    });

    // Missing production server SHA is denied on window request
    await expect(
      requestControlledAcceptanceWindow(
        {
          actorUserId: "admin-1",
          operationId: "req-no-sha",
          requestReason: "Missing SHA must be rejected",
          allowedUserIds: ["cust-1"],
          maxAmountCents: 2000,
          maxOrders: 1,
        },
        { db: db as never, now, env: { ...prodEnv, RAILWAY_GIT_COMMIT_SHA: "" } },
      ),
    ).rejects.toMatchObject({ code: "CONTROLLED_ACCEPTANCE_SHA_MISMATCH" });

    // Inactive customer & non-ACTIVE store rejected at enrollment
    await expect(
      requestControlledAcceptanceWindow(
        {
          actorUserId: "admin-1",
          operationId: "req-inactive-user",
          requestReason: "Inactive user must be rejected",
          allowedUserIds: ["inactive-cust"],
          maxAmountCents: 2000,
          maxOrders: 1,
        },
        { db: db as never, now, env: prodEnv },
      ),
    ).rejects.toBeInstanceOf(Error);

    await expect(
      requestControlledAcceptanceWindow(
        {
          actorUserId: "admin-1",
          operationId: "req-suspended-store",
          requestReason: "Suspended store must be rejected",
          allowedUserIds: ["cust-1"],
          allowedStoreIds: ["store-suspended"],
          maxAmountCents: 2000,
          maxOrders: 1,
        },
        { db: db as never, now, env: prodEnv },
      ),
    ).rejects.toBeInstanceOf(Error);

    // Activate valid 5-order window
    const pending = await requestControlledAcceptanceWindow(
      {
        actorUserId: "admin-1",
        operationId: "req-p3fix03",
        requestReason: "Phase 3 P3-FIX-03 hardening checks",
        allowedUserIds: ["cust-1"],
        allowedStoreIds: ["store-real-1"],
        maxAmountCents: 5000,
        maxOrders: CONTROLLED_ACCEPTANCE_MAX_ORDERS,
        durationMinutes: 60,
      },
      { db: db as never, now, env: prodEnv },
    );
    await approveControlledAcceptanceWindow(
      { actorUserId: "admin-2", operationId: "app-p3fix03", windowId: pending.windowId },
      { db: db as never, now, env: prodEnv },
    );

    // Non-ZAR currency fails closed
    await expect(
      consumeControlledAcceptanceSlot(
        {
          userId: "cust-1",
          storeIds: ["store-real-1"],
          amountCents: 1500,
          currency: "USD",
          kind: "COURIER_ORDER",
          subjectId: "ord-usd",
          reference: "KT-USD",
          operationId: "slot-usd",
        },
        { db: db as never, now, env: prodEnv },
      ),
    ).rejects.toMatchObject({ status: 422 });

    // Subject query NEVER falls through to remaining capacity when subject was NOT consumed
    const unconsumedSubject = await evaluateControlledAcceptanceAccess(
      {
        userId: "cust-1",
        storeIds: ["store-real-1"],
        amountCents: 1500,
        subject: { kind: "COURIER_ORDER", subjectId: "ord-preexisting-unpaid" },
      },
      { db: db as never, now, env: prodEnv },
    );
    expect(unconsumedSubject).toMatchObject({
      eligible: false,
      alreadyConsumedSubject: false,
      reason: "CONTROLLED_ACCEPTANCE_SUBJECT_NOT_AUTHORIZED",
    });

    // Consume slot for ord-consumed-split
    await consumeControlledAcceptanceSlot(
      {
        userId: "cust-1",
        storeIds: ["store-real-1"],
        amountCents: 4500,
        kind: "COURIER_ORDER",
        subjectId: "ord-consumed-split",
        reference: "KT-SPLIT-1",
        operationId: "slot-split-1",
      },
      { db: db as never, now, env: prodEnv },
    );

    // Replay conflict with altered amount throws 409 CONFLICT
    await expect(
      consumeControlledAcceptanceSlot(
        {
          userId: "cust-1",
          storeIds: ["store-real-1"],
          amountCents: 4600,
          kind: "COURIER_ORDER",
          subjectId: "ord-consumed-split",
          reference: "KT-SPLIT-1",
          operationId: "slot-split-1",
        },
        { db: db as never, now, env: prodEnv },
      ),
    ).rejects.toMatchObject({ status: 409, code: "CONTROLLED_ACCEPTANCE_CONFLICT" });

    // Split/gross cap checks Math.max(payment.amount, order.priceEstimate/totalAmount)
    expect(
      await isControlledAcceptancePaymentAuthorized("pay-split-over-cap", "cust-1", { db: db as never, now, env: prodEnv }),
    ).toBe(false);
    expect(
      await isControlledAcceptancePaymentAuthorized("pay-split-within-cap", "cust-1", { db: db as never, now, env: prodEnv }),
    ).toBe(true);

    // Post-commit recovery preserves quota and commits binding when order exists in DB
    await expect(
      executeWithControlledAcceptanceCourierSlot(
        {
          userId: "cust-1",
          storeIds: ["store-real-1"],
          amountCents: 2000,
          slotKey: "quote:post-commit-1",
          reference: "quote:post-commit-1",
          operationId: "slot-post-commit-1",
          verifyCommittedSubject: async () => ({ id: "ord-committed-2", orderNumber: "KT-COMMITTED-2" }),
        },
        async () => {
          throw new Error("Post-commit response failure");
        },
        { db: db as never, now, env: prodEnv },
      ),
    ).rejects.toThrow("Post-commit response failure");
    const statusAfterPostCommit = await getControlledAcceptanceStatus({ db: db as never, now, env: prodEnv });
    expect(statusAfterPostCommit.window?.ordersUsed).toBe(2);
    expect(statusAfterPostCommit.window?.consumedSubjects.some((s) => s.subjectId === "ord-committed-2" && s.bindingState === "COMMITTED")).toBe(true);

    // Genuine pre-commit failure releases quota cleanly
    await expect(
      executeWithControlledAcceptanceCourierSlot(
        {
          userId: "cust-1",
          storeIds: ["store-real-1"],
          amountCents: 2000,
          slotKey: "quote:pre-commit-fail",
          reference: "quote:pre-commit-fail",
          operationId: "slot-pre-commit-fail",
          verifyCommittedSubject: async () => null,
        },
        async () => {
          throw new Error("Validation abort");
        },
        { db: db as never, now, env: prodEnv },
      ),
    ).rejects.toThrow("Validation abort");
    expect((await getControlledAcceptanceStatus({ db: db as never, now, env: prodEnv })).window?.ordersUsed).toBe(2);

    // Fill slots 3, 4, 5 -> 5th succeeds, 6th denied
    for (let i = 3; i <= CONTROLLED_ACCEPTANCE_MAX_ORDERS; i++) {
      await consumeControlledAcceptanceSlot(
        {
          userId: "cust-1",
          storeIds: ["store-real-1"],
          amountCents: 1000,
          kind: "COURIER_ORDER",
          subjectId: `ord-fill-${i}`,
          reference: `KT-FILL-${i}`,
          operationId: `slot-fill-${i}`,
        },
        { db: db as never, now, env: prodEnv },
      );
    }
    await expect(
      consumeControlledAcceptanceSlot(
        {
          userId: "cust-1",
          storeIds: ["store-real-1"],
          amountCents: 1000,
          kind: "COURIER_ORDER",
          subjectId: "ord-fill-6",
          reference: "KT-FILL-6",
          operationId: "slot-fill-6",
        },
        { db: db as never, now, env: prodEnv },
      ),
    ).rejects.toMatchObject({ code: "CONTROLLED_ACCEPTANCE_ORDER_LIMIT_REACHED" });
  });
});

describe("controlled acceptance observes the emergency pause", () => {
  const now = new Date("2026-12-16T00:00:00.000Z");

  async function approvedWindow() {
    const db = makeInMemoryDb();
    const pending = await requestControlledAcceptanceWindow({
      actorUserId: "admin-1",
      operationId: "request-pause-regression",
      requestReason: "Verify bounded parcel acceptance",
      allowedUserIds: ["cust-1"],
      allowedStoreIds: ["store-real-1"],
      maxAmountCents: 2500,
      maxOrders: 2,
      durationMinutes: 30,
    }, { db: db as never, now, env: prodEnv });
    const window = await approveControlledAcceptanceWindow({
      actorUserId: "admin-2",
      operationId: "approve-pause-regression",
      windowId: pending.windowId,
    }, { db: db as never, now, env: prodEnv });
    return { db, window };
  }

  function pause(db: ReturnType<typeof makeInMemoryDb>, legacy = false) {
    db.__settings.set(GOVERNED_COMMERCE_CONTROL_KEY, {
      key: GOVERNED_COMMERCE_CONTROL_KEY,
      label: "Emergency pause",
      type: "JSON",
      value: {
        ...(legacy ? {} : { state: "PAUSED" }),
        paused: true,
        reason: "Operator emergency pause",
        updatedByUserId: "admin-1",
        updatedAt: now.toISOString(),
        version: 1,
      },
    });
  }

  const slot = {
    userId: "cust-1",
    amountCents: 1500,
    kind: "COURIER_ORDER" as const,
    subjectId: "parcel-pause-fixture",
    reference: "KT-PAUSE-FIXTURE",
    operationId: "consume-pause-fixture",
  };

  it("allows a bounded approved reservation when only public checkout is disabled", async () => {
    const { db } = await approvedWindow();
    expect((await evaluateControlledAcceptanceAccess(
      { userId: "cust-1" }, { db: db as never, now, env: prodEnv },
    )).eligible).toBe(true);
    await expect(consumeControlledAcceptanceSlot(
      slot, { db: db as never, now, env: prodEnv },
    )).resolves.toMatchObject({ replayed: false });
  });

  it.each([false, true])("vetoes an approved window after an explicit pause (legacy=%s)", async legacy => {
    const { db } = await approvedWindow();
    pause(db, legacy);
    expect(await evaluateControlledAcceptanceAccess(
      { userId: "cust-1" }, { db: db as never, now, env: prodEnv },
    )).toMatchObject({ eligible: false, reason: "CONTROLLED_ACCEPTANCE_PAUSED" });
    await expect(consumeControlledAcceptanceSlot(
      slot, { db: db as never, now, env: prodEnv },
    )).rejects.toMatchObject({ code: "CONTROLLED_ACCEPTANCE_PAUSED" });
    expect((await getControlledAcceptanceStatus(
      { db: db as never, now, env: prodEnv },
    )).window?.ordersUsed).toBe(0);
  });

  it("fails closed when the emergency-control read fails without consuming quota", async () => {
    const { db } = await approvedWindow();
    const originalRead = db.systemSetting.findUnique;
    db.systemSetting.findUnique = async args => {
      if (args.where.key === GOVERNED_COMMERCE_CONTROL_KEY) throw new Error("Control read unavailable");
      return originalRead(args);
    };
    expect((await evaluateControlledAcceptanceAccess(
      { userId: "cust-1" }, { db: db as never, now, env: prodEnv },
    )).reason).toBe("CONTROLLED_ACCEPTANCE_PAUSED");
    await expect(consumeControlledAcceptanceSlot(
      slot, { db: db as never, now, env: prodEnv },
    )).rejects.toMatchObject({ code: "CONTROLLED_ACCEPTANCE_PAUSED" });
    expect((await getControlledAcceptanceStatus(
      { db: db as never, now, env: prodEnv },
    )).window?.ordersUsed).toBe(0);
  });

  it("keeps reservation cleanup available after an operator pauses new admission", async () => {
    const { db, window } = await approvedWindow();
    await consumeControlledAcceptanceSlot(slot, { db: db as never, now, env: prodEnv });
    pause(db);
    await releaseControlledAcceptanceSlot({
      windowId: window.windowId, subjectId: slot.subjectId,
    }, { db: db as never, now });
    expect((await getControlledAcceptanceStatus(
      { db: db as never, now, env: prodEnv },
    )).window?.ordersUsed).toBe(0);
  });
});
