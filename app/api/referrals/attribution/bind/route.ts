import type { NextRequest } from "next/server";
import { enforceSameOriginRequest } from "@/lib/security/request-origin";
import { checkIpRateLimit } from "@/lib/security/rate-limit";
import { tooManyRequests, unprocessable } from "@/lib/api/response";
import { verifyPromoterReferralToken } from "@/lib/promoters/code-security";

/** Attribution can only be created by the canonical registration transaction.
 * The old endpoint remains as migration guidance, never an arbitrary-subject writer. */
export async function POST(request: NextRequest) {
  const origin = await enforceSameOriginRequest(request, { path: "/api/referrals/attribution/bind" });
  if (origin) return origin;
  const rate = await checkIpRateLimit(request, "promoter-attribution-bind", { max: 10, windowMs: 10 * 60 * 1000 });
  if (!rate.ok) return tooManyRequests(rate.retryAfterSeconds);
  try {
    const body = await request.json();
    if (typeof body?.token !== "string") return unprocessable("A signed referral token is required.");
    verifyPromoterReferralToken(body.token);
    return Response.json({ code: "REGISTRATION_REQUIRED", error: "Use the referral link to register a new account. Existing accounts cannot be attributed." }, { status: 409 });
  } catch {
    return unprocessable("Referral token is invalid or expired.");
  }
}
