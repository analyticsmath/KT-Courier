export const MAX_MARKETING_VIDEO_BYTES = 4 * 1024 * 1024;
export const MAX_MARKETING_VIDEO_SECONDS = 60;
export const MARKETING_VIDEO_MIME = "video/mp4";
export const MARKETING_CREATIVE_MIME_TYPES = ["image/jpeg", "image/png", "image/webp", MARKETING_VIDEO_MIME] as const;

/** Reject masquerading uploads before provider allocation. Content decoding and
 * media limits are independently verified by the authenticated video provider. */
export function hasBoundedMp4Container(bytes: Uint8Array): boolean {
  if (bytes.length < 24 || bytes.length > MAX_MARKETING_VIDEO_BYTES) return false;
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  let fileType = false, movie = false, media = false;
  const brands = new Set(["isom", "iso2", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1"]);
  while (offset < buffer.length) {
    if (offset + 8 > buffer.length) return false;
    let length = buffer.readUInt32BE(offset);
    const kind = buffer.toString("ascii", offset + 4, offset + 8);
    let header = 8;
    if (length === 1) {
      if (offset + 16 > buffer.length) return false;
      const extended = buffer.readBigUInt64BE(offset + 8);
      if (extended > BigInt(buffer.length - offset)) return false;
      length = Number(extended);
      header = 16;
    } else if (length === 0) {
      length = buffer.length - offset;
    }
    if (length < header || offset + length > buffer.length) return false;
    if (offset === 0 && kind !== "ftyp") return false;
    if (kind === "ftyp") {
      if (fileType || length < header + 8 || !brands.has(buffer.toString("ascii", offset + header, offset + header + 4))) return false;
      fileType = true;
    }
    if (kind === "moov" && length > header) movie = true;
    if (kind === "mdat" && length > header) media = true;
    offset += length;
  }
  return fileType && movie && media;
}

export function isSupportedMarketingVideoEvidence(evidence: {
  format?: unknown; duration?: unknown; width?: unknown; height?: unknown;
  video?: { codec?: unknown } | null;
}): boolean {
  return evidence.format === "mp4" &&
    typeof evidence.duration === "number" && Number.isFinite(evidence.duration) &&
    evidence.duration > 0 && evidence.duration <= MAX_MARKETING_VIDEO_SECONDS &&
    typeof evidence.width === "number" && Number.isInteger(evidence.width) && evidence.width > 0 && evidence.width <= 1920 &&
    typeof evidence.height === "number" && Number.isInteger(evidence.height) && evidence.height > 0 && evidence.height <= 1920 &&
    evidence.video?.codec === "h264";
}


// On-platform advertising surfaces are still-image slots. A reviewed video
// may only be used by a real manual publisher on a configured external slot.
export function isMarketingVideoSelectionSupported(mode: unknown, placementKinds: readonly (readonly string[])[]): boolean {
  return mode === "MANUAL" && placementKinds.length > 0 &&
    placementKinds.every(channel => channel.length > 0 && channel.every(kind => kind === "MANUAL_EXTERNAL"));
}
