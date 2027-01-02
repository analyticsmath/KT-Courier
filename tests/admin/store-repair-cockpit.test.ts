import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import {
  StoreRepairCockpit,
  type StoreRepairGateItem,
} from "@/components/admin/StoreRepairCockpit";

describe("StoreRepairCockpit component", () => {
  const gates: StoreRepairGateItem[] = [
    {
      key: "identity",
      category: "IDENTITY",
      title: "Seller Legal Identity",
      ready: false,
      explanation: "Missing approved legal entity verification.",
      actionHref: "/admin/stores/store-123/seller-identity",
      actionLabel: "Review Seller Identity",
    },
    {
      key: "collection",
      category: "COLLECTION",
      title: "Collection Address & Geocode",
      ready: true,
      explanation: "Complete address with valid coordinates.",
      actionHref: "#manage-pickup-address",
      actionLabel: "Edit Collection Address",
    },
    {
      key: "settlement",
      category: "SETTLEMENT",
      title: "Commission Settlement Plan",
      ready: false,
      explanation: "No active approved commission plan.",
      actionHref: "/admin/commission-plans?storeId=store-123",
      actionLabel: "Configure Commission",
    },
  ];

  it("renders blocked state with exact blockers and action links when store is not ready", () => {
    const html = renderToStaticMarkup(
      createElement(StoreRepairCockpit, {
        storeId: "store-123",
        storeName: "Test Store",
        isPubliclyVisible: false,
        blockers: [
          "Approved legal seller identity missing or expired",
          "Active store commission plan missing or expired",
        ],
        gates,
      }),
    );

    expect(html).toContain("Store setup");
    expect(html).toContain("SETUP IN PROGRESS");
    expect(html).toContain("1 of 3 checks complete");
    expect(html).toContain("is not listed in the public shop");
    expect(html).not.toContain("sql-store-publication");
    expect(html.indexOf("Configure Commission")).toBeLessThan(html.indexOf("Completed checks"));
    expect(html).toContain("Approved legal seller identity missing or expired");
    expect(html).toContain("Active store commission plan missing or expired");
    expect(html).toContain("/admin/stores/store-123/seller-identity");
    expect(html).toContain("Review Seller Identity");
    expect(html).toContain("/admin/commission-plans?storeId=store-123");
    expect(html).toContain("Configure Commission");
  });

  it("renders PUBLICLY READY when all gates pass with zero blockers", () => {
    const passedGates = gates.map((g) => ({ ...g, ready: true }));
    const html = renderToStaticMarkup(
      createElement(StoreRepairCockpit, {
        storeId: "store-123",
        storeName: "Test Store",
        isPubliclyVisible: true,
        blockers: [],
        gates: passedGates, payableScope: true,
      }),
    );

    expect(html).toContain("PUBLICLY READY");
    expect(html).toContain("3 of 3 checks complete");
    expect(html).not.toContain("sql-store-publication: BLOCKED");
    expect(html).not.toContain("Active Publication Blockers");
  });
  it("keeps incomplete business requirements prominent even when platform payments are paused", () => {
    const html = renderToStaticMarkup(createElement(StoreRepairCockpit, {
      storeId: "store-123", storeName: "Test Store", isPubliclyVisible: false,
      blockers: [], gates, payableScope: false, ownerReviewHref: "#owner-approval",
    }));
    expect(html).toContain("SETUP IN PROGRESS");
    expect(html).toContain("Marketplace payments are paused");
    expect(html).toContain('href="#owner-approval"');
  });
  it("distinguishes a discoverable shop from a store that can accept payment", () => {
    for (const payableScope of [false, null, undefined]) {
      const html = renderToStaticMarkup(createElement(StoreRepairCockpit, {
        storeId: "store-123", storeName: "Test Store", isPubliclyVisible: true,
        blockers: [], gates: gates.map(g => ({ ...g, ready: true })), payableScope,
      }));
      expect(html).not.toContain("PUBLICLY READY");
      expect(html).toContain(payableScope === false ? "MARKETPLACE PAYMENTS PAUSED" : "REVIEW CHECKOUT");
    }
  });
});
