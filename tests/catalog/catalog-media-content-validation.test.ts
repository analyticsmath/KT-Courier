import { describe, expect, it } from "vitest";
import sharp from "sharp";
import { inspectCatalogMediaContent } from "@/lib/catalog/media/catalog-media-content-validation";
import { catalogPngFixture } from "@/tests/catalog/catalog-media-test-fixtures";

function webpWithChunk(chunkType: string, payload: Buffer): Buffer {
  const paddedLen = payload.length + (payload.length % 2);
  const vp8Payload = Buffer.concat([
    Buffer.from([0x10, 0x00, 0x00, 0x9d, 0x01, 0x2a, 0x90, 0x01, 0x90, 0x01]),
    Buffer.alloc(32),
  ]);
  vp8Payload.writeUInt16LE(400, 6);
  vp8Payload.writeUInt16LE(400, 8);
  const vp8Chunk = Buffer.alloc(8 + vp8Payload.length);
  vp8Chunk.write("VP8 ", 0, 4, "ascii");
  vp8Chunk.writeUInt32LE(vp8Payload.length, 4);
  vp8Payload.copy(vp8Chunk, 8);

  const extraChunk = Buffer.alloc(8 + paddedLen);
  extraChunk.write(chunkType, 0, 4, "ascii");
  extraChunk.writeUInt32LE(payload.length, 4);
  payload.copy(extraChunk, 8);

  const body = Buffer.concat([Buffer.from("WEBP", "ascii"), vp8Chunk, extraChunk]);
  const riff = Buffer.alloc(8);
  riff.write("RIFF", 0, 4, "ascii");
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

describe("catalog media content validation", () => {
  it("derives PNG MIME dimensions and size from bytes", () => {
    const bytes = catalogPngFixture();
    expect(inspectCatalogMediaContent({ bytes, declaredMimeType: "image/png", declaredByteSize: bytes.byteLength })).toMatchObject({
      detectedMimeType: "image/png",
      width: 400,
      height: 400,
      privacyInspectionPassed: true,
    });
  });

  it("rejects MIME mismatch invalid magic size mismatch metadata and excessive pixels", () => {
    const bytes = catalogPngFixture();
    expect(() => inspectCatalogMediaContent({ bytes, declaredMimeType: "image/jpeg", declaredByteSize: bytes.byteLength })).toThrow();
    expect(() => inspectCatalogMediaContent({ bytes: Uint8Array.of(1, 2, 3), declaredMimeType: "image/png", declaredByteSize: 3 })).toThrow();
    expect(() => inspectCatalogMediaContent({ bytes, declaredMimeType: "image/png", declaredByteSize: bytes.byteLength + 1 })).toThrow();
    const metadata = catalogPngFixture({ metadata: true });
    expect(() => inspectCatalogMediaContent({ bytes: metadata, declaredMimeType: "image/png", declaredByteSize: metadata.byteLength })).toThrow();
    const huge = catalogPngFixture({ width: 8_000, height: 8_000 });
    expect(() => inspectCatalogMediaContent({ bytes: huge, declaredMimeType: "image/png", declaredByteSize: huge.byteLength })).toThrow();
  });

  it("accepts valid WebP/PNG pixel streams whose compressed entropy contains accidental <svg/<script bytes", async () => {
    // Regression for CI 422 failure where compressed VP8 entropy bytes matched <svg case-insensitively.
    const vp8Payload = Buffer.concat([
      Buffer.from([0x10, 0x00, 0x00, 0x9d, 0x01, 0x2a]),
      Buffer.alloc(4),
      Buffer.from("binary<SvG<sCrIpT<?xMlentropy", "latin1"),
    ]);
    vp8Payload.writeUInt16LE(400, 6);
    vp8Payload.writeUInt16LE(400, 8);
    const vp8Chunk = Buffer.alloc(8 + vp8Payload.length + (vp8Payload.length % 2));
    vp8Chunk.write("VP8 ", 0, 4, "ascii");
    vp8Chunk.writeUInt32LE(vp8Payload.length, 4);
    vp8Payload.copy(vp8Chunk, 8);
    const webpBody = Buffer.concat([Buffer.from("WEBP", "ascii"), vp8Chunk]);
    const riff = Buffer.alloc(8);
    riff.write("RIFF", 0, 4, "ascii");
    riff.writeUInt32LE(webpBody.length, 4);
    const webp = Buffer.concat([riff, webpBody]);
    expect(inspectCatalogMediaContent({ bytes: webp, declaredMimeType: "image/webp", declaredByteSize: webp.length })).toMatchObject({
      detectedMimeType: "image/webp",
      width: 400,
      height: 400,
      privacyInspectionPassed: true,
    });

    const deterministicPng = await sharp({ create: { width: 400, height: 400, channels: 3, background: { r: 24, g: 96, b: 144 } } }).png().toBuffer();
    const normalizedWebp = await sharp(deterministicPng).webp({ quality: 85 }).toBuffer();
    expect(inspectCatalogMediaContent({ bytes: normalizedWebp, declaredMimeType: "image/webp", declaredByteSize: normalizedWebp.length })).toMatchObject({
      detectedMimeType: "image/webp",
      width: 400,
      height: 400,
    });
  });

  it("still rejects SVG payloads, trailing polyglots, and script/SVG content inside non-pixel chunks", () => {
    const svg = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
    expect(() => inspectCatalogMediaContent({ bytes: svg, declaredMimeType: "image/png", declaredByteSize: svg.length })).toThrowError(/Scriptable or polyglot content/);

    const validPng = Buffer.from(catalogPngFixture());
    const trailingPng = Buffer.concat([validPng, Buffer.from("<script>alert(1)</script>")]);
    expect(() => inspectCatalogMediaContent({ bytes: trailingPng, declaredMimeType: "image/png", declaredByteSize: trailingPng.length })).toThrow();

    const polyglotChunkWebp = webpWithChunk("JUNK", Buffer.from("<svg><script>alert(1)</script></svg>"));
    expect(() => inspectCatalogMediaContent({ bytes: polyglotChunkWebp, declaredMimeType: "image/webp", declaredByteSize: polyglotChunkWebp.length })).toThrowError(/Scriptable or polyglot content/);
  });
});
