import { Prisma } from "@prisma/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  storeFindMany: vi.fn(),
  storeFindUnique: vi.fn(),
  storeFindFirst: vi.fn(),
  userFindUnique: vi.fn(),
  reviewAggregate: vi.fn(),
  modifierLinksFindMany: vi.fn(),
  systemSettingFindUnique: vi.fn(),
  systemSettingFindMany: vi.fn(),
  systemSettingCount: vi.fn(),
  systemSettingCreate: vi.fn(),
  privateMediaFindUnique: vi.fn(),
  sellerIdentityFindFirst: vi.fn(),
  sellerIdentityFindMany: vi.fn(),
  adminLogCreate: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

vi.mock("@/lib/db/prisma", () => {
  const txClient = {
    $queryRaw: mocks.queryRaw,
    store: {
      findFirst: mocks.storeFindFirst,
      findMany: mocks.storeFindMany,
      findUnique: mocks.storeFindUnique,
    },
    user: { findUnique: mocks.userFindUnique },
    systemSetting: {
      findUnique: mocks.systemSettingFindUnique,
      findMany: mocks.systemSettingFindMany,
      count: mocks.systemSettingCount,
      create: mocks.systemSettingCreate,
    },
    privateMediaObject: { findFirst: mocks.privateMediaFindUnique, findUnique: mocks.privateMediaFindUnique },
    storeSellerLegalIdentity: {
      findFirst: mocks.sellerIdentityFindFirst,
      findMany: mocks.sellerIdentityFindMany,
    },
    adminActivityLog: { create: mocks.adminLogCreate },
  };
  return {
    prisma: {
      ...txClient,
      marketplaceStoreReview: { aggregate: mocks.reviewAggregate },
      storeOfferModifierGroup: { findMany: mocks.modifierLinksFindMany },
      $transaction: vi.fn(async (fn: (tx: typeof txClient) => Promise<unknown>) => fn(txClient)),
    },
  };
});

import { StoreSellerIdentityForm } from "@/components/store/StoreSellerIdentityForm";
import { submitStoreSellerIdentity } from "@/lib/services/store-seller-identity.service";
import { getStorefrontStore, listStorefrontStores } from "@/lib/services/storefront-catalog.service";
import { StoreSellerIdentityProposalSchema } from "@/lib/validation/store-seller-identity";

const sampleHours = {
  timezone: "Africa/Johannesburg",
  days: {
    monday: { closed: false, open: "08:00", close: "17:00" },
    tuesday: { closed: false, open: "08:00", close: "17:00" },
    wednesday: { closed: false, open: "08:00", close: "17:00" },
    thursday: { closed: false, open: "08:00", close: "17:00" },
    friday: { closed: false, open: "08:00", close: "17:00" },
    saturday: { closed: false, open: "09:00", close: "13:00" },
    sunday: { closed: true },
  },
};

describe("P1-04 storefront trading hours and zero-friction unregistered seller identity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("loads Store.operatingHours in real public storefront queries (listStorefrontStores and getStorefrontStore)", async () => {
    const storeRow = {
      storePublicReference: "STR-PAMMY-1",
      slug: "pammy-bakes",
      name: "Pammy Bakes",
      shortDescription: "Fresh loaves and pastries.",
      logoMediaReference: null,
      heroMediaReference: null,
      publicCategoryCodes: [],
      fulfilmentModes: ["STORE_PICKUP"],
      serviceAreaReferences: [],
      publishedOfferCount: 2,
      sourceUpdatedAt: new Date("2026-11-30T10:00:00Z"),
      operatingHours: sampleHours,
    };
    mocks.queryRaw
      .mockResolvedValueOnce([storeRow]) // listStorefrontStores
      .mockResolvedValueOnce([storeRow]) // getStorefrontStore -> StorefrontStoreDocument
      .mockResolvedValueOnce([]) // loadStorefrontDocuments
      .mockResolvedValueOnce([]); // getStorefrontStoreCategories
    mocks.storeFindMany.mockResolvedValueOnce([{ slug: "pammy-bakes", operatingHours: sampleHours }]);
    mocks.storeFindUnique.mockResolvedValueOnce({ operatingHours: sampleHours });
    mocks.reviewAggregate.mockResolvedValueOnce({ _avg: { rating: 4.5 }, _count: { rating: 2 } });

    const listed = await listStorefrontStores({ limit: 10 });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.scheduleStatus).toBe("TRADING_HOURS_CONFIGURED");
    expect((listed[0] as { operatingHoursSummary?: string | null })?.operatingHoursSummary).toContain("08:00");

    const detail = await getStorefrontStore("pammy-bakes");
    expect(detail).not.toBeNull();
    expect(detail).toMatchObject({ ratingAverage: 4.5, ratingCount: 2 });
    expect(mocks.reviewAggregate).toHaveBeenCalledWith(expect.objectContaining({ where: { marketplaceStoreOrder: expect.objectContaining({ operationalScope: "LIVE", isQaAcceptance: false, store: { slug: "pammy-bakes", status: "ACTIVE", isQaAcceptance: false } }) }}));
    expect(detail?.scheduleStatus).toBe("TRADING_HOURS_CONFIGURED");
    expect((detail as { operatingHoursSummary?: string | null })?.operatingHoursSummary).toContain("08:00");
  });

  it("allows omitting identityVersion in StoreSellerIdentityProposalSchema and auto-generates incremental versions server-side", async () => {
    const parsed = StoreSellerIdentityProposalSchema.safeParse({
      operationId: "op-sole-001",
      expectedIdentityReference: null,
      legalName: "Pamela Owner",
      tradingName: "Pammy Bakes",
      vatRegistrationStatus: "NOT_REGISTERED",
      registrationReference: null,
      vatNumber: null,
      countryCode: "ZA",
      invoiceClassification: "RECEIPT",
      effectiveFrom: "2026-11-30T10:00:00Z",
      effectiveUntil: null,
      termsReference: null,
      sourceEvidenceReference: "PMO-11111111-1111-4111-8111-111111111111",
      confirmSuppliedDetails: true,
    });
    expect(parsed.success).toBe(true);

    mocks.queryRaw.mockResolvedValueOnce([]);
    mocks.storeFindFirst.mockResolvedValueOnce({ id: "str_1", status: "ACTIVE" });
    mocks.userFindUnique.mockResolvedValueOnce({ status: "ACTIVE" });
    mocks.systemSettingFindUnique.mockResolvedValueOnce(null);
    mocks.privateMediaFindUnique.mockResolvedValueOnce({
      publicReference: "PMO-11111111-1111-4111-8111-111111111111",
      storeId: "str_1",
      ownerUserId: "usr_1",
      purpose: "SELLER_EVIDENCE",
      deletionStatus: "ACTIVE",
      storageKey: "private/key",
      mimeType: "application/pdf",
      byteSize: 1024,
      sha256: "a".repeat(64),
    });
    mocks.sellerIdentityFindFirst
      .mockResolvedValueOnce(null) // latestIdentity
      .mockResolvedValueOnce(null); // unused collision check
    mocks.sellerIdentityFindMany.mockResolvedValueOnce([{ identityVersion: "PAMMY_BAKES_V1" }]);
    mocks.systemSettingFindMany.mockResolvedValueOnce([]);
    mocks.systemSettingCount.mockResolvedValueOnce(0);
    mocks.systemSettingCreate.mockResolvedValueOnce({
      id: "set_1",
      updatedAt: new Date("2026-11-30T10:00:00Z"),
    });

    const created = await submitStoreSellerIdentity("str_1", "usr_1", {
      operationId: "op-sole-001",
      expectedIdentityReference: null,
      legalName: "Pamela Owner",
      tradingName: "Pammy Bakes",
      vatRegistrationStatus: "NOT_REGISTERED",
      registrationReference: null,
      vatNumber: null,
      countryCode: "ZA",
      invoiceClassification: "RECEIPT",
      effectiveFrom: "2026-11-30T10:00:00Z",
      effectiveUntil: null,
      termsReference: null,
      sourceEvidenceReference: "PMO-11111111-1111-4111-8111-111111111111",
      confirmSuppliedDetails: true,
    });

    expect(created.input.identityVersion).toBe("PAMMY_BAKES_V2");
    expect(Prisma.Decimal).toBeDefined();
  });

  it("renders StoreSellerIdentityForm without manual required version or PMO placeholder friction", () => {
    const html = renderToStaticMarkup(createElement(StoreSellerIdentityForm, { currentReference: null }));
    expect(html).not.toContain('placeholder="PMO-..."');
    expect(html).not.toMatch(/name="identityVersion"[^>]*required/i);
    expect(html).toMatch(/South African ID|bank|municipal|informal/i);
  });
});
