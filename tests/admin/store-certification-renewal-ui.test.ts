// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
import { StoreCheckoutCertificationPanel } from "@/components/admin/StoreCheckoutCertificationPanel";

it("offers renewed review when an approved certificate has expired", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(React.createElement(StoreCheckoutCertificationPanel, { storeId: "store", initialNeedsRenewal: true, initial: {
      status: "APPROVED", revision: 1, preparedAt: "2020-01-01T00:00:00Z", approvedAt: "2020-01-02T00:00:00Z", expiresAt: "2020-02-01T00:00:00Z",
      preparedByUserId: "one", approvedByUserId: "two", routeEvidenceReference: "route-reference", routeEvidenceDigest: "a".repeat(64), checkoutEvidenceReference: "checkout-reference", checkoutEvidenceDigest: "b".repeat(64),
    } })));
    expect(host.textContent).toContain("RENEWAL REQUIRED");
    expect(host.querySelector("#cert-route-ref")).not.toBeNull();
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it("only offers approval for the real-source proof, not manual evidence", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  const initial = {
    status: "PENDING_REVIEW", revision: 1, preparedAt: "2026-01-01T00:00:00Z", approvedAt: null,
    expiresAt: "2027-01-01T00:00:00Z", preparedByUserId: "one", approvedByUserId: null,
    routeEvidenceReference: "route-reference", routeEvidenceDigest: "a".repeat(64),
    checkoutEvidenceReference: "checkout-reference", checkoutEvidenceDigest: "b".repeat(64),
  };
  try {
    await act(async () => root.render(React.createElement(StoreCheckoutCertificationPanel, {
      storeId: "store", initial: { ...initial, evidenceType: "CONFIGURATION_CAPABILITY_PREFLIGHT" },
    })));
    expect(host.textContent).toContain("This evidence cannot be approved for a live storefront");
    expect(host.textContent).not.toContain("Approve checkout");
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});


it("provides the real-source preparation flow without legacy hashes and prevents immediate self approval", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const response = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ status: "PENDING_REVIEW", revision: 1,
    evidenceType: "REAL_STORE_CATALOG_CHECKOUT_CAPABILITY_PROOF", engineProof: { stageResults: [] } }) });
  vi.stubGlobal("fetch", response);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(React.createElement(StoreCheckoutCertificationPanel, { storeId: "store", initial: null, currentAdminUserId: "preparer" })));
    expect(host.querySelector("details")?.open).toBe(false);
    const form = host.querySelector("#cert-preflight-note")?.closest("form");
    expect(form?.querySelector("#cert-route-ref")).toBeNull();
    await act(async () => form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(response).toHaveBeenCalledWith("/api/admin/stores/store/checkout-certification", expect.objectContaining({ method: "POST", body: JSON.stringify({ mode: "PREFLIGHT" }) }));
    const approval = [...host.querySelectorAll("button")].find(button => button.textContent?.includes("Approve checkout"));
    expect(approval?.disabled).toBe(true);
    expect(host.querySelector("#cert-route-ref")).toBeNull();
    expect(host.textContent).toContain("Dual-control requires a different administrator");
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it("shows the approved outcome from persisted state after a route refresh, not only local mutation feedback", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(React.createElement(StoreCheckoutCertificationPanel, { storeId: "store", initial: {
      status: "APPROVED", revision: 2, preparedAt: "2026-01-01T00:00:00Z", approvedAt: "2026-01-02T00:00:00Z", expiresAt: "2027-01-01T00:00:00Z",
      preparedByUserId: "one", approvedByUserId: "two", routeEvidenceReference: "route-reference", routeEvidenceDigest: "a".repeat(64), checkoutEvidenceReference: "checkout-reference", checkoutEvidenceDigest: "b".repeat(64),
      evidenceType: "REAL_STORE_CATALOG_CHECKOUT_CAPABILITY_PROOF",
    } })));
    expect(host.textContent).toContain("Checkout approved. Check the store’s public status above.");
    expect(host.textContent).not.toContain("Approve checkout");
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});

it("runs the checkout engine and signs only the returned revision for the Super Admin", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const send = vi.fn()
    .mockResolvedValueOnce({ ok: true, json: async () => ({ status: "PENDING_REVIEW", revision: 17,
      evidenceType: "REAL_STORE_CATALOG_CHECKOUT_CAPABILITY_PROOF", engineProof: { stageResults: [] } }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ status: "APPROVED", revision: 18 }) });
  vi.stubGlobal("fetch", send);
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    await act(async () => root.render(React.createElement(StoreCheckoutCertificationPanel, {
      storeId: "store", initial: null, currentAdminUserId: "owner", isSuperAdmin: true,
    })));
    const sign = [...host.querySelectorAll("button")].find(button => button.textContent === "Check and approve checkout");
    expect(sign).toBeDefined();
    await act(async () => sign!.click());
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][1]).toMatchObject({ method: "PATCH", body: JSON.stringify({ expectedRevision: 17 }) });
    expect(host.textContent).toContain("Checkout approved.");
  } finally { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); }
});
