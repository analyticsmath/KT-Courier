import { expect, it, vi } from "vitest";
import { assertSellerModuleOpen, sellerCategoryScope } from "@/lib/catalog/seller-module-eligibility";

it("offers unmapped categories without requiring a business module", async () => {
  const findFirst = vi.fn();
  await assertSellerModuleOpen({ businessModule: { findFirst } } as never, null);
  expect(findFirst).not.toHaveBeenCalled();
  expect(sellerCategoryScope.OR).toContainEqual({ businessModuleId: null });
});

it("uses the same criteria for category selection, CSV review and product creation", async () => {
  const findFirst = vi.fn().mockResolvedValueOnce({ id: "food" }).mockResolvedValueOnce(null);
  const db = { businessModule: { findFirst } } as never;
  await assertSellerModuleOpen(db, "food");
  const filter = {
    enabled: true, publicEnabled: true, storeOnboardingEnabled: true, archivedAt: null,
    kind: { in: ["MARKETPLACE", "HYBRID"] },
  };
  expect(sellerCategoryScope.OR).toContainEqual({ businessModule: { is: filter } });
  expect(findFirst).toHaveBeenCalledWith({ where: { id: "food", ...filter }, select: { id: true } });
  await expect(assertSellerModuleOpen(db, "food")).rejects.toMatchObject({ code: "BUSINESS_MODULE_ONBOARDING_UNAVAILABLE" });
});
