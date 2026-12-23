import { describe, it, expect } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ParcelPaymentChoice } from "@/components/forms/ParcelPaymentChoice";

const base = { card: { eligible: true }, total: "205.85", value: "DIGITAL_ONLY" as const, onChange: () => {} };

describe("parcel payment choice UX", () => {
  it("keeps online payment usable while hiding high-risk cash and requires a verified deposit channel", () => {
    const html = renderToStaticMarkup(createElement(ParcelPaymentChoice, {
      ...base, cod: { eligible: false, amountDueAtDelivery: "205.85", reasonCode: "HIGH_RISK_AREA" },
    }));
    expect(html).not.toContain('value="DEPOSIT_PLUS_COD"');
    expect(html).toContain('value="DIGITAL_ONLY"');
    const paused = renderToStaticMarkup(createElement(ParcelPaymentChoice, {
      ...base, card: undefined, cod: { eligible: true, amountDueAtDelivery: "102.92" },
      authorizedMethods: [{ mode: "DEPOSIT_PLUS_COD", digitalRequired: "102.93", cashRequired: "102.92" }],
    }));
    expect(paused).toMatch(/<input[^>]*disabled[^>]*value="DEPOSIT_PLUS_COD"/);
  });
  it("never renders retired 100% FULL_COD and presents online vs 50/50 split cleanly", () => {
    const html = renderToStaticMarkup(createElement(ParcelPaymentChoice, {
      ...base,
      cod: { eligible: true, amountDueAtDelivery: "102.92" },
      authorizedMethods: [
        { mode: "DIGITAL_ONLY", digitalRequired: "205.85", cashRequired: "0.00" },
        { mode: "DEPOSIT_PLUS_COD", digitalRequired: "102.93", cashRequired: "102.92" },
      ],
    }));
    expect(html).toContain("Pay in full online");
    expect(html).toContain("50% online deposit + 50% cash on delivery");
    expect(html).not.toContain('value="FULL_COD"');
    expect(html).not.toContain('value="DEPOSIT_PLUS_COD" disabled');
  });

  it("does not preselect cash or offer full payment when the server returns only an approved split", () => {
    const html = renderToStaticMarkup(createElement(ParcelPaymentChoice, {
      ...base,
      cod: { eligible: true, amountDueAtDelivery: "102.92" },
      authorizedMethods: [{ mode: "DEPOSIT_PLUS_COD", digitalRequired: "102.93", cashRequired: "102.92" }],
    }));
    expect(html).not.toContain('value="DIGITAL_ONLY"');
    expect(html).toContain('value="DEPOSIT_PLUS_COD"');
    expect(html).not.toMatch(/<input[^>]*checked/);
    expect(html).toContain("Choose the approved deposit and cash split to continue");
  });

  it("explains COD approval or eligibility without offering an unsafe selection", () => {
    const html = renderToStaticMarkup(createElement(ParcelPaymentChoice, {
      ...base,
      cod: { eligible: false, amountDueAtDelivery: "205.85", reasonCode: "APPROVAL_PENDING", message: "Awaiting operational approval." },
    }));
    expect(html).toContain("50% online deposit + 50% cash on delivery");
    expect(html).toContain("Awaiting operational approval.");
    expect(html).toMatch(/<input[^>]*disabled[^>]*value="DEPOSIT_PLUS_COD"/);
  });

  it("muted disabled cash split cannot masquerade as a selectable active payment card", () => {
    const html = renderToStaticMarkup(createElement(ParcelPaymentChoice, {
      ...base,
      cod: { eligible: false, amountDueAtDelivery: "102.92", message: "Awaiting independent policy approval." },
    }));
    expect(html).toMatch(/class="block text-base font-semibold text-\[var\(--kt-public-text-muted-on-surface\)\]">50% online deposit \+ 50% cash on delivery/);
    const enabled = renderToStaticMarkup(createElement(ParcelPaymentChoice, {
      ...base,
      cod: { eligible: true, amountDueAtDelivery: "102.92" },
      authorizedMethods: [{ mode: "DEPOSIT_PLUS_COD", digitalRequired: "102.93", cashRequired: "102.92" }],
    }));
    expect(enabled).toMatch(/class="block text-base font-semibold text-\[var\(--kt-brand-navy\)\]">50% online deposit \+ 50% cash on delivery/);
  });

  it("renders 50/50 deposit as selectable only with exact server authorization", () => {
    const authorizedMethods = [{ mode: "DEPOSIT_PLUS_COD", digitalRequired: "102.93", cashRequired: "102.92" }];
    const html = renderToStaticMarkup(createElement(ParcelPaymentChoice, {
      ...base, value: "DEPOSIT_PLUS_COD", authorizedMethods,
      cod: { eligible: true, amountDueAtDelivery: "102.92" },
    }));
    expect(html).toContain("R 102.93 now + R 102.92 cash");
    expect(html).toMatch(/<input[^>]*checked[^>]*value="DEPOSIT_PLUS_COD"/);
    const denied = renderToStaticMarkup(createElement(ParcelPaymentChoice, {
      ...base, value: "DEPOSIT_PLUS_COD", authorizedMethods: [],
      cod: { eligible: true, amountDueAtDelivery: "102.92" },
    }));
    expect(denied).toMatch(/<input[^>]*disabled[^>]*value="DEPOSIT_PLUS_COD"/);
  });

  it("shows the exact independently authorized replacement share, rather than promising 50/50", () => {
    const html = renderToStaticMarkup(createElement(ParcelPaymentChoice, {
      ...base, total: "249.00", cod: { eligible: true, amountDueAtDelivery: "149.40" },
      authorizedMethods: [{ mode: "DEPOSIT_PLUS_COD", digitalRequired: "99.60", cashRequired: "149.40", depositPercent: "0.4" }],
    }));
    expect(html).toContain("40% online deposit + 60% cash on delivery");
    expect(html).toContain("R 99.60 now + R 149.40 cash");
  });
  it("never treats cash as available while the authoritative method lookup is loading", () => {
    const html = renderToStaticMarkup(createElement(ParcelPaymentChoice, { ...base, loading: true }));
    expect(html).toContain("Checking cash availability");
    expect(html).toMatch(/<input[^>]*disabled[^>]*value="DEPOSIT_PLUS_COD"/);
  });
});
