import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
import { AdminCustomerWalletReversalForm } from "@/components/admin/AdminCustomerWalletReversalForm";

describe("source-bound wallet correction UI", () => {
  it("provides exact grant selection, financial reasons and no amount override", () => {
    const html = renderToStaticMarkup(createElement(AdminCustomerWalletReversalForm, { customerUserId: "test-customer", grants: [
      { reference: "LJ-AVAILABLE", amount: "50.00", postedAt: "2026-12-01T09:00:00Z", eligible: true },
      { reference: "LJ-HELD", amount: "100.00", postedAt: "2026-12-01T10:00:00Z", eligible: false },
    ] }));
    expect(html).toContain('for="wallet-reversal-grant"');
    expect(html).toContain('for="wallet-reversal-reason"');
    expect(html).toContain("financial review required");
    expect(html).toContain("Refunds, other earned credit and reserved funds cannot be removed here.");
    expect(html).not.toContain('type="number"');
    expect(html).toMatch(/<option[^>]*(?:value="LJ-HELD"[^>]*disabled|disabled[^>]*value="LJ-HELD")/);
  });
});
