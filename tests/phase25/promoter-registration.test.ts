import { describe, it, expect } from "vitest";
import { PromoterSignupSchema } from "@/lib/validation/auth";
import { signupVerificationReturnUrl } from "@/lib/auth/return-url";
import { hasReviewedPromoterCompliance } from "@/lib/promoters/revenue-funding-policy";
import { readFileSync } from "node:fs";
describe("KT50 registration and compliance boundaries", () => {
  const request = { accountType: "PROMOTER", fullName: "Test applicant", email: "promoter@example.test", password: "SyntheticOnly1!", confirmPassword: "SyntheticOnly1!" };
  it("validates credentials and routes verified applicants to their account", () => {
    expect(PromoterSignupSchema.safeParse(request).success).toBe(true);
    expect(PromoterSignupSchema.safeParse({ ...request, confirmPassword: "incorrect" }).success).toBe(false);
    expect(signupVerificationReturnUrl(request.email, "promoter")).toContain("returnUrl=%2Fpromoter");
  });
  it("requires an actual review record rather than self-reported status", () => {
    expect(hasReviewedPromoterCompliance(null)).toBe(false);
    expect(hasReviewedPromoterCompliance({ identityStatus: "VERIFIED" })).toBe(false);
    expect(hasReviewedPromoterCompliance({ evidenceReference: "EVIDENCE-1", reviewedAt: "invalid", reviewedByUserId: "reviewer" })).toBe(false);
    expect(hasReviewedPromoterCompliance({ evidenceReference: "EVIDENCE-1", reviewedAt: "2026-12-01T00:00:00Z", reviewedByUserId: "reviewer" })).toBe(true);
  });
  it("connects the public registration to governed account creation and durable events", () => {
    const route = readFileSync("app/api/auth/signup/route.ts", "utf8");
    expect(route).toMatch(/resolvePromotersGovernedReady/);
    expect(route).toMatch(/tx\.promoterAccount\.create/);
    expect(route).toMatch(/PROMOTER_APPLICATION_SUBMITTED/);
    expect(route).toMatch(/status: "APPLIED"/);
  });
});
