import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";

/** Reuse the shared PostgreSQL event-intent authority. These domain events
 * are evidence, not a claim that a notification route has been approved. */
export class AdvertisingDurableOutbox {
  constructor(private readonly db: Pick<Prisma.TransactionClient, "notificationEventIntent"> = prisma) {}

  async append(input: Readonly<{
    eventType: "ADVERTISING_CAMPAIGN_VERSION_CREATED" | "ADVERTISING_CAMPAIGN_ACTIVATED";
    aggregateReference: string;
    operationId: string;
    campaignVersionId: string;
  }>): Promise<void> {
    const operationId = `advertising:${input.operationId}`;
    const existing = await this.db.notificationEventIntent.upsert({
      where: { operationId },
      update: {},
      create: {
        sourceAuthority: "ADVERTISING",
        eventType: input.eventType,
        aggregateReference: input.aggregateReference,
        operationId,
        safePayload: { campaignVersionId: input.campaignVersionId },
      },
    });
    if (existing.sourceAuthority !== "ADVERTISING" || existing.eventType !== input.eventType || existing.aggregateReference !== input.aggregateReference ||
        !existing.safePayload || Array.isArray(existing.safePayload) || typeof existing.safePayload !== "object" || existing.safePayload.campaignVersionId !== input.campaignVersionId) {
      throw new Error("Advertising event operation conflicts with committed evidence.");
    }
  }
}
