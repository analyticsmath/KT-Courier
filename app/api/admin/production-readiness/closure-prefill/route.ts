import { NextRequest } from "next/server";
import { z } from "zod";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { mutation, json, failure } from "@/lib/client-platform/api";
import {
  prefillCiAcceptanceDraft,
  prefillParityAcceptanceDraft,
} from "@/lib/production-readiness/closure-prefill";

const PrefillSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("CI"),
      runUrl: z.string().url(),
      expectedVersion: z.number().int().min(0),
      reason: z.string().trim().min(10).max(500).optional(),
      testsPassed: z.number().int().min(1).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("PARITY"),
      expectedVersion: z.number().int().min(0),
      vercelDeploymentId: z.string().trim().min(4).max(160),
      webDeploymentId: z.string().trim().min(4).max(160),
      operationsDeploymentId: z.string().trim().min(4).max(160),
      queryDeploymentId: z.string().trim().min(4).max(160),
      protectedDataAuditReference: z.string().trim().min(4).max(160),
      evidenceReference: z.string().trim().min(4).max(160).optional(),
      reason: z.string().trim().min(10).max(500).optional(),
    })
    .strict(),
]);

export async function POST(request: NextRequest) {
  const auth = await requireAdminApiPermission(
    PERMISSIONS.SYSTEM_READINESS_MANAGE,
    { request },
  );
  if (auth.response) return auth.response;

  const body = await mutation(
    request,
    `readiness-closure-prefill:${auth.user.id}`,
  );
  if ("response" in body) return body.response;

  const parsed = PrefillSchema.safeParse(body.body);
  if (!parsed.success) {
    return json(
      { error: "Invalid closure prefill request.", code: "INVALID_INPUT" },
      422,
    );
  }

  try {
    const draft =
      parsed.data.kind === "CI"
        ? await prefillCiAcceptanceDraft(auth.user.id, parsed.data)
        : await prefillParityAcceptanceDraft(auth.user.id, parsed.data);
    return json({ draft, status: "DRAFT" }, 201);
  } catch (err) {
    return failure(err);
  }
}
