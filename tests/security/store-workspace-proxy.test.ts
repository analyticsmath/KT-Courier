import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { proxy } from "@/proxy";
describe("workspace forwarding on the Railway origin", () => {
  beforeEach(() => vi.stubEnv("VERCEL", "0"));
  afterEach(() => vi.unstubAllEnvs());
  const request = (path: string, supplied?: string) => new NextRequest("https://example.test" + path, { headers: supplied ? { "x-kt-store-context": supplied } : {} });
  it("forwards the URL-selected store to API authorization, replacing forged headers", () => {
    const result = proxy(request("/api/store/banners?storeId=selected", "other"));
    expect(result.headers.get("x-middleware-request-x-kt-store-context")).toBe("selected");
    expect(result.headers.get("x-middleware-next")).toBe("1");
  });
  it("does not let a browser invent a workspace header without a URL selection", () => {
    const result = proxy(request("/api/store/banners", "other"));
    expect(result.headers.get("x-middleware-request-x-kt-store-context")).toBeNull();
  });
  it("rejects ambiguous or empty context instead of selecting another store", () => {
    expect(proxy(request("/api/store/banners?storeId=first&storeId=second")).status).toBe(409);
    expect(proxy(request("/api/store/banners?storeId=")).status).toBe(409);
    expect(proxy(request("/store/profile?storeId=first&storeId=second")).status).toBe(409);
  });
});
