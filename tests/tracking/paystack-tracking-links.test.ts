import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PaystackReturnContent } from "@/components/payments/PaystackReturnContent";

const render = (storeContextId?: string, canTrack = true) => renderToStaticMarkup(
  createElement(PaystackReturnContent, {
    cancelledInBrowser: false, storeContextId, canTrack,
    initialPayment: {
      status: "SUCCEEDED", provider: "PAYSTACK", amount: "100.00", currency: "ZAR",
      publicReference: "pay_sample", orderReference: "KT-2026-123456", updatedAt: "2026-12-01T10:00:00Z",
    },
  }),
);

describe("parcel payment return links", () => {
  it("preserves the same explicit business for the receipt and tracking", () => {
    const html = render("store-2");
    expect(html).toContain('href="/orders/KT-2026-123456/payment?storeId=store-2"');
    expect(html).toContain('href="/track?reference=KT-2026-123456&amp;workspace=store&amp;storeId=store-2"');
  });
  it("keeps personal payment links in personal tracking", () => {
    expect(render()).toContain('href="/track?reference=KT-2026-123456"');
  });
  it("keeps the receipt but omits tracking for finance-only staff", () => {
    const html = render("store-2", false);
    expect(html).toContain("Payment details");
    expect(html).not.toContain('href="/track');
  });
});
