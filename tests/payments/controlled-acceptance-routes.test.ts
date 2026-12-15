import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  currentUser: null as { id: string; role: string; email: string; status: string } | null,
  hasPermission: vi.fn(async () => true),
  requireAdminResult: null as { user: { id: string; role: string; email: string }; response?: never } | null,
  qaCtx: null as { activeRunId: string } | null,
  createOrder: vi.fn(),
  systemSettingFindUnique: vi.fn(async () => null as { value: unknown; updatedAt: Date } | null),
  quote: { id: "quote_ctrl_1", total: 15, storeId: null as string | null },
  statusResult: null as unknown,
  requestResult: null as unknown,
  approveResult: null as unknown,
  revokeResult: null as unknown,
  accessResult: {
    eligible: false,
    windowId: null as string | null,
    maxAmountCents: null as number | null,
    remainingOrders: 0,
    allowedStoreIds: [] as string[],
    alreadyConsumedSubject: false,
    reason: "CONTROLLED_ACCEPTANCE_NOT_CONFIGURED",
  },
  consumeSlotResult: {
    windowId: "ctrla_1",
    ordersUsed: 1,
    status: "ACTIVE" as const,
    replayed: false,
  },
  consumeSlotError: null as Error | null,
  bindSubject: vi.fn<(_input: { windowId: string; toSubjectId: string }) => Promise<void>>(async () => {}),
  releaseSlot: vi.fn(async () => {}),
  paymentAuthorized: false,
  ownedPayment: {
    id: "pay_ctrl_1",
    status: "CREATED",
    currentAttemptReference: null,
    currentActionType: null,
    currentRedirectUrl: null,
  },
  createCheckoutSession: vi.fn(async () => ({
    attempt: {
      publicReference: "pat_ctrl_1",
      checkoutActionType: "REDIRECT_GET",
      redirectUrl: "https://checkout.paystack.com/ctrl_session_1",
    },
  })),
  checkoutRow: null as {
    id: string;
    publicReference: string;
    customerUserId: string | null;
    grandTotal: string;
    isQaAcceptance?: boolean;
    storeGroups?: Array<{ storeId: string }>;
  } | null,
  orderMeta: null as {
    id: string;
    isQaAcceptance: boolean;
    storeId: string | null;
    priceEstimate: string;
    payments: Array<{ id: string }>;
  } | null,
  prepareOrderPayment: vi.fn(async () => ({
    publicReference: "pay_prepared_1",
    order: { reference: "KT-ORD-1" },
    amount: "25.00",
    currency: "ZAR",
    provider: "PAYSTACK",
    status: "CREATED",
    updatedAt: "2026-12-03T12:00:00.000Z",
  })),
}));

vi.mock("@/lib/auth/current-user", () => ({
  getCurrentUser: vi.fn(async () => mocks.currentUser),
}));

vi.mock("@/lib/auth/permissions", () => ({
  hasPermission: mocks.hasPermission,
}));

vi.mock("@/lib/auth/admin-api", () => ({
  requireAdminApiPermission: vi.fn(async () => {
    if (!mocks.currentUser) {
      return { response: Response.json({ error: "Unauthorized" }, { status: 401 }) };
    }
    if (!["ADMIN", "SUPER_ADMIN"].includes(mocks.currentUser.role)) {
      return { response: Response.json({ error: "Forbidden" }, { status: 403 }) };
    }
    return { user: mocks.currentUser };
  }),
}));

vi.mock("@/lib/security/request-origin", () => ({
  enforceSameOriginRequest: vi.fn(async () => null),
}));

vi.mock("@/lib/security/rate-limit", () => ({
  RATE_LIMITS: {
    PAYMENT_STATUS: { max: 30, windowMs: 60_000 },
    ORDER_CREATE: { max: 20, windowMs: 60_000 },
    PAYMENT_CHECKOUT: { max: 20, windowMs: 60_000 },
    PAYMENT_PREPARE: { max: 20, windowMs: 60_000 },
  },
  checkIpRateLimit: vi.fn(async () => ({ ok: true, retryAfterSeconds: 0 })),
}));

vi.mock("@/lib/qa-acceptance/access", () => ({
  resolveQaAcceptanceSessionContext: vi.fn(async () => mocks.qaCtx),
  resolveQaApprovalForCheckout: vi.fn(async () => undefined),
}));

vi.mock("@/lib/services/orders.service", () => ({
  createOrder: mocks.createOrder,
  listOrders: vi.fn(async () => ({ data: [], total: 0 })),
}));

vi.mock("@/lib/db/prisma", () => ({
  prisma: {
    systemSetting: { findUnique: mocks.systemSettingFindUnique },
    pricingQuote: {
      findFirst: vi.fn(async () => mocks.quote),
    },
    order: {
      findUnique: vi.fn(async () => mocks.orderMeta),
      findFirst: vi.fn(async () => null),
    },
    payment: {
      findUnique: vi.fn(async () => ({ isQaAcceptance: false })),
    },
    marketplaceCheckout: {
      findFirst: vi.fn(async () => mocks.checkoutRow),
    },
  },
}));

vi.mock("@/lib/services/payment-preparation.service", () => ({
  prepareOrderPayment: mocks.prepareOrderPayment,
}));

vi.mock("@/lib/services/payment-customer-query.service", () => ({
  getOwnedPaymentIdentity: vi.fn(async () => mocks.ownedPayment),
}));

vi.mock("@/lib/services/paystack-verify-recovery.service", () => ({
  recoverPendingPaystackPaymentForPaymentId: vi.fn(async () => ({ recovered: false })),
}));

vi.mock("@/lib/services/payment-provider-session.service", () => ({
  createProviderCheckoutSession: mocks.createCheckoutSession,
}));

vi.mock("@/lib/payments/controlled-acceptance.service", async (original) => {
  const actual = await original<typeof import("@/lib/payments/controlled-acceptance.service")>();
  return {
    ...actual,
    getControlledAcceptanceStatus: vi.fn(async () => mocks.statusResult),
    requestControlledAcceptanceWindow: vi.fn(async () => {
      if (mocks.consumeSlotError) throw mocks.consumeSlotError;
      return mocks.requestResult;
    }),
    approveControlledAcceptanceWindow: vi.fn(async () => mocks.approveResult),
    revokeControlledAcceptanceWindow: vi.fn(async () => mocks.revokeResult),
    evaluateControlledAcceptanceAccess: vi.fn(async () => mocks.accessResult),
    consumeControlledAcceptanceSlot: vi.fn(async () => {
      if (mocks.consumeSlotError) throw mocks.consumeSlotError;
      return mocks.consumeSlotResult;
    }),
    bindControlledAcceptanceSubject: mocks.bindSubject,
    releaseControlledAcceptanceSlot: mocks.releaseSlot,
    executeWithControlledAcceptanceCourierSlot: vi.fn(
      async <T extends { id: string; orderNumber: string }>(_input: unknown, work: () => Promise<T>) => {
        if (mocks.consumeSlotError) throw mocks.consumeSlotError;
        const result = await work();
        await mocks.bindSubject({ windowId: "ctrla_1", toSubjectId: result.id });
        return result;
      },
    ),
    isControlledAcceptancePaymentAuthorized: vi.fn(async () => mocks.paymentAuthorized),
  };
});

import { GET as getControlledStatus, POST as postControlledAction } from "@/app/api/admin/payment-providers/controlled-acceptance/route";
import { POST as postOrders } from "@/app/api/orders/route";
import { POST as postOrderPayment } from "@/app/api/orders/[id]/payment/route";
import { POST as postCheckoutSession } from "@/app/api/payments/[publicReference]/checkout-session/route";
import { resolveMarketplaceOperationApproval } from "@/lib/marketplace-checkout/controlled-acceptance-bridge";
import { assertMarketplaceCheckoutProductionReady } from "@/lib/marketplace-checkout/production-lock";

const validOrderBody = {
  deliveryType: "PARCEL_DOCUMENT",
  pricingQuoteId: "cm0000000000000000000001",
  pickupAddress: {
    line1: "123 Loop Street",
    city: "Cape Town",
    province: "WC",
    postalCode: "8001",
    contactName: "Alice Sender",
    contactPhone: "+27821234567",
  },
  dropoffAddress: {
    line1: "45 Long Street",
    city: "Cape Town",
    province: "WC",
    postalCode: "8001",
    contactName: "Bob Recipient",
    contactPhone: "+27827654321",
  },
  senderEmail: "alice@example.com",
  recipientName: "Bob Recipient",
  recipientEmail: "bob@example.com",
  recipientPhone: "+27827654321",
  parcelDescription: "Acceptance small envelope",
};

describe("Decision 3 Controlled Acceptance HTTP Routes & Marketplace Bridge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("KT_DATABASE_CLASSIFICATION", "production");
    vi.stubEnv("KT_COMMERCE_ENABLED", "false");
    vi.stubEnv("KT_COMMERCIAL_LAUNCH_PROFILE", "CORE_PLATFORM");
    vi.stubEnv("PAYSTACK_MODE", "live");
    vi.stubEnv("PAYSTACK_SECRET_KEY", "sk_live_controlled_route_test");
    vi.stubEnv("PAYSTACK_PUBLIC_KEY", "pk_live_controlled_route_test");
    vi.stubEnv("PAYMENT_APP_ORIGIN", "https://ktcouriers.com");

    // A successful read with no control row means no emergency pause exists.
    // Omitting the delegate would correctly fail closed in the real registry.
    mocks.systemSettingFindUnique.mockReset().mockResolvedValue(null);
    mocks.currentUser = null;
    mocks.qaCtx = null;
    mocks.consumeSlotError = null;
    mocks.paymentAuthorized = false;
    mocks.checkoutRow = null;
    mocks.accessResult = {
      eligible: false,
      windowId: null,
      maxAmountCents: null,
      remainingOrders: 0,
      allowedStoreIds: [],
      alreadyConsumedSubject: false,
      reason: "CONTROLLED_ACCEPTANCE_NOT_CONFIGURED",
    };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("enforces admin RBAC and strict Zod bounds on /api/admin/payment-providers/controlled-acceptance", async () => {
    mocks.currentUser = { id: "cust-1", role: "CUSTOMER", email: "c@example.com", status: "ACTIVE" };
    const deniedGet = await getControlledStatus(new NextRequest("https://ktcouriers.com/api/admin/payment-providers/controlled-acceptance"));
    expect(deniedGet.status).toBe(403);

    mocks.currentUser = { id: "admin-1", role: "SUPER_ADMIN", email: "admin1@ktcouriers.com", status: "ACTIVE" };
    const overCapPost = await postControlledAction(
      new NextRequest("https://ktcouriers.com/api/admin/payment-providers/controlled-acceptance", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "REQUEST",
          operationId: "ctrl-req-over",
          requestReason: "Exceeds controlled cap deliberately",
          allowedUserIds: ["cust-1"],
          maxAmountCents: 30_000,
          maxOrders: 1,
        }),
      }),
    );
    expect(overCapPost.status).toBe(422);

    mocks.requestResult = { windowId: "ctrla_1", status: "PENDING_APPROVAL" };
    const validReq = await postControlledAction(
      new NextRequest("https://ktcouriers.com/api/admin/payment-providers/controlled-acceptance", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "REQUEST",
          operationId: "ctrl-req-1",
          requestReason: "Phase 3 R15 courier live card acceptance",
          allowedUserIds: ["cust-1"],
          maxAmountCents: 5000,
          maxOrders: 2,
        }),
      }),
    );
    expect(validReq.status).toBe(201);
  });

  it("blocks unauthorized POST /api/orders under KT_COMMERCE_ENABLED=false and allows bounded controlled acceptance orders", async () => {
    mocks.currentUser = { id: "cust-unlisted", role: "CUSTOMER", email: "unlisted@example.com", status: "ACTIVE" };
    const blockedRes = await postOrders(
      new NextRequest("https://ktcouriers.com/api/orders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(validOrderBody),
      }),
    );
    expect(blockedRes.status).toBe(503);
    expect(mocks.createOrder).not.toHaveBeenCalled();

    mocks.currentUser = { id: "cust-enrolled", role: "CUSTOMER", email: "enrolled@ktcouriers.com", status: "ACTIVE" };
    mocks.accessResult = {
      eligible: true,
      windowId: "ctrla_1",
      maxAmountCents: 5000,
      remainingOrders: 2,
      allowedStoreIds: [],
      alreadyConsumedSubject: false,
      reason: "CONTROLLED_ACCEPTANCE_ACTIVE",
    };
    mocks.createOrder.mockResolvedValueOnce({ id: "ord_ctrl_1", orderNumber: "KT-CTRL-1" });

    const allowedRes = await postOrders(
      new NextRequest("https://ktcouriers.com/api/orders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(validOrderBody),
      }),
    );
    expect(allowedRes.status).toBe(201);
    expect(mocks.createOrder).toHaveBeenCalledTimes(1);
    expect(mocks.bindSubject).toHaveBeenCalledWith({ windowId: "ctrla_1", toSubjectId: "ord_ctrl_1" });
  });

  it("unlocks Paystack checkout-session ONLY for authorized controlled acceptance payments while KT_COMMERCE_ENABLED=false", async () => {
    mocks.currentUser = { id: "cust-enrolled", role: "CUSTOMER", email: "enrolled@ktcouriers.com", status: "ACTIVE" };
    const req = () =>
      new NextRequest("https://ktcouriers.com/api/payments/pay_controlled_1234567890/checkout-session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ operationId: "00000000-0000-4000-8000-000000000001" }),
      });

    mocks.paymentAuthorized = false;
    const deniedSession = await postCheckoutSession(req(), {
      params: Promise.resolve({ publicReference: "pay_controlled_1234567890" }),
    });
    expect(deniedSession.status).toBe(503);
    expect(mocks.createCheckoutSession).not.toHaveBeenCalled();

    mocks.paymentAuthorized = true;
    const okSession = await postCheckoutSession(req(), {
      params: Promise.resolve({ publicReference: "pay_controlled_1234567890" }),
    });
    expect(okSession.status).toBe(200);
    expect(mocks.systemSettingFindUnique).toHaveBeenCalled();
    expect(mocks.createCheckoutSession).toHaveBeenCalledTimes(1);
    expect(await okSession.json()).toEqual({
      checkoutUrl: "https://checkout.paystack.com/ctrl_session_1",
    });
  });

  it.each(["paused", "unreadable"] as const)(
    "refuses controlled checkout when the emergency commerce control is %s",
    async (controlState) => {
      mocks.currentUser = { id: "cust-enrolled", role: "CUSTOMER", email: "enrolled@ktcouriers.com", status: "ACTIVE" };
      mocks.paymentAuthorized = true;
      if (controlState === "paused") {
        const now = new Date("2026-12-03T12:00:00.000Z");
        mocks.systemSettingFindUnique.mockResolvedValue({
          value: {
            state: "PAUSED",
            paused: true,
            reason: "Operations paused new commerce for review.",
            updatedByUserId: "admin-control-1",
            updatedAt: now.toISOString(),
            version: 1,
          },
          updatedAt: now,
        });
      } else {
        mocks.systemSettingFindUnique.mockRejectedValue(new Error("Settings read unavailable"));
      }
      const response = await postCheckoutSession(
        new NextRequest("https://ktcouriers.com/api/payments/pay_controlled_1234567890/checkout-session", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ operationId: "00000000-0000-4000-8000-000000000002" }),
        }),
        { params: Promise.resolve({ publicReference: "pay_controlled_1234567890" }) },
      );
      expect(response.status).toBe(503);
      expect(mocks.systemSettingFindUnique).toHaveBeenCalled();
      expect(mocks.createCheckoutSession).not.toHaveBeenCalled();
    },
  );

  it("permits bounded marketplace checkout operations for enrolled controlled acceptance store and refuses others", async () => {
    mocks.checkoutRow = {
      id: "chk_ctrl_1",
      publicReference: "MCHK_CTRL_1",
      customerUserId: "cust-enrolled",
      grandTotal: "25.00",
      isQaAcceptance: false,
      storeGroups: [{ storeId: "store-real-1" }],
    };

    mocks.accessResult = {
      eligible: false,
      windowId: null,
      maxAmountCents: null,
      remainingOrders: 0,
      allowedStoreIds: [],
      alreadyConsumedSubject: false,
      reason: "CONTROLLED_ACCEPTANCE_USER_NOT_ALLOWED",
    };
    const deniedApproval = await resolveMarketplaceOperationApproval({
      reference: "MCHK_CTRL_1",
      owner: { type: "CUSTOMER", userId: "cust-enrolled" },
      consumeControlledSlot: false,
    });
    expect(deniedApproval).toBeUndefined();
    expect(() => assertMarketplaceCheckoutProductionReady("PAYMENT", deniedApproval)).toThrow();

    mocks.accessResult = {
      eligible: true,
      windowId: "ctrla_1",
      maxAmountCents: 5000,
      remainingOrders: 1,
      allowedStoreIds: ["store-real-1"],
      alreadyConsumedSubject: false,
      reason: "CONTROLLED_ACCEPTANCE_ACTIVE",
    };
    const approved = await resolveMarketplaceOperationApproval({
      reference: "MCHK_CTRL_1",
      owner: { type: "CUSTOMER", userId: "cust-enrolled" },
      consumeControlledSlot: true,
      operationId: "op_mchk_reserve_1",
    });
    expect(approved).toEqual({ controlledAcceptanceApproved: true });
    expect(() => assertMarketplaceCheckoutProductionReady("PAYMENT", approved)).not.toThrow();

    // Non-consuming payment/order checks require BOTH eligible AND alreadyConsumedSubject=true
    mocks.accessResult = {
      eligible: true,
      windowId: "ctrla_1",
      maxAmountCents: 5000,
      remainingOrders: 2,
      allowedStoreIds: ["store-real-1"],
      alreadyConsumedSubject: false,
      reason: "CONTROLLED_ACCEPTANCE_ACTIVE",
    };
    const notConsumedApproval = await resolveMarketplaceOperationApproval({
      reference: "MCHK_CTRL_1",
      owner: { type: "CUSTOMER", userId: "cust-enrolled" },
      consumeControlledSlot: false,
    });
    expect(notConsumedApproval).toBeUndefined();

    mocks.accessResult = { ...mocks.accessResult, alreadyConsumedSubject: true };
    const consumedApproval = await resolveMarketplaceOperationApproval({
      reference: "MCHK_CTRL_1",
      owner: { type: "CUSTOMER", userId: "cust-enrolled" },
      consumeControlledSlot: false,
    });
    expect(consumedApproval).toEqual({ controlledAcceptanceApproved: true });
  });

  it("blocks /api/orders/[id]/payment for unpaid/revoked orders while allowing pre-existing SUCCEEDED liability lookups", async () => {
    mocks.currentUser = { id: "cust-enrolled", role: "CUSTOMER", email: "enrolled@ktcouriers.com", status: "ACTIVE" };
    mocks.orderMeta = {
      id: "ord_unpaid_1",
      isQaAcceptance: false,
      storeId: null,
      priceEstimate: "25.00",
      payments: [], // query filters where: { status: "SUCCEEDED" }, so unpaid PENDING attempts return []
    };
    mocks.accessResult = {
      eligible: false,
      windowId: null,
      maxAmountCents: null,
      remainingOrders: 0,
      allowedStoreIds: [],
      alreadyConsumedSubject: false,
      reason: "CONTROLLED_ACCEPTANCE_REVOKED",
    };

    const payReq = () =>
      new NextRequest("https://ktcouriers.com/api/orders/cm0000000000000000000009/payment", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ operationId: "00000000-0000-4000-8000-000000000009" }),
      });

    const deniedPay = await postOrderPayment(payReq(), {
      params: Promise.resolve({ id: "cm0000000000000000000009" }),
    });
    expect(deniedPay.status).toBe(503);
    expect(mocks.prepareOrderPayment).not.toHaveBeenCalled();

    // Existing paid (SUCCEEDED) order continues uninterrupted even after window revoke
    mocks.orderMeta = {
      id: "ord_paid_1",
      isQaAcceptance: false,
      storeId: null,
      priceEstimate: "25.00",
      payments: [{ id: "pay_succeeded_1" }],
    };
    const paidRes = await postOrderPayment(payReq(), {
      params: Promise.resolve({ id: "cm0000000000000000000009" }),
    });
    expect(paidRes.status).toBe(200);
    expect(mocks.prepareOrderPayment).toHaveBeenCalledTimes(1);
  });
});
