import { CloudinaryImageStorage, CloudinaryImageStorageError, cloudinaryImageConfig } from "@/lib/media/cloudinary-image-storage";
import { PrivateMediaStorageError, type PrivateMediaStorageAdapter } from "./private-media-storage";
import { hasBoundedMp4Container, MAX_MARKETING_VIDEO_BYTES, MARKETING_VIDEO_MIME } from "./marketing-video-policy";

export const CLOUDINARY_PRIVATE_VIDEO_CODE = "CLOUDINARY_AUTHENTICATED_VIDEO";

export class CloudinaryPrivateVideoStorageAdapter implements PrivateMediaStorageAdapter {
  readonly code = CLOUDINARY_PRIVATE_VIDEO_CODE;
  constructor(private readonly storage: CloudinaryImageStorage) {}
  private async operation<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); } catch (error) {
      if (error instanceof CloudinaryImageStorageError) throw new PrivateMediaStorageError(error.code === "MISSING" ? "PRIVATE_MEDIA_STORAGE_MISSING" : error.code === "INVALID_VIDEO" ? "PRIVATE_MEDIA_VIDEO_INVALID" : "PRIVATE_MEDIA_STORAGE_FAILURE", error.message);
      throw error;
    }
  }
  async write(input: { key: string; bytes: Uint8Array; mimeType: string }) {
    if (input.mimeType !== MARKETING_VIDEO_MIME || !hasBoundedMp4Container(input.bytes)) throw new PrivateMediaStorageError("PRIVATE_MEDIA_STORAGE_FAILURE", "The campaign video is not an eligible MP4 container.");
    await this.operation(() => this.storage.write(input.key, input.bytes, MAX_MARKETING_VIDEO_BYTES));
  }
  read(key: string) { return this.operation(() => this.storage.read(key, MAX_MARKETING_VIDEO_BYTES)); }
  async delete(key: string) { await this.operation(() => this.storage.delete(key)); }
}
export function createCloudinaryPrivateVideoStorageAdapter(): PrivateMediaStorageAdapter {
  const config = cloudinaryImageConfig();
  if (!config) throw new PrivateMediaStorageError("PRIVATE_MEDIA_STORAGE_NOT_CONFIGURED", "Authenticated campaign video storage is not configured.");
  return new CloudinaryPrivateVideoStorageAdapter(new CloudinaryImageStorage(config, fetch, "video"));
}
