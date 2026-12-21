import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import { isUntouchedAdminWalletGrant, validateAdminWalletReversal } from "@/lib/services/admin-customer-wallet-reversal-policy";

const command = { grantReference: "LJ-12345678-1234-1234-1234-123456789ABC", reason: "Incorrect customer courtesy credit", operationId: "correction-123" };
const d = (s: string) => new Prisma.Decimal(s);
describe("source-bound unspent wallet corrections", () => {
  it("normalizes the audit reason and source reference without accepting an arbitrary amount", () => {
    expect(validateAdminWalletReversal(command)).toEqual(command);
    expect(() => validateAdminWalletReversal({ ...command, amount: "50.00" })).toThrow();
    expect(() => validateAdminWalletReversal({ ...command, grantReference: "other-payment" })).toThrow();
    expect(() => validateAdminWalletReversal({ ...command, reason: "short" })).toThrow();
    expect(() => validateAdminWalletReversal({ ...command, operationId: "a" })).toThrow();
  });
  it("allows an untouched grant even when debits preceded its issue", () => {
    expect(isUntouchedAdminWalletGrant("500.00", d("500"), d("50"), d("50"))).toBe(true);
  });
  it("does not recover spent funds using later unrelated credits or released reservations", () => {
    expect(isUntouchedAdminWalletGrant("500.00", d("501"), d("600"), d("50"))).toBe(false);
    expect(isUntouchedAdminWalletGrant("500.00", d("500"), d("49.99"), d("50"))).toBe(false);
  });
  it("only allows legacy grants if lifetime debit is zero, and rejects malformed evidence", () => {
    expect(isUntouchedAdminWalletGrant(undefined, d("0"), d("50"), d("50"))).toBe(true);
    expect(isUntouchedAdminWalletGrant(undefined, d("1"), d("500"), d("50"))).toBe(false);
    expect(isUntouchedAdminWalletGrant(null, d("0"), d("50"), d("50"))).toBe(false);
    expect(isUntouchedAdminWalletGrant("0.00", d("0"), d("0"), d("0"))).toBe(false);
  });
});
