import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ registry: vi.fn(), access: vi.fn() }));
vi.mock("@/lib/auth/guards", () => ({ requireAuth: async () => ({ id: "customer" }) }));
vi.mock("@/lib/validation/payments", () => ({ CustomerPaymentPageParamsSchema: { safeParse: (data: unknown) => ({ success: true, data }) } }));
vi.mock("@/lib/services/payment-customer-query.service", () => ({
  getCustomerPaymentPage: async () => ({
    orderId: "order", orderReference: "KT-179", amount: "179.00",
    payment: null, storeId: null, orderTotal: "179.00",
  }),
}));
vi.mock("@/lib/payments/providers/payment-provider-registry", () => ({
  createAuthorizedProductionPaymentProviderRegistry: auth.registry,
}));
vi.mock("@/lib/payments/controlled-acceptance.service", () => ({
  evaluateControlledAcceptanceAccess: auth.access,
  isControlledAcceptancePaymentAuthorized: async () => false,
  toControlledAcceptanceCents: () => 17900,
}));
vi.mock("@/lib/services/payment-query.service", () => ({
  listPaymentProviders: (registry?: { readiness: () => unknown }) => ({
    data: registry?.readiness() ?? [provider(false, false)],
  }),
}));
vi.mock("@/lib/qa-acceptance/access", () => ({}));
vi.mock("@/lib/qa-acceptance/config", () => ({}));
vi.mock("@/components/protected-v2", () => {
  const container = ({ children }: { children?: React.ReactNode }) => children ?? null;
  return { OperationalPanel: container, ProtectedPageFrame: container, ProtectedPageHeader: container, ProtectedStatus: container };
});
vi.mock("@/components/payments/PaymentCheckoutClient", () => ({
  PaymentCheckoutClient: ({ provider }: { provider: { active: boolean; eftActive: boolean } }) =>
    createElement("span", null, JSON.stringify([provider.active, provider.eftActive])),
}));
import Page from "@/app/(payments)/orders/[orderReference]/payment/page";

function provider(card: boolean, eft: boolean) {
  return { code: "PAYSTACK", checkoutReadiness: { ready: card }, eftReadiness: { ready: eft }, environment: "production" };
}

describe("parcel checkout release", () => {
  it.each([[false, false], [true, false], [true, true]])("renders the verified card=%s and EFT=%s decision", async (card, eft) => {
    auth.registry.mockResolvedValue({ readiness: () => [provider(card, eft)] });
    auth.access.mockResolvedValue({ eligible: false });
    const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ orderReference: "KT-179" }) }));
    expect(html).toContain(JSON.stringify([card, eft]));
    expect(auth.registry).toHaveBeenCalled();
  });
});
