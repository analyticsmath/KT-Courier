import { describe, expect, it } from "vitest";
import { parsePaymentReconciliationOptions } from "../../scripts/scan-payment-reconciliation.mjs";

describe("payment reconciliation command options", () => {
  it("defaults to a bounded dry run", () => {
    expect(parsePaymentReconciliationOptions([])).toEqual({ mode: "DRY_RUN", limit: 100 });
  });

  it("accepts an explicit apply operation with a bounded batch", () => {
    expect(parsePaymentReconciliationOptions(["--apply", "--limit", "25"])).toEqual({ mode: "APPLY", limit: 25 });
  });

  it.each([
    ["--apply", "--dry-run"], ["--apply", "--apply"], ["--limit"],
    ["--limit", "0"], ["--limit", "501"], ["--limit", "1.5"],
    ["--limit", "10", "--limit", "20"], ["--provider", "PAYFAST"],
  ].map(argv => ({ argv })))("rejects ambiguous or unsupported options: $argv", ({ argv }) => {
    expect(() => parsePaymentReconciliationOptions(argv)).toThrow();
  });
});
