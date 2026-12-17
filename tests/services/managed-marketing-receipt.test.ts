import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { resolveManagedMarketingReceiptHoldingAccount } from "@/lib/advertising/managed-marketing-receipt";
const gross = new Prisma.Decimal("115.00");
function receipt() {
  return {type: "EXTERNAL_PAYMENT_RECEIPT", currency: "ZAR", totalDebits: gross, totalCredits: gross, entries: [
    {direction: "DEBIT", amount: gross, account: {id: "cash", walletId: "platform", code: "PLATFORM-CASH-CLEARING-ZAR", purpose: "CASH_CLEARING", category: "ASSET", currency: "ZAR"}},
    {direction: "CREDIT", amount: gross, account: {id: "held", walletId: "platform", code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY", currency: "ZAR"}},
  ]};
}
describe("managed-marketing verified payment receipt", () => {
  it("uses the actual Paystack holding account", () => expect(resolveManagedMarketingReceiptHoldingAccount(receipt(), "platform", gross)?.id).toBe("held"));
  it("supports historical advertising funding receipts", () => {
    const journal = receipt();
    journal.entries[1].account.code = "PLATFORM-ADVERTISING-FUNDS-HELD-ZAR";
    journal.entries[1].account.purpose = "ADVERTISING_FUNDS_HELD";
    expect(resolveManagedMarketingReceiptHoldingAccount(journal, "platform", gross)?.id).toBe("held");
  });
  it.each([
    (j: ReturnType<typeof receipt>) => { j.entries[1].amount = new Prisma.Decimal("114.99"); },
    (j: ReturnType<typeof receipt>) => { j.entries[1].account.walletId = "other"; },
    (j: ReturnType<typeof receipt>) => { j.entries[1].account.currency = "USD"; },
    (j: ReturnType<typeof receipt>) => { j.entries[1].account.purpose = "AVAILABLE"; },
    (j: ReturnType<typeof receipt>) => { j.entries[1].direction = "DEBIT"; },
    (j: ReturnType<typeof receipt>) => { j.entries.pop(); },
    (j: ReturnType<typeof receipt>) => { j.entries.push(j.entries[0]); },
    (j: ReturnType<typeof receipt>) => { j.type = "ACCOUNT_TRANSFER"; },
  ])("rejects a receipt with invalid evidence %#", mutate => {
    const journal = receipt(); mutate(journal);
    expect(resolveManagedMarketingReceiptHoldingAccount(journal, "platform", gross)).toBeNull();
  });
});
