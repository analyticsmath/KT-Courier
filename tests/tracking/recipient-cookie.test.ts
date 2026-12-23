import { NextRequest } from "next/server";
import { expect, it, vi } from "vitest";
import { DELETE } from "@/app/api/track/share/exchange/route";
import { TRACKING_SHARE_COOKIE_NAME } from "@/lib/shipment-documents/contracts";
import { trackingShareCookieOptions } from "@/lib/tracking/recipient-access.server";

vi.mock("@/lib/security/request-origin", () => ({ enforceSameOriginRequest: async () => null }));

it("expires the exact scoped cookie created during recipient exchange", async () => {
  const response = await DELETE(new NextRequest("https://example.test/api/track/share/exchange", { method: "DELETE" }));
  expect(response.status).toBe(200);
  const cookie = response.cookies.get(TRACKING_SHARE_COOKIE_NAME);
  expect(cookie).toMatchObject({ value: "", path: trackingShareCookieOptions(new Date()).path, maxAge: 0, httpOnly: true });
  expect(response.headers.get("set-cookie")).toContain("Path=/track");
});
