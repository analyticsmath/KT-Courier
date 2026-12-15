import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { isSafeLocalTestDatabaseUrl } from "@/lib/testing/safe-postgres-validator";

// This concurrency proof writes only its own uniquely named setting in an
// explicitly disposable local/CI database, never a production control record.
if (!isSafeLocalTestDatabaseUrl(process.env.DATABASE_URL)) {
  throw new Error("Commercial scope snapshot verification requires an explicitly disposable local or CI PostgreSQL database.");
}

describe("Serializable commercial approval snapshot locking", () => {
  it("aborts an old snapshot when an approval changes before the locking read", async () => {
    const key = `test.commercial_scope_snapshot.${randomUUID()}`;
    await prisma.systemSetting.create({
      data: { key, label: "Isolated scope snapshot regression", type: "JSON", value: { version: 2 } },
    });
    let announceSnapshot!: () => void;
    let resumeRead!: () => void;
    const snapshotTaken = new Promise<void>(resolve => { announceSnapshot = resolve; });
    const writerCommitted = new Promise<void>(resolve => { resumeRead = resolve; });
    const staleReader = prisma.$transaction(async tx => {
      const before = await tx.systemSetting.findUniqueOrThrow({ where: { key } });
      expect(before.value).toEqual({ version: 2 });
      announceSnapshot();
      await writerCommitted;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
      await tx.$executeRaw`SELECT "key" FROM "SystemSetting" WHERE "key" = ${key} FOR UPDATE`;
      return "STALE_SNAPSHOT_ACCEPTED";
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 10_000 })
      .then(value => ({ value, error: null }), error => ({ value: null, error }));
    try {
      await snapshotTaken;
      await prisma.systemSetting.update({ where: { key }, data: { value: { version: 3 } } });
      resumeRead();
      const outcome = await staleReader;
      expect(outcome.value).toBeNull();
      expect(outcome.error).not.toBeNull();
      const error = outcome.error as { code?: string; meta?: { code?: string }; message?: string };
      const serializationFailure = [error.code, error.meta?.code].some(code => code === "40001" || code === "P2034")
        || /serializ|concurrent update/i.test(error.message ?? "");
      expect(serializationFailure).toBe(true);
      expect((await prisma.systemSetting.findUniqueOrThrow({ where: { key } })).value).toEqual({ version: 3 });
    } finally {
      resumeRead();
      await staleReader;
      await prisma.systemSetting.delete({ where: { key } });
    }
  }, 15_000);
});
