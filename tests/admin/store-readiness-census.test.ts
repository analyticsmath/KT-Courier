import { describe, it, expect, vi } from "vitest";
import { classifyCensusStore, matchesCensusFilter, parseCensusFilter, storeReadinessCensusCsv, readStoreReadinessCensus } from "@/lib/admin/store-readiness-census";
import { prisma } from "@/lib/db/prisma";

type Store = Parameters<typeof classifyCensusStore>[0];
const now = new Date("2026-12-23T10:00:00Z");
const facts = { identity: false, operationalPolicy: false, commission: false, globalRevision: 1, offers: { published: 0, searchable: 0, current: 0, sellable: 0 }, discoverable: false, now };
const createStore = (id: string, overrides: Partial<Store> = {}) => ({
  id, slug: id, name: "Fixture", status: "PENDING", isQaAcceptance: false,
  contactName: "Fixture contact", contactEmail: "private-fixture@example.test", contactPhone: "+27820001234", addressLine1: "private fixture address",
  operatingHours: null, defaultPickupAddress: null, savedAddresses: [],
  ownerUser: { status: "ACTIVE", emailVerifiedAt: now },
  commerceReadinessRevision: 1, checkoutCertification: null, storefrontDocument: null, ...overrides,
} as Store);

describe("fleet-wide store readiness census", () => {
  it("distinguishes legacy-only collection from missing certification and never returns contact details", () => {
    const row = classifyCensusStore(createStore("s1"), facts);
    expect(row.blockers).toEqual(expect.arrayContaining(["Saved collection address missing", "Legacy business address only; select and confirm a collection address", "Independent route and checkout certification missing", "Public storefront projection missing"]));
    expect(row.contactStatus).toBe("OWNER_EMAIL_VERIFIED");
    expect(row.repairHref).toBe("/admin/stores/s1");
    expect(JSON.stringify(row)).not.toContain("private-fixture");
    expect(JSON.stringify(row)).not.toContain("private fixture address");
    expect(matchesCensusFilter(row, "EXCEPTIONS")).toBe(true);
    expect(matchesCensusFilter(row, "PUBLIC")).toBe(false);
  });
  it("distinguishes a conflicting paid subscription from an invalid or ambiguous commission", () => {
    for (const [commissionStatus, reason] of [
      ["ENTITLEMENT_MISMATCH", "Paid subscription requires a different commission agreement"],
      ["AGREEMENT_INVALID", "Seller commission terms require review (8–10% merchandise subtotal)"],
      ["AMBIGUOUS", "Multiple eligible seller commission agreements; resolve competing versions"],
    ] as const) {
      const row = classifyCensusStore(createStore("s1"), { ...facts, commissionStatus });
      expect(row.blockers).toContain(reason);
    }
  });
  it.each([
    [{ published: 2, searchable: 0, current: 0, sellable: 0 }, "No active searchable product documents"],
    [{ published: 2, searchable: 1, current: 0, sellable: 0 }, "No searchable offer matches its current price and enabled category module"],
    [{ published: 2, searchable: 3, current: 1, sellable: 0 }, "No current offer has enough stock at an active location for its minimum quantity"],
  ] as const)("reports the precise catalogue blocker and exports the same evidence for %j", (offers, reason) => {
    const row = classifyCensusStore(createStore("s1"), { ...facts, offers });
    expect(row.blockers).toContain(reason);
    expect(row.blockers).not.toContain("No published products available");
    expect(storeReadinessCensusCsv([row], now.toISOString())).toContain(
      `"${offers.published}","${offers.searchable}","${offers.current}","${offers.sellable}"`
    );
  });
  it("does not mix QA or disabled accounts into the commercial exception count", () => {
    const qa = classifyCensusStore(createStore("qa", { isQaAcceptance: true }), facts);
    const disabled = classifyCensusStore(createStore("disabled", { status: "DISABLED" }), facts);
    expect(matchesCensusFilter(qa, "QA")).toBe(true);
    expect(matchesCensusFilter(disabled, "DISABLED")).toBe(true);
    expect(matchesCensusFilter(qa, "EXCEPTIONS")).toBe(false);
    expect(matchesCensusFilter(disabled, "EXCEPTIONS")).toBe(false);
    expect(parseCensusFilter("unknown")).toBe("EXCEPTIONS");
  });
  it("includes follow-ups from midnight SAST through overdue days, excluding disabled and QA stores", () => {
    const followUp = { assigned: true, contactStatus: "AWAITING_OWNER", nextContactDate: "2026-12-24" };
    const at = (time: string, overrides: Partial<Store> = {}) =>
      classifyCensusStore(createStore("scheduled", overrides), { ...facts, followUp, now: new Date(time) });
    const filter = parseCensusFilter("FOLLOW_UP_DUE");
    expect(filter).toBe("FOLLOW_UP_DUE");
    expect(matchesCensusFilter(at("2026-12-23T21:59:59Z"), filter)).toBe(false);
    const midnight = at("2026-12-23T22:00:00Z");
    expect(matchesCensusFilter(midnight, filter)).toBe(true);
    expect(storeReadinessCensusCsv([midnight], now.toISOString())).toContain('"2026-12-24","true"');
    const later = "2026-12-30T01:00:00Z";
    expect(matchesCensusFilter(at(later), filter)).toBe(true);
    expect(matchesCensusFilter(at(later, { status: "DISABLED" }), filter)).toBe(false);
    expect(matchesCensusFilter(at(later, { isQaAcceptance: true }), filter)).toBe(false);
    expect(matchesCensusFilter(classifyCensusStore(createStore("unscheduled"), facts), filter)).toBe(false);
  });

  it("protects spreadsheet exports and keeps the timestamp on each row", () => {
    const row = classifyCensusStore(createStore("s1", { slug: '=HYPERLINK("example")' }), { ...facts, followUp: { assigned: true, contactStatus: "AWAITING_OWNER" } });
    const csv = storeReadinessCensusCsv([row], now.toISOString());
    expect(csv).toContain("'=HYPERLINK");
    expect(csv).toContain(now.toISOString());
    expect(csv).toContain('"outreach_status","follow_up_assigned"');
    expect(csv).toContain('"AWAITING_OWNER","true"');
    expect(csv).not.toContain("private-fixture");
  });
  it("scans beyond the first 100 records and retains only the requested page with exact overlapping counts", async () => {
    const stores = Array.from({ length: 105 }, (_, n) => createStore(`store-${String(n).padStart(3,"0")}`));
    stores[101].isQaAcceptance = true;
    stores[102].status = "DISABLED";
    const tx = {
      systemSetting: { findUnique: vi.fn().mockResolvedValue(null) },
      storeOrderOperationalPolicy: { findFirst: vi.fn().mockResolvedValue(null) },
      store: { findMany: vi.fn().mockResolvedValueOnce(stores.slice(0,100)).mockResolvedValueOnce(stores.slice(100)) },
      storeSellerLegalIdentity: { findMany: vi.fn().mockResolvedValue([]) },
      commissionPlan: { findMany: vi.fn().mockResolvedValue([]) },
      subscriptionEntitlementGrant: { findMany: vi.fn().mockResolvedValue([]) },
      $queryRaw: vi.fn().mockResolvedValue([]),
    };
    const transaction = vi.spyOn(prisma, "$transaction").mockImplementation((async (fn: (client: unknown) => Promise<unknown>) => fn(tx)) as never);
    const result = await readStoreReadinessCensus({ filter: "EXCEPTIONS", page: 5, pageSize: 25 });
    expect(result.counts).toMatchObject({ total: 105, qa: 1, disabled: 1, exceptions: 103, pending: 103, public: 0 });
    expect(result.rows.map(row => row.storeId)).toEqual(["store-100","store-103","store-104"]);
    expect(result.reasons.find(r => r.reason === "Saved collection address missing")?.count).toBe(103);
    expect(tx.store.findMany.mock.calls[1][0].where).toEqual({ id: { gt: "store-099" } });
    expect(transaction.mock.calls[0][1]).toMatchObject({ isolationLevel: "RepeatableRead" });

    // Active-only totals must cover the selected cohort across all pages.
    for (const index of [0, 101, 104]) stores[index].status = "ACTIVE";
    tx.store.findMany.mockResolvedValueOnce(stores.slice(0,100)).mockResolvedValueOnce(stores.slice(100));
    const active = await readStoreReadinessCensus({ filter: parseCensusFilter("ACTIVE"), page: 2, pageSize: 1 });
    expect(active.counts).toMatchObject({ active: 2, exceptions: 103 });
    expect(active.total).toBe(2);
    expect(active.rows.map(row => row.storeId)).toEqual(["store-104"]);
    expect(active.reasons.find(r => r.reason === "No published products available")?.count).toBe(2);
  });
});
