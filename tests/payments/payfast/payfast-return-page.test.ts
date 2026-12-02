import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync("app/(payments)/payments/payfast/return/page.tsx", "utf8");

describe("Payfast return page (retired)", () => {
  it("fails closed with notFound() and exposes no PayFast confirmation UI", () => {
    expect(source).toContain("notFound()");
    expect(source).not.toMatch(/getCustomerPaymentStatus|PaymentStatusPoller|createProviderCheckoutSession|update|cancel|refund/);
  });
});
