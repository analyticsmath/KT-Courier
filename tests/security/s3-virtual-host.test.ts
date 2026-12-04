import { describe, expect, it, vi } from "vitest";
import { buildS3ObjectUrl, parseS3ConfigFromEnv, signedS3Fetch } from "@/lib/storage/s3-sigv4";
import { S3PrivateMediaStorageAdapter } from "@/lib/private-media/private-media-storage";

const env = {
  NODE_ENV: "production",
  PRIVATE_MEDIA_S3_ENDPOINT: "https://t3.storageapi.dev",
  PRIVATE_MEDIA_S3_BUCKET: "kt-private-example",
  PRIVATE_MEDIA_S3_REGION: "auto",
  PRIVATE_MEDIA_S3_ACCESS_KEY_ID: "example-key",
  PRIVATE_MEDIA_S3_SECRET_ACCESS_KEY: "example-secret",
  PRIVATE_MEDIA_S3_URL_STYLE: "virtual-host",
};

describe("S3 virtual-host addressing", () => {
  it("preserves legacy path style and rejects invalid virtual configuration", () => {
    const path = parseS3ConfigFromEnv("PRIVATE_MEDIA_S3", { env: { ...env, PRIVATE_MEDIA_S3_URL_STYLE: undefined } })!;
    expect(buildS3ObjectUrl(path, "private-media/a.pdf").href).toBe("https://t3.storageapi.dev/kt-private-example/private-media/a.pdf");
    const virtual = parseS3ConfigFromEnv("PRIVATE_MEDIA_S3", { env })!;
    expect(buildS3ObjectUrl(virtual, "private-media/a.pdf").href).toBe("https://kt-private-example.t3.storageapi.dev/private-media/a.pdf");
    expect(parseS3ConfigFromEnv("PRIVATE_MEDIA_S3", { env: { ...env, PRIVATE_MEDIA_S3_URL_STYLE: "invalid" } })).toBeNull();
    expect(parseS3ConfigFromEnv("PRIVATE_MEDIA_S3", { env: { ...env, PRIVATE_MEDIA_S3_BUCKET: "bad.bucket" } })).toBeNull();
  });

  it("signs virtual-host report requests without following redirects", async () => {
    const config = parseS3ConfigFromEnv("PRIVATE_MEDIA_S3", { env })!;
    const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
    await signedS3Fetch(config, { method: "PUT", key: "reports/a.csv", body: new Uint8Array([1]) }, fetcher);
    const [url, init] = fetcher.mock.calls[0];
    expect(String(url)).toBe("https://kt-private-example.t3.storageapi.dev/reports/a.csv");
    expect(init?.redirect).toBe("error");
    expect((init?.headers as Record<string, string>).authorization).toContain("SignedHeaders=host;x-amz-content-sha256;x-amz-date");
  });

  it("uses the same addressing contract in private media", async () => {
    const config = parseS3ConfigFromEnv("PRIVATE_MEDIA_S3", { env })!;
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 200 }));
    try {
      const adapter = new S3PrivateMediaStorageAdapter(config);
      const key = "private-media/12345678-1234-1234-1234-123456789abc";
      await adapter.write({ key, bytes: new Uint8Array([1]), mimeType: "application/pdf" });
      const [url, init] = fetcher.mock.calls[0];
      expect(String(url)).toBe("https://kt-private-example.t3.storageapi.dev/private-media/12345678-1234-1234-1234-123456789abc");
      expect(init?.redirect).toBe("error");
    } finally { fetcher.mockRestore(); }
  });
});
