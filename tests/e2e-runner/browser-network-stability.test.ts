import { describe, expect, it } from "vitest";
import { waitForBrowserNetworkStability } from "../../scripts/browser-network-stability.mjs";

function clock() {
  let time = 0;
  return { now: () => time, sleep: async (ms: number) => { time += ms; } };
}

describe("disposable Chromium host network stabilization", () => {
  it("requires a consecutive quiet window, not a fixed delay from initial readiness", async () => {
    const timer = clock();
    const result = await waitForBrowserNetworkStability({
      ...timer, sample: () => timer.now() < 750 ? "old" : "new",
      stableMs: 1_000, intervalMs: 250, timeoutMs: 5_000,
    });
    expect(result).toEqual({ elapsedMs: 1_750, changes: 1 });
  });
  it("refuses launch on continuously changing interfaces", async () => {
    const timer = clock();
    await expect(waitForBrowserNetworkStability({
      ...timer, sample: () => String(timer.now()), stableMs: 1_000, intervalMs: 250, timeoutMs: 2_000,
    })).rejects.toThrow("did not stabilize");
  });
  it("accepts already quiet networks without altering the executed selection", async () => {
    const timer = clock();
    expect(await waitForBrowserNetworkStability({
      ...timer, sample: () => "stable", stableMs: 1_000, intervalMs: 250, timeoutMs: 5_000,
    })).toEqual({ elapsedMs: 1_000, changes: 0 });
  });
});
