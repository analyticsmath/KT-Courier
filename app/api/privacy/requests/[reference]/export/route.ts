import type { NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import { badRequest, notFound, serviceUnavailable, unauthorized } from "@/lib/api/response";
import { buildPrivacyExport, getPrivacyRequest, PrivacyRequestError } from "@/lib/services/privacy-requests.service";
import { canDownloadPrivacyExport, approvedPrivacyExportCategories } from "@/lib/privacy/request-workflow";
import { prisma } from "@/lib/db/prisma";

export async function GET(_request: NextRequest, { params }: { params: Promise<{ reference: string }> }) {
  const user = await getCurrentUser();
  if (!user) return unauthorized();
  const { reference } = await params;
  try {
    const request = await getPrivacyRequest(reference, user.id);
    if (!request) return notFound("Privacy request not found.");
    if (!canDownloadPrivacyExport({
      requestType: request.requestType, status: request.status, identityVerificationStatus: request.identityVerificationStatus,
      decision: request.decision, completedAt: request.completedAt, scope: request.scope, exportReview: request.exportReview, requestContext: request.requestContext,
    })) return badRequest("The verified export is unavailable or expired. Contact support or submit a new request.");
    const categories = approvedPrivacyExportCategories(request);
    if (!categories?.length) return badRequest("No self-service categories were approved. Contact support.");
    const data = await buildPrivacyExport(user.id, categories);
    await prisma.adminActivityLog.create({ data: { actorUserId: user.id, action: "VIEW", entityType: "PrivacyRequest", message: "Downloaded own verified privacy export.", metadata: { publicReference: reference } } });
    const safeReference = reference.replace(/[^A-Z0-9_-]/gi, "_");
    return Response.json({ data }, { headers: {
      "Cache-Control": "private, no-store, max-age=0", "X-Content-Type-Options": "nosniff", Vary: "Cookie",
      "Content-Disposition": `attachment; filename="KT-privacy-${safeReference}.json"`,
    } });
  } catch (error) {
    if (error instanceof PrivacyRequestError && error.code === "PRIVACY_REQUEST_NOT_OWNER") return notFound("Privacy request not found.");
    return serviceUnavailable("Privacy export could not be prepared. Try again or contact support.");
  }
}
