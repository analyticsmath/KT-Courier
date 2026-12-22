import { describe, expect, it } from "vitest";
import { validCodDepositShare, reviewedCodDepositShare } from "@/lib/payments/cod-deposit-share";

describe("versioned cash deposit share", () => {
  it("requires finite strictly interior shares at storage precision", () => {
    for (const value of [null, "0", "1", "2", "-0.5", "0.12345", "NaN", "0.0000"]) expect(validCodDepositShare(value)).toBe(false);
    for (const value of ["0.0001", "0.4", "0.5000", "0.9999"]) expect(validCodDepositShare(value)).toBe(true);
  });
  it("preserves legacy halves but denies an alternate or mismatched share without bound review", () => {
    expect(reviewedCodDepositShare("0.5", {})).toBe(true);
    expect(reviewedCodDepositShare("0.4", {})).toBe(false);
    expect(reviewedCodDepositShare("0.4", { approvedDepositPercent: "0.5" })).toBe(false);
    expect(reviewedCodDepositShare("0.4", { approvedDepositPercent: "0.4000" })).toBe(true);
    expect(reviewedCodDepositShare("0.5", { approvedDepositPercent: "0.4" })).toBe(false);
  });
});
