import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
import { StoreSellerIdentityForm } from "@/components/store/StoreSellerIdentityForm";
import { suggestSellerIdentityVersion } from "@/lib/validation/store-seller-identity";

describe("unregistered seller identity onboarding", () => {
  it("shows accurate individual seller guidance and browser-valid identity version rules", () => {
    const html = renderToStaticMarkup(createElement(StoreSellerIdentityForm, { currentReference: null }));
    expect(html).toMatch(/unregistered (?:business|seller)/i);
    expect(html).toMatch(/legal name of the owner/i);
    expect(html).toMatch(/Registration reference.*optional/i);
    expect(html).toMatch(/PAMMY_BAKES_V1/);
    const pattern = html.match(/pattern="([^"]+)"[^>]*name="identityVersion"/)?.[1];
    expect(pattern).toBeDefined();
    const constraint = new RegExp(`^(?:${pattern})$`, "v");
    expect(constraint.test("PAMMY_BAKES_V1")).toBe(true);
    expect(constraint.test("Pammy Bakes")).toBe(false);
    expect(html).toMatch(/Upload supporting document/);
    expect(html).toMatch(/sourceEvidenceReference/);
    expect(html).toMatch(/id="seller-evidence-reference"[^>]*readonly=""/i);
  });

  it("lets a returning store owner choose an already uploaded private verification document", () => {
    const reference = "PMO-12345678-1234-1234-1234-123456789abc";
    const html = renderToStaticMarkup(createElement(StoreSellerIdentityForm, { currentReference: null, existingEvidence: [{ publicReference: reference, uploadedAt: "2026-12-10T10:00:00.000Z" }] }));
    expect(html).toContain("Use a previously uploaded verification document");
    expect(html).toContain('value="' + reference + '"');
    expect(html).toContain("2026-12-10");
    expect(html).toContain("a new review is still required");
  });
  it("auto-suggests canonical identityVersion from trading or legal name without spaces", () => {
    expect(suggestSellerIdentityVersion("Pammy Bakes")).toBe("PAMMY_BAKES_V1");
    expect(suggestSellerIdentityVersion("Pammy's Bakery & Cafe", 2)).toBe("PAMMYS_BAKERY_CAFE_V2");
    expect(suggestSellerIdentityVersion("PAMMY_BAKES_V1")).toBe("PAMMY_BAKES_V1");
    expect(suggestSellerIdentityVersion("   ")).toBe("");
  });
});
