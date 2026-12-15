import { beforeEach, describe, expect, it, vi } from "vitest";
import { readGovernedCommerceControlState } from "@/lib/governance/commercial-scope";
import { evaluateLiveCommerceActivation } from "@/lib/runtime/commercial-release-authority.server";

const { findUnique } = vi.hoisted(() => ({ findUnique: vi.fn() }));
vi.mock("@/lib/db/prisma", () => ({
  prisma: { systemSetting: { findUnique } },
}));

const liveEnvironment = {
  NODE_ENV: "production",
  KT_DATABASE_CLASSIFICATION: "production",
  KT_COMMERCE_ENABLED: "true",
  PAYSTACK_MODE: "live",
  PAYSTACK_SECRET_KEY: "sk_live_commerce_control_fixture",
  PAYSTACK_PUBLIC_KEY: "pk_live_commerce_control_fixture",
  PAYSTACK_CREDENTIAL_VERSION: "v1",
  PAYMENT_APP_ORIGIN: "https://ktcouriers.com",
  NEXT_PUBLIC_APP_URL: "https://ktcouriers.com",
};

const controlMetadata = {
  reason: "Operator maintenance pause",
  updatedByUserId: "operator-fixture",
  updatedAt: "2026-12-15T12:00:00.000Z",
  version: 1,
};

describe("persisted commerce pause authority", () => {
  beforeEach(() => {
    findUnique.mockReset();
  });

  it("honours a legacy paused record on the live checkout path", async () => {
    findUnique.mockResolvedValue({ value: { ...controlMetadata, paused: true } });
    const fetchImpl = vi.fn();

    expect((await readGovernedCommerceControlState()).paused).toBe(true);
    const activation = await evaluateLiveCommerceActivation(liveEnvironment, { fetchImpl });
    expect(activation.publicCheckoutExposed).toBe(false);
    expect(activation.primaryBlockReason).toBe("COMMERCIAL_ACTIVATION_PAUSED");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("never treats controlled acceptance approval as an emergency-pause override", async () => {
    findUnique.mockResolvedValue({ value: { ...controlMetadata, state: "PAUSED", paused: true } });
    const fetchImpl = vi.fn();
    const activation = await evaluateLiveCommerceActivation(liveEnvironment, {
      controlledAcceptanceApproved: true,
      fetchImpl,
    });
    expect(activation.publicCheckoutExposed).toBe(false);
    expect(activation.primaryBlockReason).toBe("COMMERCIAL_ACTIVATION_PAUSED");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps new commerce paused when its persisted control cannot be read", async () => {
    findUnique.mockRejectedValue(new Error("Database read unavailable"));
    const fetchImpl = vi.fn();

    expect((await readGovernedCommerceControlState()).paused).toBe(true);
    const activation = await evaluateLiveCommerceActivation(liveEnvironment, { fetchImpl });
    expect(activation.publicCheckoutExposed).toBe(false);
    expect(activation.primaryBlockReason).toBe("COMMERCIAL_ACTIVATION_PAUSED");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    { state: "ACTIVE" },
    { ...controlMetadata },
    { ...controlMetadata, state: "UNKNOWN" },
    { ...controlMetadata, state: "ACTIVE", paused: true },
    null,
  ])("does not treat malformed persisted control %j as permission to sell", async value => {
    findUnique.mockResolvedValue({ value });
    expect((await readGovernedCommerceControlState()).paused).toBe(true);
    expect((await evaluateLiveCommerceActivation(liveEnvironment)).publicCheckoutExposed).toBe(false);
  });

  it("preserves the uninitialised default without confusing it with a failed read", async () => {
    findUnique.mockResolvedValue(null);
    expect(await readGovernedCommerceControlState()).toMatchObject({
      state: "ACTIVE", paused: false, version: 0,
    });
  });

  it("resumes from an explicit valid ACTIVE control", async () => {
    findUnique.mockResolvedValue({
      value: { ...controlMetadata, state: "ACTIVE", paused: false, version: 2 },
    });
    expect(await readGovernedCommerceControlState()).toMatchObject({
      state: "ACTIVE", paused: false, version: 2,
    });
  });
});
