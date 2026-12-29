import { expect, it, vi } from "vitest";
import { actOnTrustedPackageVersion, saveTrustedPackageVersion } from "@/lib/marketplace-checkout/parcel-configuration.service";
const db = vi.hoisted(() => ({
  $executeRaw: vi.fn(),
  systemSetting: { findUnique: vi.fn(), update: vi.fn(), create: vi.fn() },
}));
vi.mock("@/lib/db/prisma", () => ({ prisma: { $transaction: (work: (tx: typeof db) => unknown) => work(db) } }));
const draft = {
  effectiveFrom: "2020-01-01T00:00:00.000Z", effectiveTo: "2020-02-01T00:00:00.000Z",
  packages: [{ storeId: "store", offerReference: "item", variantReference: "size", publicationVersion: "1",
    modifiers: [], packingRule: "SINGLE_PREPACKAGED_UNIT" as const, lengthCm: 12, widthCm: 9, heightCm: 2, weightKg: 0.25,
    authorityReference: "measured by vendor" }],
};
it("prevents saving an already expired period", async () => {
  await expect(saveTrustedPackageVersion("author", { ...draft, expectedVersion: 1, reason: "Expired period" }))
    .rejects.toMatchObject({ code: "PACKAGE_PERIOD_ENDED" });
  expect(db.systemSetting.create).not.toHaveBeenCalled();
});
it.each(["APPROVE", "ACTIVATE"] as const)("rechecks expiry before %s even with a matching version", async action => {
  const updatedAt = new Date();
  db.systemSetting.findUnique.mockResolvedValue({ updatedAt, value: { ...draft, version: 1, createdByUserId: "author",
    status: action === "APPROVE" ? "DRAFT" : "APPROVED", approvedByUserId: action === "APPROVE" ? null : "reviewer",
    approvedAt: action === "APPROVE" ? null : draft.effectiveFrom } });
  await expect(actOnTrustedPackageVersion("reviewer", { version: 1, expectedUpdatedAt: updatedAt.toISOString(), action,
    reason: "Stale review attempt" })).rejects.toMatchObject({ code: "PACKAGE_PERIOD_ENDED" });
  expect(db.systemSetting.update).not.toHaveBeenCalled();
});
