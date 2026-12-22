import { expect, it } from "vitest";
import { phase25User, withDisposablePhase25Scenario } from "./phase25-scenario-support";
import { PromoterLifecycleService } from "@/lib/promoters/lifecycle.service";
import { assertPromotersProductionReady } from "@/lib/promoters/production-readiness";

it("deduplicates application operations and rejects conflicting payloads without duplicating evidence", () => withDisposablePhase25Scenario(async (db, marker) => {
  const user = await phase25User(db, marker);
  const service = new PromoterLifecycleService(db);
  const input = { userId: user.id, legalName: "Disposable legal name", operationId: `${marker}-apply` };
  const original = await service.submitPromoterApplication(input);
  expect((await service.submitPromoterApplication(input)).id).toBe(original.id);
  await expect(service.submitPromoterApplication({ ...input, legalName: "Different name" })).rejects.toMatchObject({ code: "PROMOTER_INVALID_COMMAND" });
  expect(await db.promoterAccount.count({ where: { userId: user.id } })).toBe(1);
  const events = await db.promoterEventIntent.findMany({ where: { aggregateReference: original.publicReference } });
  expect(events).toHaveLength(1);
  expect(JSON.stringify(events[0].safePayload)).not.toContain(user.email);
  expect(JSON.stringify(events[0].safePayload)).not.toContain(input.legalName);
  expect(() => assertPromotersProductionReady()).toThrow(/CONSOLIDATED_VALIDATION_NOT_APPROVED/);
}));
