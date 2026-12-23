import { describe, expect, it, vi } from "vitest";
import { companyContactSummary, readCompanyContact } from "@/lib/public-site/company-contact.server";
import { faqContactSections, publicFaqJsonLd } from "@/lib/public-faq/faqs";
import { renderCanonicalEmail } from "@/lib/email/email-renderer";

const profile = {
  legalName: "Example & Partners Ltd", tradingName: "Example & Partners", registrationNumber: "REG-A", vatNumber: "VAT-A",
  businessEmail: "shop@example.test", supportEmail: "assist@example.test",
  telephoneNumbers: ["+27 12 345 6789", "+27 12 345 6789", "invalid", 17, "021 123 4567"],
  physicalAddress: { line1: "private records" }, documentIdentityMetadata: { key: "private key" },
};

describe("public business contact profile", () => {
  it("uses the effective version, projecting only business contact and issuer fields", async () => {
    const findFirst = vi.fn().mockResolvedValue(profile);
    const now = new Date("2026-12-23T00:00:00Z");
    const contact = await readCompanyContact({ companyProfileVersion: { findFirst } } as never, now);
    expect(findFirst).toHaveBeenCalledWith({
      where: { status: "ACTIVE", effectiveAt: { lte: now } }, orderBy: { versionNumber: "desc" },
      select: { legalName: true, tradingName: true, registrationNumber: true, vatNumber: true,
        supportEmail: true, businessEmail: true, telephoneNumbers: true },
    });
    expect(contact.telephoneNumbers).toEqual(["+27 12 345 6789", "021 123 4567"]);
    expect(contact.businessEmail).toBe(profile.businessEmail);
    expect(JSON.stringify(contact)).not.toContain("private");
  });

  it("keeps support discoverable during an outage and rejects malformed links", async () => {
    const findFirst = vi.fn().mockRejectedValue(new Error("profile unavailable"));
    const fallback = await readCompanyContact({ companyProfileVersion: { findFirst } } as never);
    expect(fallback).toEqual(companyContactSummary(null));
    expect(fallback.supportEmail).toBe("support@ktcouriers.com");
    expect(fallback.businessEmail).toBe("info@ktcouriers.com");
    expect(companyContactSummary({ ...profile, businessEmail: "x?cc=user@example.test", supportEmail: "phone only",
      telephoneNumbers: ["support@example.test", "0123456789?text", "0100100100;extra"] }))
      .toMatchObject({ businessEmail: fallback.businessEmail, supportEmail: fallback.supportEmail, telephoneNumbers: [] });
  });

  it("keeps rendered FAQ text and structured data aligned with the email footer", () => {
    const brand = companyContactSummary(profile);
    const sections = faqContactSections(brand.supportEmail);
    const json = publicFaqJsonLd(sections);
    expect(json).toContain(profile.supportEmail);
    expect(json).not.toContain("support@ktcouriers.com");
    expect(JSON.parse(json).mainEntity.map((question: { acceptedAnswer: { text: string } }) => question.acceptedAnswer.text))
      .toEqual(sections.flatMap(s => s.items.map(item => item.answer)));
    const email = renderCanonicalEmail({ title: "Order received", body: "Thank you.", brand });
    for (const expected of ["Example &amp; Partners", "REG-A", "VAT-A", profile.supportEmail]) expect(email).toContain(expected);
    expect(email).not.toContain("private");
  });
});
