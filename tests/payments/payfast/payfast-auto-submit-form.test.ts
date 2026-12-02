import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("Payfast auto-submit form retirement", () => {
  it("keeps the Payfast auto-submit form component permanently removed", () => {
    expect(existsSync(path.resolve(process.cwd(), "components/payments/PayfastAutoSubmitForm.tsx"))).toBe(false);
  });
});
