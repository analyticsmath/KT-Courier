import { Prisma } from "@prisma/client";
import { beforeEach, expect, it, vi } from "vitest";
const canonical = vi.hoisted(() => vi.fn());
vi.mock("@/lib/promoters/canonical-reconciliation", () => ({ canonicalPromoterQualification: canonical }));
import { supplementalFundingValidity } from "@/lib/promoters/supplemental-funding-validity";
const dec = (n: number) => new Prisma.Decimal(n);
const source = (id: string) => ({ id, status: "RELEASED", paymentId: "payment-" + id, attribution: { status: "QUALIFIED" } });
const db = { promoterQualification: { findMany: vi.fn() }, payment: { findUnique: vi.fn() } };
const tx = db as unknown as Prisma.TransactionClient;
const funding = [{ sourceQualificationId: "sale1" }, { sourceQualificationId: "sale2" }];
beforeEach(() => { vi.resetAllMocks(); db.promoterQualification.findMany.mockResolvedValue([source("sale1"), source("sale2")]); db.payment.findUnique.mockResolvedValue({ totalRefundedAmount: dec(0), totalRefundReservedAmount: dec(0), disputes: [] }); canonical.mockResolvedValue(true); });
it("requires every pooled funding source to remain canonically paid", async () => {
  expect(await supplementalFundingValidity(tx, funding)).toBe("VALID");
  expect(canonical).toHaveBeenCalledTimes(2);
  canonical.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  expect(await supplementalFundingValidity(tx, funding)).toBe("BLOCKED");
});
it("reverses the complete award when one source has a confirmed financial loss", async () => {
  db.payment.findUnique.mockResolvedValueOnce({ totalRefundedAmount: dec(0), totalRefundReservedAmount: dec(0), disputes: [] }).mockResolvedValueOnce({ totalRefundedAmount: dec(5), totalRefundReservedAmount: dec(0), disputes: [] });
  expect(await supplementalFundingValidity(tx, funding)).toBe("INVALID");
});
it("blocks missing or temporarily reserved funding and distinguishes invalidation from absence", async () => {
  db.promoterQualification.findMany.mockResolvedValueOnce([source("sale1")]);
  expect(await supplementalFundingValidity(tx, funding)).toBe("BLOCKED");
  expect(await supplementalFundingValidity(tx, [{ sourceQualificationId: null }])).toBe("BLOCKED");
  db.promoterQualification.findMany.mockResolvedValueOnce([source("sale1"), { ...source("sale2"), status: "REVERSED" }]);
  expect(await supplementalFundingValidity(tx, funding)).toBe("INVALID");
});
