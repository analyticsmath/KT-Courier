import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db/prisma";

function requireDisposableIntegrationDb() {
  const url = new URL(process.env.DATABASE_URL ?? "postgres://localhost/absent");
  if (
    process.env.NODE_ENV === "production" ||
    process.env.KT_ALLOW_ISOLATED_POSTGRES_TESTS !== "1" ||
    !["/kt_launch_test", "/kt_courier_test"].includes(url.pathname) ||
    !["localhost", "127.0.0.1"].includes(url.hostname)
  ) {
    throw new Error("Isolated disposable CI or launch PostgreSQL database required.");
  }
}
import {
  approveControlledAcceptanceWindow,
  consumeControlledAcceptanceSlot,
  evaluateControlledAcceptanceAccess,
  executeWithControlledAcceptanceCourierSlot,
  getControlledAcceptanceStatus,
  requestControlledAcceptanceWindow,
  revokeControlledAcceptanceWindow,
} from "@/lib/payments/controlled-acceptance.service";

const SHA = "e55900617c757e295e7840c85a5e5ab59630802b";

describe("real PostgreSQL controlled production acceptance concurrency & durability", () => {
  const ids = {
    maker: "",
    checker: "",
    customer: "",
    storeOwner: "",
    storeId: "",
  };

  const prodEnv = {
    NODE_ENV: "production",
    KT_DATABASE_CLASSIFICATION: "production",
    KT_COMMERCE_ENABLED: "false",
    PAYSTACK_MODE: "live",
    PAYSTACK_SECRET_KEY: "sk_live_pg_controlled_test",
    PAYMENT_APP_ORIGIN: "https://ktcouriers.com",
    RAILWAY_GIT_COMMIT_SHA: SHA,
  };

  beforeAll(async () => {
    requireDisposableIntegrationDb();
    const salt = randomUUID();
    const [maker, checker, customer, storeOwner] = await Promise.all([
      prisma.user.create({
        data: { email: `ctrl-maker-${salt}@example.test`, role: "SUPER_ADMIN", status: "ACTIVE" },
      }),
      prisma.user.create({
        data: { email: `ctrl-checker-${salt}@example.test`, role: "ADMIN", status: "ACTIVE" },
      }),
      prisma.user.create({
        data: { email: `ctrl-customer-${salt}@example.test`, role: "CUSTOMER", status: "ACTIVE" },
      }),
      prisma.user.create({
        data: { email: `ctrl-store-${salt}@example.test`, role: "STORE", status: "ACTIVE" },
      }),
    ]);
    const store = await prisma.store.create({
      data: {
        ownerUserId: storeOwner.id,
        name: `Ctrl Store ${salt.slice(0, 8)}`,
        slug: `ctrl-store-${salt.slice(0, 12)}`,
        status: "ACTIVE",
        addressLine1: "123 Loop Street",
        city: "Cape Town",
        province: "WC",
        postalCode: "8001",
      },
    });
    ids.maker = maker.id;
    ids.checker = checker.id;
    ids.customer = customer.id;
    ids.storeOwner = storeOwner.id;
    ids.storeId = store.id;
  });

  beforeEach(async () => {
    await prisma.systemSetting.deleteMany({
      where: { key: "kt_controlled_production_acceptance_window" },
    });
  });

  afterAll(async () => {
    await prisma.systemSetting.deleteMany({
      where: { key: "kt_controlled_production_acceptance_window" },
    });
    await prisma.$disconnect();
  });

  it("enforces atomic maxOrders=5 under concurrent PostgreSQL slot claims, replay conflicts, and post-commit recovery", async () => {
    const now = new Date();
    const pending = await requestControlledAcceptanceWindow(
      {
        actorUserId: ids.maker,
        operationId: `pg-req-${randomUUID()}`,
        requestReason: "Real PostgreSQL Phase 3 bounded acceptance concurrency check",
        allowedUserIds: [ids.customer],
        allowedStoreIds: [ids.storeId],
        maxAmountCents: 15_000,
        maxOrders: 5,
        durationMinutes: 60,
      },
      { now, env: prodEnv },
    );

    await approveControlledAcceptanceWindow(
      {
        actorUserId: ids.checker,
        operationId: `pg-app-${randomUUID()}`,
        windowId: pending.windowId,
      },
      { now, env: prodEnv },
    );

    // 8 parallel claims racing for maxOrders = 5 -> exactly 5 win cleanly, 3 reject cleanly
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, idx) =>
        consumeControlledAcceptanceSlot(
          {
            userId: ids.customer,
            storeIds: [ids.storeId],
            amountCents: 2500,
            currency: "ZAR",
            kind: "COURIER_ORDER",
            subjectId: `pg-ord-${idx}`,
            reference: `KT-PG-${idx}`,
            operationId: `pg-op-${idx}`,
          },
          { now, env: prodEnv },
        ),
      ),
    );

    const fulfilled = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof consumeControlledAcceptanceSlot>>> => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(fulfilled).toHaveLength(5);
    expect(rejected).toHaveLength(3);
    for (const r of rejected) {
      expect(r.reason).toMatchObject({ code: "CONTROLLED_ACCEPTANCE_ORDER_LIMIT_REACHED" });
    }

    const status = await getControlledAcceptanceStatus({ now, env: prodEnv });
    expect(status.window?.ordersUsed).toBe(5);
    expect(status.window?.status).toBe("EXHAUSTED");

    // Replaying an exact winner operation succeeds idempotently even while EXHAUSTED
    const winnerSubject = status.window?.consumedSubjects[0];
    expect(winnerSubject).toBeDefined();
    const winnerIdx = Number(winnerSubject?.subjectId.replace("pg-ord-", "") ?? "0");
    const replay = await consumeControlledAcceptanceSlot(
      {
        userId: ids.customer,
        storeIds: [ids.storeId],
        amountCents: 2500,
        currency: "ZAR",
        kind: "COURIER_ORDER",
        subjectId: `pg-ord-${winnerIdx}`,
        reference: `KT-PG-${winnerIdx}`,
        operationId: `pg-op-${winnerIdx}`,
      },
      { now, env: prodEnv },
    );
    expect(replay.replayed).toBe(true);

    // Replaying same operationId with tampered amount throws 409 CONFLICT
    await expect(
      consumeControlledAcceptanceSlot(
        {
          userId: ids.customer,
          storeIds: [ids.storeId],
          amountCents: 9999,
          currency: "ZAR",
          kind: "COURIER_ORDER",
          subjectId: `pg-ord-${winnerIdx}`,
          reference: `KT-PG-${winnerIdx}`,
          operationId: `pg-op-${winnerIdx}`,
        },
        { now, env: prodEnv },
      ),
    ).rejects.toMatchObject({ status: 409, code: "CONTROLLED_ACCEPTANCE_CONFLICT" });

    // Revoke kills further access immediately
    const revoked = await revokeControlledAcceptanceWindow(
      {
        actorUserId: ids.maker,
        operationId: `pg-rev-${randomUUID()}`,
        windowId: pending.windowId,
        revokeReason: "Concurrency drill complete",
      },
      { now },
    );
    expect(revoked.status).toBe("REVOKED");
    const afterRevoke = await evaluateControlledAcceptanceAccess(
      { userId: ids.customer, storeIds: [ids.storeId], amountCents: 1000 },
      { now, env: prodEnv },
    );
    expect(afterRevoke).toMatchObject({ eligible: false, reason: "CONTROLLED_ACCEPTANCE_REVOKED" });
  });

  it("preserves consumed slot when order committed in DB before post-work failure and releases on genuine rollback", async () => {
    const now = new Date();
    const pending = await requestControlledAcceptanceWindow(
      {
        actorUserId: ids.maker,
        operationId: `pg-rec-req-${randomUUID()}`,
        requestReason: "Verify post-commit binding durability",
        allowedUserIds: [ids.customer],
        maxAmountCents: 10_000,
        maxOrders: 2,
      },
      { now, env: prodEnv },
    );
    await approveControlledAcceptanceWindow(
      { actorUserId: ids.checker, operationId: `pg-rec-app-${randomUUID()}`, windowId: pending.windowId },
      { now, env: prodEnv },
    );

    // Genuine error before commit releases capacity
    await expect(
      executeWithControlledAcceptanceCourierSlot(
        {
          userId: ids.customer,
          amountCents: 2000,
          slotKey: "quote:rollback-1",
          reference: "rollback-1",
          operationId: "op-rollback-1",
          verifyCommittedSubject: async () => null,
        },
        async () => {
          throw new Error("Simulated validation rollback");
        },
        { now, env: prodEnv },
      ),
    ).rejects.toThrow("Simulated validation rollback");

    let status = await getControlledAcceptanceStatus({ now, env: prodEnv });
    expect(status.window?.ordersUsed).toBe(0);

    // Error after DB commit preserves capacity and binds committed subjectId cleanly
    await expect(
      executeWithControlledAcceptanceCourierSlot(
        {
          userId: ids.customer,
          amountCents: 2000,
          slotKey: "quote:committed-1",
          reference: "committed-1",
          operationId: "op-committed-1",
          verifyCommittedSubject: async () => ({ id: "ord-pg-committed-1", orderNumber: "KT-PG-C1" }),
        },
        async () => {
          throw new Error("Simulated post-commit response interruption");
        },
        { now, env: prodEnv },
      ),
    ).rejects.toThrow("Simulated post-commit response interruption");

    status = await getControlledAcceptanceStatus({ now, env: prodEnv });
    expect(status.window?.ordersUsed).toBe(1);
    expect(status.window?.consumedSubjects[0]).toMatchObject({
      subjectId: "ord-pg-committed-1",
      bindingState: "COMMITTED",
    });
  });
});
