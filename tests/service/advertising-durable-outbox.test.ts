import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { AdvertisingDurableOutbox } from "@/lib/advertising/durable-outbox";

describe("advertising event durability", () => {
  const event = { eventType: "ADVERTISING_CAMPAIGN_ACTIVATED" as const, aggregateReference: "campaign-1", operationId: "activate-1", campaignVersionId: "version-1" };
  it("uses the DB transaction authority, idempotently, without swallowing errors", async () => {
    const upsert = vi.fn(async ({ create }) => create);
    const outbox = new AdvertisingDurableOutbox({ notificationEventIntent: { upsert } } as unknown as Prisma.TransactionClient);
    await outbox.append(event);
    await outbox.append(event);
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ where: { operationId: "advertising:activate-1" }, update: {}, create: expect.objectContaining({ sourceAuthority: "ADVERTISING", aggregateReference: "campaign-1" }) }));
    upsert.mockRejectedValueOnce(new Error("database unavailable"));
    await expect(outbox.append(event)).rejects.toThrow("database unavailable");
  });
  it("rejects reusing an operation for different evidence", async () => {
    const upsert = vi.fn(async ({ create }) => ({ ...create, safePayload: { campaignVersionId: "other" } }));
    const outbox = new AdvertisingDurableOutbox({ notificationEventIntent: { upsert } } as unknown as Prisma.TransactionClient);
    await expect(outbox.append(event)).rejects.toThrow("conflicts");
  });
});
