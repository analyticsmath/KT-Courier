import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import { marketplaceFreshAdmissionReason } from "@/lib/marketplace-checkout/fresh-commerce-admission";
import { resolveMarketplacePaymentPlan } from "@/lib/marketplace-checkout/payment-plan";
const authority = vi.hoisted(() => ({ check: vi.fn() }));
vi.mock("@/lib/runtime/new-commerce-admission.server", () => ({ newCommerceAdmissionBlockReason: authority.check }));
const evidence = {
  id: "checkout", isQaAcceptance: false, customerUserId: "customer",
  grandTotal: new Prisma.Decimal("200.00"), cashRequired: new Prisma.Decimal(0),
  storeGroups: [{ storeId: "canonical-store" }],
};
beforeEach(() => { vi.stubEnv("KT_COMMERCIAL_LAUNCH_PROFILE", "MARKETPLACE_DIGITAL_V1"); authority.check.mockReset().mockResolvedValue(null); });
afterEach(() => vi.unstubAllEnvs());
describe("marketplace fresh admission", () => {
  it("checks scope under the transaction using immutable checkout facts", async () => {
    const tx = {} as Prisma.TransactionClient;
    expect(await marketplaceFreshAdmissionReason(tx, evidence, { launchScopeVersion: 4, controlledSubject: { userId: "customer", kind: "MARKETPLACE_CHECKOUT", subjectId: "checkout", amountCents: 1, storeIds: ["untrusted"] } })).toBeNull();
    expect(authority.check).toHaveBeenCalledWith("MARKETPLACE_CHECKOUT", { db: tx, admission: { launchScopeVersion: 4, controlledSubject: { userId: "customer", kind: "MARKETPLACE_CHECKOUT", subjectId: "checkout", amountCents: 20000, storeIds: ["canonical-store"] } } });
    authority.check.mockResolvedValue("COMMERCIAL_ACTIVATION_PAUSED");
    expect(await marketplaceFreshAdmissionReason(tx, evidence, { launchScopeVersion: 4 })).toBe("COMMERCIAL_ACTIVATION_PAUSED");
  });
  it("never prepares fresh cash or EFT funding in the digital-only profile", async () => {
    const tx = {} as Prisma.TransactionClient;
    expect(await marketplaceFreshAdmissionReason(tx, { ...evidence, cashRequired: new Prisma.Decimal(100) }, {})).toBe("COD_OUTSIDE_RELEASE_SCOPE");
    expect(await marketplaceFreshAdmissionReason(tx, evidence, {}, "EFT")).toBe("EFT_OUTSIDE_RELEASE_SCOPE");
    expect(authority.check).not.toHaveBeenCalled();
  });
  it("quotes a full digital liability without consulting a historical COD policy", async () => {
    const findMany = vi.fn();
    const plan = await resolveMarketplacePaymentPlan({ total: "200.00", fulfilmentMode: "COURIER_DELIVERY", groupCount: 1, storeId: "canonical-store" }, { paymentMethodPolicy: { findMany } } as never);
    expect(plan).toMatchObject({ mode: "DIGITAL_ONLY", digitalRequired: "200.00", cashRequired: "0.00" });
    expect(findMany).not.toHaveBeenCalled();
  });
});
