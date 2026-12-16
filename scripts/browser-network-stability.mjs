import { networkInterfaces } from "node:os";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

/** A topology signature, not a connectivity probe. Ignore volatile route-use counters. */
export function browserHostNetworkTopology() {
  const interfaces = Object.entries(networkInterfaces()).sort(([a], [b]) => a.localeCompare(b))
    .map(([name, addresses]) => [name, (addresses ?? []).map(({ family, address, netmask, scopeid, internal }) =>
      JSON.stringify([family, address, netmask, scopeid ?? 0, internal])).sort()]);
  let routes = [];
  if (process.platform === "linux") {
    // Docker can change host routes after its HTTP health probes succeed.
    // Linux route usage/refcounts are not topology and must not reset the timer.
    routes = readFileSync("/proc/net/route", "utf8").trim().split("\n").slice(1).map(line => {
      const fields = line.trim().split(/\s+/);
      return [fields[0], fields[1], fields[2], fields[3], fields[6], fields[7]].join(" ");
    }).sort();
  }
  return JSON.stringify([interfaces, routes]);
}

/** No retry of the browser tests, no network-error allowlist, no skipped gate.
 * Wait for consecutive quiet samples before launching Chromium on the host.
 * A runner with continuing topology changes fails explicitly and provides no receipt.
 */
export async function waitForBrowserNetworkStability({
  sample = browserHostNetworkTopology,
  now = () => performance.now(),
  sleep = (/** @type {number} */ ms) => delay(ms),
  stableMs = 8_000,
  timeoutMs = 45_000,
  intervalMs = 250,
} = {}) {
  if (!(intervalMs > 0 && stableMs >= intervalMs && timeoutMs >= stableMs)) {
    throw new Error("Invalid browser network stability bounds.");
  }
  const started = now();
  let last = sample();
  let stableSince = started;
  let changes = 0;
  while (now() - started < timeoutMs) {
    await sleep(intervalMs);
    const observedAt = now();
    const current = sample();
    if (current !== last) {
      last = current;
      stableSince = observedAt;
      changes++;
    }
    if (observedAt - started <= timeoutMs && observedAt - stableSince >= stableMs) {
      return { elapsedMs: Math.round(observedAt - started), changes };
    }
  }
  throw new Error("Disposable browser host network did not stabilize before its bounded deadline.");
}
