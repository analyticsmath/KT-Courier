import { prisma } from "@/lib/db/prisma";
import { redirect } from "next/navigation";
import { createHash, randomUUID } from "node:crypto";
import { headers } from "next/headers";
import { promoterSignupDestinations } from "@/lib/promoters/signup-attribution";
import { normalizePromoterCode } from "@/lib/promoters/code-security";
import { resolvePromoterProductionComposition } from "@/lib/promoters/composition-root";
import { resolveCanonicalClientIp } from "@/lib/security/client-ip";

/** Public referral landing intentionally accepts only an opaque code and always stays on an internal registration route. */
export default async function ReferralLanding({ params }: { params: Promise<{ opaqueCode: string }> }) {
  const { opaqueCode } = await params;
  let destination = "/signup";
  try {
    const normalized = normalizePromoterCode(opaqueCode);
    const root = await resolvePromoterProductionComposition();
    if (root.status !== "LOCKED") {
      const requestHeaders = await headers();
      const resolved = await root.services.lifecycle.resolvePromoterReferralCode({ code: normalized });
      const target = await prisma.promoterProgramVersion.findUnique({ where: { id: resolved.programVersionId }, include: { program: true } });
      const targetType = target?.program?.targetType;
      const destinationType = targetType === "STORE" ? promoterSignupDestinations.STORE : targetType === "DRIVER" ? promoterSignupDestinations.DRIVER : targetType === "BUSINESS_CUSTOMER" ? promoterSignupDestinations.BUSINESS_CUSTOMER : "CUSTOMER_REGISTRATION";
      const role = targetType === "STORE" ? "store" : targetType === "DRIVER" ? "driver" : targetType === "BUSINESS_CUSTOMER" ? "business-customer" : "customer";
      const clientIp = resolveCanonicalClientIp({ headers: requestHeaders }) ?? "";
      const touch = await root.services.lifecycle.recordPromoterTouch({
        operationId: `touch:${randomUUID()}`,
        programVersionId: resolved.programVersionId,
        code: normalized,
        touchType: "LINK_VISIT",
        destinationType,
        sessionFingerprint: createHash("sha256").update(requestHeaders.get("user-agent") ?? "").digest("hex"),
        networkRiskFingerprint: createHash("sha256").update(clientIp).digest("hex"),
      });
      const token = await root.services.lifecycle.createSignedReferralToken({ touchReference: touch.publicReference, programVersionReference: resolved.programVersionReference, enrollmentReference: resolved.enrollmentReference, destinationType, ttlSeconds: 900 });
      destination = `/signup?promoter_token=${encodeURIComponent(token)}&role=${role}`;
    }
  } catch { redirect("/signup"); }
  redirect(destination);
}
