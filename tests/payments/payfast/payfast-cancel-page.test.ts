import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync("app/(payments)/payments/payfast/cancel/page.tsx", "utf8");

describe("Payfast cancel page (retired)", () => {
  it("fails closed with notFound() and performs no payment mutation or UI rendering", () => {
    expect(source).toContain("notFound()");
    expect(source).not.toMatch(/getCustomerPaymentStatus|createProviderCheckoutSession|updateMany|delete|refund/);
  });
});
