import { describe, expect, it } from "vitest";
import { parcelBookingDestination, parcelBookingStepHref, parcelQuoteStartHref } from "@/lib/client-platform/parcel-booking-navigation";

describe("secure parcel booking next step", () => {
  it("takes a booked consumer card payment straight to the server-authorized payment page", () => {
    expect(parcelBookingDestination({
      business: false, paymentMethod: "DIGITAL_ONLY", orderId: "order-123",
      orderNumber: "KT-2026-0001",
    })).toBe("/orders/KT-2026-0001/payment");
  });
  it("does the same for a store booking its own parcel delivery", () => {
    expect(parcelBookingDestination({
      business: true, paymentMethod: "DIGITAL_ONLY", orderId: "order-456",
      orderNumber: "KT-2026-0020",
    })).toBe("/orders/KT-2026-0020/payment");
  });
  it("takes an approved 50/50 deposit to the server-authorized payment page", () => {
    expect(parcelBookingDestination({
      business: true, paymentMethod: "DEPOSIT_PLUS_COD", orderId: "order-deposit",
      orderNumber: "KT-2026-DP01",
    })).toBe("/orders/KT-2026-DP01/payment");
  });
  it("keeps approved 100% cash-on-delivery bookings on their existing order detail page", () => {
    expect(parcelBookingDestination({
      business: false, paymentMethod: "FULL_COD", orderId: "order-123",
      orderNumber: "KT-2026-0001",
    })).toBe("/account/orders/order-123");
    expect(parcelBookingDestination({
      business: true, paymentMethod: "FULL_COD", orderId: "order-456",
      orderNumber: "KT-2026-0020",
    })).toBe("/store/orders/order-456");
  });
  it("falls back safely if an older server response lacks a public payment reference", () => {
    expect(parcelBookingDestination({
      business: false, paymentMethod: "DIGITAL_ONLY", orderId: "order-123",
    })).toBe("/account/orders/order-123");
  });
  it("encodes the reference as one path segment, not an arbitrary route", () => {
    expect(parcelBookingDestination({
      business: false, paymentMethod: "DIGITAL_ONLY", orderId: "order-123",
      orderNumber: "KT/2026?redirect=1",
    })).toBe("/orders/KT%2F2026%3Fredirect%3D1/payment");
  });
});


describe("dedicated quote-to-booking handoff", () => {
  it("keeps the quote identifier in a single encoded search parameter", () => {
    expect(parcelBookingStepHref("quote_test_123")).toBe("/quote/book?reference=quote_test_123");
    expect(parcelBookingStepHref("quote_test_123", true))
      .toBe("/quote/book?reference=quote_test_123&workspace=store");
    expect(parcelBookingStepHref("quote/x&continue=https://attacker.test"))
      .toBe("/quote/book?reference=quote%2Fx%26continue%3Dhttps%3A%2F%2Fattacker.test");
  });
  it("preserves the selected store as an encoded parameter only in the store workspace", () => {
    expect(parcelBookingStepHref("quote_test_123", true, "store/2&other=1"))
      .toBe("/quote/book?reference=quote_test_123&workspace=store&storeId=store%2F2%26other%3D1");
    expect(parcelBookingStepHref("quote_test_123", false, "store-2"))
      .toBe("/quote/book?reference=quote_test_123");
  });
});

it("preserves the selected store across COD, digital and fallback bookings only for business", () => {
  const booking = { business: true, orderId: "order-a", orderNumber: "KT-1", storeId: "store/a&b" } as const;
  expect(parcelBookingDestination({ ...booking, paymentMethod: "DIGITAL_ONLY" })).toBe("/orders/KT-1/payment?storeId=store%2Fa%26b");
  expect(parcelBookingDestination({ ...booking, paymentMethod: "FULL_COD" })).toBe("/store/orders/order-a?storeId=store%2Fa%26b");
  expect(parcelBookingDestination({ ...booking, paymentMethod: "DEPOSIT_PLUS_COD", orderNumber: null })).toBe("/store/orders/order-a?storeId=store%2Fa%26b");
  expect(parcelBookingDestination({ ...booking, business: false, paymentMethod: "DIGITAL_ONLY" })).toBe("/orders/KT-1/payment");
});

it("keeps quote retries scoped to the selected business without leaking a store into personal quotes", () => {
  expect(parcelQuoteStartHref(true, "branch&other=2")).toBe("/store/new-delivery?storeId=branch%26other%3D2");
  expect(parcelQuoteStartHref(true)).toBe("/store/new-delivery");
  expect(parcelQuoteStartHref(false, "other")).toBe("/quote");
});
