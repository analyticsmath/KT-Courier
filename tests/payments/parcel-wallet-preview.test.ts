import { describe, expect, it } from "vitest";
import { parcelWalletPreview } from "@/lib/payments/parcel-wallet-preview";

describe("parcel wallet contribution", () => {
  it("preserves the quote, limits a deposit and handles cents without rounding", () => {
    expect(parcelWalletPreview("179.00", "50.00", "50")).toEqual({ wallet: "50.00", external: "129.00", maximum: "50.00" });
    expect(parcelWalletPreview("89.50", "179", "89.5")?.external).toBe("0.00");
    expect(parcelWalletPreview("179", "179", "179.00")?.external).toBe("0.00");
    expect(parcelWalletPreview("89.50", "179", "89.51")).toBeNull();
    expect(parcelWalletPreview("0.30", "1", "0.1")).toBeNull();
    expect(parcelWalletPreview("0.30", "1", "0.30")?.external).toBe("0.00");
    expect(parcelWalletPreview("50", "49.50", "")?.maximum).toBe("49.00");
    expect(parcelWalletPreview("50", "50", "49.50")).toBeNull();
    expect(parcelWalletPreview("179", "50", "")?.external).toBe("179.00");
  });
  it.each(["50.01", "5e1", "-2", "3.004", "Infinity", "1,000", "0x10"])("refuses %s", value => {
    expect(parcelWalletPreview("179.00", "50.00", value)).toBeNull();
  });
});
