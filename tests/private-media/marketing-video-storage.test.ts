import { describe, expect, it, vi } from "vitest";
import { hasBoundedMp4Container, isSupportedMarketingVideoEvidence, isMarketingVideoSelectionSupported } from "@/lib/private-media/marketing-video-policy";
import { CloudinaryImageStorage } from "@/lib/media/cloudinary-image-storage";
import { CloudinaryPrivateVideoStorageAdapter } from "@/lib/private-media/cloudinary-private-video-storage";

const box = (type: string, content: Buffer) => {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + content.length);
  header.write(type, 4, 4, "ascii");
  return Buffer.concat([header, content]);
};
const bytes = Buffer.concat([box("ftyp", Buffer.from("isom\0\0\0\0")), box("moov", Buffer.from("movie")), box("mdat", Buffer.from("data"))]);
const key = "private-media/12345678-1234-1234-1234-1234567890ab";
const config = { cloudName: "test-cloud", apiKey: "fake", apiSecret: "synthetic", prefix: "kt-courier/catalog" };
const evidence = { asset_id: "a".repeat(32), public_id: config.prefix + "/" + key, resource_type: "video", type: "authenticated", format: "mp4", duration: 30, width: 1080, height: 1920, video: { codec: "h264" } };
const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } });

describe("private campaign MP4", () => {
  it("rejects disguised, truncated and audio-only/unsupported containers before provider allocation", () => {
    expect(hasBoundedMp4Container(bytes)).toBe(true);
    expect(hasBoundedMp4Container(Buffer.from("not a video"))).toBe(false);
    expect(hasBoundedMp4Container(bytes.subarray(0, bytes.length - 1))).toBe(false);
    expect(hasBoundedMp4Container(Buffer.concat([box("ftyp", Buffer.from("M4A \0\0\0\0")), box("moov", Buffer.from("movie")), box("mdat", Buffer.from("data"))]))).toBe(false);
    expect(hasBoundedMp4Container(box("ftyp", Buffer.from("isom\0\0\0\0")))).toBe(false);
  });
  it("requires verified video metadata, H.264, duration and dimensions", () => {
    expect(isSupportedMarketingVideoEvidence(evidence)).toBe(true);
    for (const invalid of [{duration: 61}, {duration: 0}, {width: 1921}, {height: 0}, {format: "mov"}, {video: undefined}, {video: { codec: "hevc" }}]) {
      expect(isSupportedMarketingVideoEvidence({ ...evidence, ...invalid })).toBe(false);
    }
  });
  it("never allows video funding for a non-manual, unconfigured or on-platform placement", () => {
    expect(isMarketingVideoSelectionSupported("MANUAL", [["MANUAL_EXTERNAL"], ["MANUAL_EXTERNAL", "MANUAL_EXTERNAL"]])).toBe(true);
    expect(isMarketingVideoSelectionSupported("AUTOMATED_PROVIDER", [["MANUAL_EXTERNAL"]])).toBe(false);
    expect(isMarketingVideoSelectionSupported("MANUAL", [])).toBe(false);
    expect(isMarketingVideoSelectionSupported("MANUAL", [[]])).toBe(false);
    expect(isMarketingVideoSelectionSupported("MANUAL", [["MANUAL_EXTERNAL"], ["ON_PLATFORM"]])).toBe(false);
  });
  it("writes only authenticated video, checks the original checksum, and routes deletion as video", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(json(evidence)).mockResolvedValueOnce(json(evidence)).mockResolvedValueOnce(new Response(bytes)).mockResolvedValueOnce(json({ result: "ok" }));
    const storage = new CloudinaryPrivateVideoStorageAdapter(new CloudinaryImageStorage(config, request, "video"));
    await storage.write({ key, bytes, mimeType: "video/mp4" });
    expect(request.mock.calls[0][0]).toContain("/video/upload");
    expect((request.mock.calls[0][1]!.body as FormData).get("type")).toBe("authenticated");
    expect((request.mock.calls[0][1]!.body as FormData).get("media_metadata")).toBe("true");
    expect(request.mock.calls[2][0]).toContain("/asset/download");
    await storage.delete(key);
    expect(request.mock.calls[3][0]).toContain("/video/destroy");
  });
  it("fails closed when provider returns no usable video, public delivery or corrupt read-back", async () => {
    for (const data of [{...evidence, video: undefined}, {...evidence, type: "upload"}, {...evidence, duration: 61}]) {
      const request = vi.fn<typeof fetch>().mockResolvedValueOnce(json(data));
      await expect(new CloudinaryPrivateVideoStorageAdapter(new CloudinaryImageStorage(config, request, "video")).write({ key, bytes, mimeType: "video/mp4" })).rejects.toThrow();
      expect(request).toHaveBeenCalledTimes(1);
    }
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(json(evidence)).mockResolvedValueOnce(json(evidence)).mockResolvedValueOnce(new Response("corrupted"));
    await expect(new CloudinaryPrivateVideoStorageAdapter(new CloudinaryImageStorage(config, request, "video")).write({ key, bytes, mimeType: "video/mp4" })).rejects.toThrow(/checksum/);
  });
});
