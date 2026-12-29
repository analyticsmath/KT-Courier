// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MarketplaceTrustedPackageManager } from "@/components/admin/MarketplaceTrustedPackageManager";
import { packagingPeriodEnded } from "@/lib/marketplace-checkout/effective-packaging";

it("removes approval and activation at the exclusive end without selecting retirement", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const start = new Date("2026-12-29T09:00:00.000Z");
  vi.setSystemTime(start);
  const end = new Date(start.getTime() + 60_000).toISOString();
  const host = document.createElement("div");
  const root = createRoot(host);
  const version = { packages: [], createdByUserId: "author", effectiveFrom: start.toISOString(),
    effectiveTo: end, updatedAt: start.toISOString(), approvedAt: null, approvedByUserId: null };
  try {
    await act(async () => root.render(createElement(MarketplaceTrustedPackageManager, {
      initial: [
        { ...version, version: 2, status: "DRAFT" },
        { ...version, version: 1, status: "APPROVED", approvedAt: start.toISOString(), approvedByUserId: "second" },
      ], actorId: "second", canManage: true,
    })));
    const select = () => host.querySelector<HTMLSelectElement>("#packaging-v2 select")!;
    expect(host.textContent).toContain("Activate reviewed packaging");
    select().value = "APPROVE";
    expect(select().value).toBe("APPROVE");
    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(host.textContent).not.toContain("Approve independently");
    expect(host.textContent).not.toContain("Activate reviewed packaging");
    expect(host.textContent).toContain("Retire packaging version");
    expect(select().value).toBe("");
    expect(packagingPeriodEnded(null, Date.now())).toBe(false);
    expect(packagingPeriodEnded(end, Date.now() - 1)).toBe(false);
    expect(packagingPeriodEnded(end, Date.now())).toBe(true);
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
