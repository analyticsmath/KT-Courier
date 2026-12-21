import type { NextRequest } from "next/server";
import { requireSuperAdminApi } from "@/lib/auth/admin-api";
import { enforceSameOriginRequest } from "@/lib/security/request-origin";
import { checkIpRateLimit } from "@/lib/security/rate-limit";
import { reverseCustomerWalletGrantBySuperAdmin } from "@/lib/services/admin-customer-wallet-reversal.service";
import { AdminWalletReversalError, validateAdminWalletReversal } from "@/lib/services/admin-customer-wallet-reversal-policy";

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const origin = await enforceSameOriginRequest(request);
  if (origin) return origin;
  const auth = await requireSuperAdminApi({ request });
  if (auth.response) return auth.response;
  const rate = await checkIpRateLimit(request, `admin-wallet-reversal:${auth.user.id}`, {
    max: 5, windowMs: 60 * 60 * 1000, distributedRequired: true,
  });
  const headers = new Headers({ "Cache-Control": "no-store" });
  const fail = (error: string, status: number) => Response.json({ error }, { status, headers });
  if (!rate.ok) {
    if (rate.retryAfterSeconds) headers.set("Retry-After", String(rate.retryAfterSeconds));
    return fail(rate.failClosed ? "Wallet corrections are temporarily unavailable." : "Too many wallet corrections. Try again later.", rate.failClosed ? 503 : 429);
  }
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return fail("JSON content type is required.", 415);
  let body: unknown;
  try { body = await request.json(); }
  catch { return fail("A valid JSON request is required.", 422); }
  try {
    const { id } = await params;
    const command = validateAdminWalletReversal(body);
    const correction = await reverseCustomerWalletGrantBySuperAdmin({ ...command, actorUserId: auth.user.id, customerUserId: id });
    return Response.json({ correction }, { status: correction.status === "REPLAYED" ? 200 : 201, headers });
  } catch (error) {
    if (error instanceof AdminWalletReversalError) {
      return fail(error.message, error.code === "UNAUTHORIZED" ? 403 : error.code === "GRANT_NOT_FOUND" ? 404 : error.code === "GRANT_NOT_REVERSIBLE" ? 409 : 422);
    }
    const code = (error as { code?: string })?.code;
    if (code === "LEDGER_IDEMPOTENCY_CONFLICT" || code === "LEDGER_SOURCE_REFERENCE_CONFLICT" || code === "LEDGER_JOURNAL_ALREADY_REVERSED") {
      return fail("This correction operation or source grant has already been used.", 409);
    }
    if (code === "LEDGER_INSUFFICIENT_BALANCE") return fail("The grant can no longer be fully reversed from available funds.", 409);
    return fail("The correction could not be confirmed. Retry without changing the details.", 503);
  }
}
