import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { prisma } from "@/lib/db/prisma";
import { createSandboxGatewayVerification, settleSandboxGatewayVerification, SANDBOX_PLATFORM_ACCOUNTS } from "@/lib/payments/sandbox-acceptance.service";
import type { PaystackClient } from "@/lib/payments/providers/paystack/paystack-client";

/** Run as a dedicated CI step immediately after migrations, before any other
 * application fixture can pre-create the sandbox wallet and mask bootstrap bugs. */
describe("first Paystack sandbox verification on a freshly migrated database", () => {
  it("creates a correctly isolated wallet, posts one receipt, and preserves commercial balances", async () => {
    const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/no-db");
    if (process.env.KT_ALLOW_ISOLATED_POSTGRES_TESTS !== "1" || process.env.KT_NETWORK_DISABLED !== "true" ||
        !["localhost", "127.0.0.1"].includes(url.hostname) || url.pathname !== "/kt_launch_test") {
      throw new Error("Fresh disposable kt_launch_test PostgreSQL required.");
    }
    const walletKey = { ownerType: "PLATFORM" as const, ownerId: SANDBOX_PLATFORM_ACCOUNTS.walletOwnerId, currency: "ZAR" as const };
    expect(await prisma.wallet.findUnique({ where: { ownerType_ownerId_currency: walletKey } })).toBeNull();
    const actor = await prisma.user.create({ data: { email: `cold-paystack-${randomUUID()}@example.test`, role: "SUPER_ADMIN", status: "ACTIVE", emailVerifiedAt: new Date() } });
    const env = {
      NODE_ENV: "test",
      PAYSTACK_ACCEPTANCE_SANDBOX_ENABLED: "true",
      PAYSTACK_ACCEPTANCE_SANDBOX_SECRET_KEY: "sk_test_fresh_disposable_secret_1234",
      PAYMENT_APP_ORIGIN: "https://ktcouriers.test",
      RAILWAY_GIT_COMMIT_SHA: "1234567890123456789012345678901234567890",
    };
    const fakeClient = {
      initializeTransaction: async ({ reference }: { reference: string }) => ({ reference, authorization_url: `https://checkout.paystack.com/${reference}` }),
      verifyTransaction: async (reference: string) => ({ id: 987654321, reference, amount: 1000, currency: "ZAR", domain: "test", status: "success", paid_at: new Date().toISOString(), customer: { email: actor.email } }),
    } as unknown as PaystackClient;
    const commercialAccounts = () => prisma.ledgerAccount.findMany({ where: { wallet: { ownerType: "PLATFORM", ownerId: "platform" } }, select: { id: true, currentBalance: true }, orderBy: { id: "asc" } });
    const beforeCommercial = await commercialAccounts();
    const created = await createSandboxGatewayVerification(actor, randomUUID(), { env, clientOverride: fakeClient });
    expect(created.status).toBe("CHECKOUT_READY");
    const opts = { actorId: actor.id, refresh: true, env, clientOverride: fakeClient };
    const verified = await settleSandboxGatewayVerification(created.reference, opts);
    expect(verified).toMatchObject({ status: "SUCCEEDED", providerDomain: "test", amount: "10.00" });
    expect(verified?.ledgerJournalId).toBeTruthy();
    expect((await prisma.wallet.findUniqueOrThrow({ where: { ownerType_ownerId_currency: walletKey } })).isQaIsolated).toBe(true);
    const journal = await prisma.ledgerJournal.findUniqueOrThrow({ where: { id: verified!.ledgerJournalId! }, include: { entries: { include: { account: { include: { wallet: true } } } } } });
    expect(journal.totalDebits.toFixed(2)).toBe("10.00");
    expect(journal.totalCredits.toFixed(2)).toBe("10.00");
    expect(journal.entries.every(entry => entry.account.wallet.isQaIsolated && entry.account.wallet.ownerId === walletKey.ownerId)).toBe(true);
    expect(await commercialAccounts()).toEqual(beforeCommercial);
    expect(await settleSandboxGatewayVerification(created.reference, opts)).toEqual(verified);
    expect(await prisma.paymentReleaseProvenance.count({ where: { paymentReference: created.reference } })).toBe(1);
    expect(await prisma.ledgerJournal.count({ where: { correlationId: created.reference } })).toBe(1);
  });
});
