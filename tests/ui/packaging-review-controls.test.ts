// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MarketplaceTrustedPackageManager } from "@/components/admin/MarketplaceTrustedPackageManager";

it("explains who can approve and never preselects retirement", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const initial = [{
    version: 4, status: "DRAFT" as const, createdByUserId: "maker",
    approvedByUserId: null, approvedAt: null, effectiveFrom: "2020-01-01T00:00:00Z",
    effectiveTo: "2020-01-02T00:00:00Z", updatedAt: "2020-01-01T00:00:00Z", packages: [],
  }];
  const versions = [{ ...initial[0], version: 5, effectiveTo: null }, ...initial];
  const render = async (actorId: string, canManage: boolean, isSuperAdmin = false) => act(async () => {
    root.render(React.createElement(MarketplaceTrustedPackageManager, { initial: versions, actorId, canManage, isSuperAdmin }));
  });
  try {
    await render("maker", true);
    expect(host.textContent).toContain("You created this draft");
    expect(host.textContent).toContain("period has ended");
    expect(host.querySelector('option[value="APPROVE"]')).toBeNull();
    expect(host.querySelector<HTMLSelectElement>('select[name="action"]')?.value).toBe("");
    await render("reviewer", false);
    expect(host.textContent).toContain("Read-only access");
    expect(host.querySelector('select[name="action"]')).toBeNull();
    await render("reviewer", true);
    expect(host.querySelector('#packaging-v5 option[value="APPROVE"]')).toBeTruthy();
    expect(host.querySelector('#packaging-v4 option[value="APPROVE"]')).toBeNull();
    expect(host.querySelector('#packaging-v4 option[value="RETIRE"]')).toBeTruthy();
    expect(host.querySelector<HTMLSelectElement>('select[name="action"]')?.checkValidity()).toBe(false);
    await render("maker", true, true);
    expect(host.textContent).not.toContain("You created this draft");
    expect(host.querySelector('#packaging-v4 button[value="APPROVE_AND_ACTIVATE"]')).toBeNull();
    const publish = host.querySelector<HTMLButtonElement>('#packaging-v5 button[value="APPROVE_AND_ACTIVATE"]')!;
    expect(publish.textContent).toBe("Approve and activate");
    const request = vi.fn().mockResolvedValue({ ok: false, json: async () => ({ error: "Version changed." }) });
    vi.stubGlobal("fetch", request);
    await act(async () => publish.click());
    expect(request).not.toHaveBeenCalled();
    host.querySelector<HTMLInputElement>('#package-review-5')!.value = "Checked seller measurements";
    await act(async () => publish.click());
    expect(request).toHaveBeenCalledTimes(1);
    expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({
      action: "APPROVE_AND_ACTIVATE", version: 5,
      expectedUpdatedAt: versions[0].updatedAt, reason: "Checked seller measurements",
    });
    expect(host.textContent).toContain("Version changed.");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it.each([true, false])("reviews the actual store and offer from the queue, owner=%s", async isSuperAdmin => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const row = {
    storeId: "store", offerReference: "CO-apple", revision: crypto.randomUUID(), lengthCm: 10, widthCm: 8,
    heightCm: 5, weightKg: 0.4, description: "Boxed apples", submittedAt: "2026-11-14T06:00:00Z",
    offer: { storeName: "Farmer", sku: "APPLE", version: 5, variantReference: "CV-apple", state: "READY" },
  };
  const request = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ declarations: [row] }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ status: isSuperAdmin ? "ACTIVE" : "DRAFT", offerReference: row.offerReference }) })
    .mockResolvedValueOnce({ ok: true, json: async () => isSuperAdmin ? [{
      version: 1, status: "ACTIVE", createdByUserId: "reviewer", approvedByUserId: "reviewer", ownerApproved: true,
      approvedAt: new Date().toISOString(), effectiveFrom: new Date().toISOString(), effectiveTo: null,
      packages: [{ ...row, publicationVersion: "5", variantReference: row.offer.variantReference, modifiers: [],
        authorityReference: "vendor_catalog_packaging:CO-apple:" + row.revision }],
    }] : [] });
  vi.stubGlobal("fetch", request);
  try {
    await act(async () => root.render(React.createElement(MarketplaceTrustedPackageManager,
      { initial: [], actorId: "reviewer", canManage: true, isSuperAdmin })));
    await act(async () => host.querySelector("button")!.click());
    expect(host.textContent).toContain("Farmer · APPLE");
    const button = host.querySelector("article button") as HTMLButtonElement;
    expect(button.textContent).toBe(isSuperAdmin ? "Approve and activate package" : "Prepare packaging review");
    await act(async () => button.click());
    expect(JSON.parse(request.mock.calls[1][1].body)).toEqual(isSuperAdmin
      ? { action: "APPROVE_VENDOR_PACKAGE", storeId: row.storeId, offerReference: row.offerReference, offerVersion: 5, revision: row.revision }
      : { offerReference: row.offerReference, revision: row.revision, expectedVersion: 0, reason: expect.any(String) });
    if (isSuperAdmin) {
      expect(host.textContent).toContain("Measurements approved for one packed unit");
      expect(host.querySelector("article button")).toBeNull();
    }
    expect(host.textContent).toContain(isSuperAdmin ? "Package activated for APPLE" : "another authorised administrator");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
