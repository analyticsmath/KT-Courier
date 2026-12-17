import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  cursor: vi.fn(), advance: vi.fn(), attributions: vi.fn(), orders: vi.fn(), courier: vi.fn(), observe: vi.fn(),
}));
vi.mock("@/lib/db/prisma", () => ({ prisma: { systemSetting: { findUnique: h.cursor, upsert: h.advance }, promoterAttribution: { findMany: h.attributions }, order: { findMany: h.orders } } }));
vi.mock("@/lib/promoters/qualification-authorities", () => ({ createPromoterQualificationAuthorities: () => ({ courierOrder: h.courier }) }));
vi.mock("@/lib/promoters/qualification-earning.service", () => ({ observePromoterQualificationEvidence: h.observe }));
import { discoverPromoterQualifications } from "@/lib/promoters/qualification-discovery";
const moment = new Date("2026-12-10T10:00:00Z");
beforeEach(() => {
  vi.resetAllMocks();
  h.cursor.mockResolvedValue({ value: "prior" });
  h.attributions.mockResolvedValue([{ id: "target", customerUserId: "customer", subjectType: "CUSTOMER", attributedAt: new Date("2026-12-09"), expiresAt: new Date("2026-12-15"), programVersion: { qualifyingEventType: "CUSTOMER_FIRST_COMPLETED_SETTLED_COURIER_ORDER" } }]);
  h.orders.mockResolvedValue([{ id: "newer" }, { id: "earlier" }]);
  h.courier.mockImplementation(async (id: string) => id === "earlier" ? { id, paymentId: "earliest-payment", ledgerJournalId: "ledger", completedAt: moment } : { id, paymentId: "later-payment", ledgerJournalId: "ledger", completedAt: new Date(moment.getTime() + 1000) });
});
describe("KT50 canonical discovery", () => {
  it("chooses the earliest settled event and advances the persistent cursor", async () => {
    await expect(discoverPromoterQualifications(1)).resolves.toEqual({ examined: 1, observed: 1, failed: 0 });
    expect(h.attributions).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: { gt: "prior" }, qualifications: { none: {} } }) }));
    expect(h.observe).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ attributionId: "target", courierOrderId: "earlier", paymentId: "earliest-payment" }));
    expect(h.advance).toHaveBeenCalledWith(expect.objectContaining({ update: { value: "target" } }));
  });
  it("skips orders without ledger evidence and wraps the cursor", async () => {
    h.courier.mockResolvedValue({ id: "earlier", paymentId: "p", ledgerJournalId: null, completedAt: moment });
    await expect(discoverPromoterQualifications(10)).resolves.toMatchObject({ observed: 0, failed: 0 });
    expect(h.observe).not.toHaveBeenCalled();
    expect(h.advance).toHaveBeenCalledWith(expect.objectContaining({ update: { value: "" } }));
  });
});
