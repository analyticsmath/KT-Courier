import { expect, it, vi } from "vitest";
vi.mock("@/lib/promoters/production-readiness", () => ({
  resolvePromotersGovernedReady: vi.fn().mockResolvedValue(true),
  assertPromotersProductionReady: vi.fn(),
}));
import { PromoterTeamQualificationService } from "@/lib/promoters/team-qualification.service";

it("does not freeze incomplete monthly qualifications", async () => {
  const transaction = vi.fn();
  const service = new PromoterTeamQualificationService({ $transaction: transaction });
  await expect(service.evaluatePeriod({ periodKey: new Date().toISOString().slice(0, 7), operationId: "future-period-1" })).rejects.toThrow("completed calendar month");
  expect(transaction).not.toHaveBeenCalled();
});

it("deduplicates overlapping legacy team edges rather than inflating qualification metrics", async () => {
  const query = vi.fn().mockResolvedValueOnce([{ childPromoterAccountId: "child" }, { childPromoterAccountId: "child" }]).mockResolvedValue([]);
  const accounts = vi.fn().mockResolvedValue([{ publicReference: "CHILD" }]);
  const service = new PromoterTeamQualificationService({ promoterTeamEdge: { findMany: query }, promoterAccount: { findMany: accounts } });
  await expect(service.team("version", "root")).resolves.toMatchObject({ members: [{ publicReference: "CHILD" }] });
  expect(accounts).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ["child"] } } }));
});
