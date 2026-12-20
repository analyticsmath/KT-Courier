import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UserRole } from "@/types/db";

const mocks = vi.hoisted(() => ({
  getCurrentUser: vi.fn(),
  redirect: vi.fn((url: string): never => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
  cookieJar: {
    get: vi.fn(),
    set: vi.fn(),
  },
}));

vi.mock("next/font/local", () => ({
  default: () => ({ variable: "mock-font", style: {} }),
}));

vi.mock("next/navigation", () => ({
  redirect: mocks.redirect,
  usePathname: () => "/",
}));

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => mocks.cookieJar),
}));

vi.mock("@/lib/auth/current-user", () => ({
  getCurrentUser: mocks.getCurrentUser,
}));

import { validateSameOriginRequest } from "@/lib/security/request-origin";

function readRepoFile(relativePath: string): string {
  return readFileSync(path.resolve(process.cwd(), relativePath), "utf8");
}

describe("P1-02 unified identity, session continuity, origins, and address prefill", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("wires MarketingFooter account link dynamically via usePublicAccountRoute", () => {
    const footer = readRepoFile("components/public-v3/redesign/MarketingFooter.tsx");
    expect(footer).toContain("usePublicAccountRoute");
    expect(footer).not.toMatch(/\[\s*["']Your account["']\s*,\s*["']\/login["']\s*\]/);
  });

  it("redirects an already-authenticated user visiting /login away from the sign-in screen", async () => {
    const { default: LoginPage } = await import("@/app/(auth)/login/page");

    mocks.getCurrentUser.mockResolvedValue({
      id: "usr_customer_1",
      role: UserRole.CUSTOMER,
      status: "ACTIVE",
    });

    await expect(
      LoginPage({ searchParams: Promise.resolve({ returnUrl: "/shop" }) }),
    ).rejects.toThrow("NEXT_REDIRECT:/shop");

    await expect(
      LoginPage({ searchParams: Promise.resolve({}) }),
    ).rejects.toThrow("NEXT_REDIRECT:/account");
  });

  it("redirects wrong-role authenticated users to their portal in requireRole instead of /login", async () => {
    const { requireRole } = await import("@/lib/auth/guards");

    mocks.getCurrentUser.mockResolvedValue({
      id: "usr_customer_1",
      role: UserRole.CUSTOMER,
      status: "ACTIVE",
    });

    await expect(requireRole(UserRole.STORE)).rejects.toThrow("NEXT_REDIRECT:/account");

    mocks.getCurrentUser.mockResolvedValue({
      id: "usr_store_1",
      role: UserRole.STORE,
      status: "ACTIVE",
    });
    await expect(requireRole(UserRole.CUSTOMER)).rejects.toThrow("NEXT_REDIRECT:/store");
  });

  it("respects USE_HOST_COOKIE=false on kt_public_quote cookie in production HTTP environments", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("USE_HOST_COOKIE", "false");
    mocks.cookieJar.get.mockReturnValue(undefined);

    const { guestQuoteOwner } = await import("@/lib/client-platform/guest-quote-owner");
    const owner = await guestQuoteOwner(true);
    expect(readRepoFile("lib/client-platform/delivery.service.ts")).toContain('from "./guest-quote-owner"');

    expect(owner).toMatch(/^guest:[a-f0-9]{64}$/);
    expect(mocks.cookieJar.set).toHaveBeenCalledWith(
      "kt_public_quote",
      expect.stringMatching(/^[a-f0-9]{64}$/),
      expect.objectContaining({
        httpOnly: true,
        secure: false,
        sameSite: "lax",
        path: "/",
      }),
    );
  });

  it("accepts ktcouriers.com apex and www origins in production when NEXT_PUBLIC_APP_URL configures either canonical domain", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("ALLOWED_ORIGINS", "");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://www.ktcouriers.com");

    const apexReq = new Request("https://www.ktcouriers.com/api/checkout/chk_123/delivery-address", {
      method: "PUT",
      headers: { origin: "https://ktcouriers.com" },
    });
    expect(validateSameOriginRequest(apexReq).ok).toBe(true);

    const lookalikeReq = new Request("https://www.ktcouriers.com/api/checkout/chk_123/delivery-address", {
      method: "PUT",
      headers: { origin: "https://ktcouriers.com.evil.test" },
    });
    expect(validateSameOriginRequest(lookalikeReq)).toMatchObject({ ok: false, status: 403 });
  });

  it("uses resolveStorePickupSuburb rather than copying unit line2 into suburb in store parcel quote flows", () => {
    const newDeliveryPage = readRepoFile("app/(store)/store/new-delivery/page.tsx");
    expect(newDeliveryPage).toContain("resolveStorePickupSuburb");
    expect(newDeliveryPage).not.toMatch(/suburb:\s*address\.suburb\s*\?\?\s*address\.line2/);

    const quoteForm = readRepoFile("components/forms/PublicDeliveryQuoteForm.tsx");
    expect(quoteForm).toContain("resolveStorePickupSuburb");
    expect(quoteForm).not.toMatch(/source\.suburb\s*\?\?\s*source\.line2/);
    expect(quoteForm).not.toMatch(/value\.suburb\s*\?\?\s*value\.line2/);
  });

  it("strips mismatched savedAddressId pin evidence when checkout street address is manually changed", async () => {
    const prefillMod = await import("@/lib/marketplace-checkout/customer-checkout-prefill");
    const checkoutSource = readRepoFile("components/public-v2/commerce/CheckoutExperience.tsx");

    expect(checkoutSource).toContain("checkoutSavedAddressEvidence");
    expect(typeof prefillMod.checkoutSavedAddressEvidence).toBe("function");

    const saved = {
      id: "addr_1",
      type: "CUSTOMER",
      label: "Home",
      isDefault: true,
      contactName: "Nomsa",
      contactPhone: "0821111111",
      line1: "15 Example Street",
      line2: "Unit 4B",
      suburb: "Rosebank",
      city: "Johannesburg",
      province: "Gauteng",
      postalCode: "2196",
      country: "ZA",
      accessNotes: null,
      formattedAddress: "15 Example Street, Rosebank, Johannesburg",
      placeId: null,
      latitude: -26.1467,
      longitude: 28.0416,
    };

    expect(
      prefillMod.checkoutSavedAddressEvidence({
        mappedAddress: { placeId: null, latitude: -26.1467, longitude: 28.0416 },
        selectedSavedAddress: saved,
        entered: { line1: "15 Example Street", suburb: saved.suburb, postalCode: saved.postalCode, city: "Johannesburg", province: "Gauteng" },
      }),
    ).toEqual({
      savedAddressId: "addr_1",
      latitude: -26.1467,
      longitude: 28.0416,
    });

    expect(
      prefillMod.checkoutSavedAddressEvidence({
        mappedAddress: { placeId: null, latitude: -26.1467, longitude: 28.0416 },
        selectedSavedAddress: saved,
        entered: { line1: "99 Different Road", city: "Johannesburg", province: "Gauteng" },
      }),
    ).toEqual({});
  });
});
