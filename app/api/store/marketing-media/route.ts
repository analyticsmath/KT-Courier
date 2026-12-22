import { MARKETING_CREATIVE_MIME_TYPES, MARKETING_VIDEO_MIME, MAX_MARKETING_VIDEO_BYTES } from "@/lib/private-media/marketing-video-policy";
import type { NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import { storeAccess } from "@/lib/client-platform/store-access";
import { json, failure } from "@/lib/client-platform/api";
import { normalizeProfileImage } from "@/lib/client-platform/images.service";
import { enforceSameOriginRequest } from "@/lib/security/request-origin";
import { checkIpRateLimit, RATE_LIMITS } from "@/lib/security/rate-limit";
import { parseBoundedMultipartRequest } from "@/lib/security/bounded-upload";
import {
  PrivateMediaService,
  PrivateMediaPolicyError,
} from "@/lib/private-media/private-media.service";
export async function POST(req: NextRequest) {
  const origin = await enforceSameOriginRequest(req);
  if (origin) return origin;
  const u = await getCurrentUser();
  if (!u) return json({ error: "Sign in to continue." }, 401);
  try {
    const store = (await storeAccess(u.id, "marketing.artwork")).store;
    const rate = await checkIpRateLimit(
      req,
      `marketing-image:${u.id}`,
      RATE_LIMITS.PRIVATE_MEDIA_UPLOAD,
    );
    if (!rate.ok)
      return json({ error: "Too many uploads. Retry shortly." }, 429);
    const upload = await parseBoundedMultipartRequest(req, {
      maxSizeBytes: MAX_MARKETING_VIDEO_BYTES + 64 * 1024,
      allowedMimeTypes: MARKETING_CREATIVE_MIME_TYPES,
      maxFiles: 1,
    });
    if (upload.errorResponse) return upload.errorResponse;
    const file = upload.result.files.file;
    if (!file) return json({ error: "Select an image or MP4 video." }, 422);
    if (file.size > MAX_MARKETING_VIDEO_BYTES) return json({ error: "Campaign artwork must not exceed 4 MB." }, 413);
    const video = file.type === MARKETING_VIDEO_MIME;
    const bytes = video ? file.bytes : await normalizeProfileImage(file.bytes, false);
    return json(
      await new PrivateMediaService().upload({
        actor: { userId: u.id, role: u.role },
        ownerType: "STORE",
        ownerId: store.id,
        purpose: "OTHER",
        fileName: video ? "marketing.mp4" : "marketing.webp",
        mimeType: video ? MARKETING_VIDEO_MIME : "image/webp",
        bytes,
      }),
      201,
    );
  } catch (e) {
    return e instanceof PrivateMediaPolicyError
      ? json({ error: e.message }, e.status)
      : failure(e);
  }
}
