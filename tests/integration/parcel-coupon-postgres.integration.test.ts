import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { afterAll, expect, it, vi } from "vitest";
import { prisma } from "@/lib/db/prisma";
import { requireDisposableStoreSettlementDatabase } from "@/scripts/disposable-store-settlement-guard";
import { createPlatformCampaign, submitAdminCampaign, approveAdminCampaign, approveInitialAdminCampaignBudget, activateAdminCampaign } from "@/lib/promotions/admin-promotions.service";
import { quoteParcelCoupon, reserveParcelCouponInTx, settleParcelCouponInTx } from "@/lib/promotions/parcel-coupon.service";
import type { PricingCalculationResult } from "@/lib/pricing/types";

const d = (n: string | number) => new Prisma.Decimal(n);
const calculation: PricingCalculationResult = {
  calculationVersion: "disposable-test", currency: "ZAR", rawDistanceKm: d(10), billableDistanceKm: d(10), actualWeightKg: d(1), volumetricWeightKg: null, chargeableWeightKg: d(1),
  lineItems: [{ code: "BASE_FEE", label: "Base", quantity: null, unitRate: null, amount: d(100) }],
  subtotal: d(100), taxRate: d(0), taxAmount: d(0), total: d(100),
};
let validated = false;
let reference: string | null = null;
afterAll(async () => {
  if (!validated) return;
  if (reference) {
    await prisma.promotionCampaignVersion.updateMany({ where: { campaign: { publicReference: reference } }, data: { status: "ENDED" } });
    await prisma.promotionCampaign.updateMany({ where: { publicReference: reference }, data: { status: "ENDED" } });
  }
  vi.unstubAllEnvs();
  await prisma.$disconnect();
});

it("atomically shares coupon capacity, releases unpaid capacity while off, and commits verified capacity only once", async () => {
  requireDisposableStoreSettlementDatabase(); validated = true;
  vi.stubEnv("PROMOTION_CODE_HMAC_KEY", "isolated-parcel-coupon-testing-key-36-characters");
  vi.stubEnv("KT_COMMERCE_ENABLED", "true");
  const unique = randomUUID();
  const code = "PC" + unique.replaceAll("-", "").slice(0, 16).toUpperCase();
  const users = await Promise.all(["ADMIN", "ADMIN", "CUSTOMER", "CUSTOMER"].map((role, i) => prisma.user.create({ data: { email: `parcel-coupon-${unique}-${i}@example.test`, role: role as "ADMIN" | "CUSTOMER", status: "ACTIVE" } })));
  const [author, reviewer, customer, other] = users;
  const draft = await createPlatformCampaign({ requestId: randomUUID(), name: "Parcel and store offer", description: "Disposable cross-channel coupon", mechanism: "FIXED_AMOUNT", value: "10.00", proposedBudget: "10.00", startsAt: new Date(Date.now()-60_000).toISOString(), endsAt: new Date(Date.now()+86_400_000).toISOString(), globalLimit: 1, perCustomerLimit: 1, channel: "BOTH", coupon: code }, author.id);
  reference = draft.reference;
  expect(draft.channel).toBe("BOTH");
  await submitAdminCampaign(reference, author.id);
  await approveAdminCampaign(reference, reviewer.id);
  await approveInitialAdminCampaignBudget(reference, reviewer.id);
  await activateAdminCampaign(reference, author.id);
  const [one, two] = await Promise.all([quoteParcelCoupon(code, customer.id, calculation), quoteParcelCoupon(code, other.id, calculation)]);
  expect(one.calculation.total.toFixed(2)).toBe("90.00");
  const rows = [one, two].map((q, i) => ({ id: randomUUID(), customerId: users[i+2].id, pricingSnapshot: { parcelCoupon: q.snapshot }, quote: { ...q.calculation, metadata: { parcelCoupon: q.snapshot } } }));
  const reserve = (row: typeof rows[number], customerUserId = row.customerId) => prisma.$transaction(tx => reserveParcelCouponInTx(tx, { orderId: row.id, customerUserId, paymentDueAt: new Date(Date.now()+86_400_000), qa: false, quote: row.quote }));
  await expect(reserve(rows[0], other.id)).rejects.toThrow("unavailable");
  const claims = await Promise.allSettled(rows.map(row => reserve(row)));
  expect(claims.filter(r => r.status === "fulfilled")).toHaveLength(1);
  const winner = claims[0].status === "fulfilled" ? 0 : 1;
  const loser = 1-winner;
  await expect(quoteParcelCoupon(code, rows[loser].customerId, calculation)).rejects.toThrow("unavailable");
  vi.stubEnv("KT_COMMERCE_ENABLED", "false");
  await prisma.$transaction(tx => settleParcelCouponInTx(tx, rows[winner], "CANCELLED"));
  vi.stubEnv("KT_COMMERCE_ENABLED", "true");
  await reserve(rows[loser]);
  vi.stubEnv("KT_COMMERCE_ENABLED", "false");
  await prisma.$transaction(tx => settleParcelCouponInTx(tx, rows[loser], "CONFIRMED"));
  await prisma.$transaction(tx => settleParcelCouponInTx(tx, rows[loser], "CONFIRMED"));
  const version = await prisma.promotionCampaignVersion.findFirstOrThrow({ where: { campaign: { publicReference: reference } }, include: { budget: true, reservations: true, redemptions: true } });
  expect(version.redemptions).toHaveLength(1);
  expect(version.reservations.map(r => r.status).sort()).toEqual(["COMMITTED","RELEASED"]);
  expect(version.budget?.committedAmount.toFixed(2)).toBe("10.00");
  expect(version.budget?.releasedAmount.toFixed(2)).toBe("10.00");
  expect(version.budget?.reservedAmount.minus(version.budget.releasedAmount).toFixed(2)).toBe("0.00");
  await prisma.$transaction(tx => settleParcelCouponInTx(tx, rows[loser], "CANCELLED"));
  expect(await prisma.promotionRedemption.count({ where: { campaignVersionId: version.id } })).toBe(1);
});
