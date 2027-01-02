import { NextRequest } from "next/server";
import { z } from "zod";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { json, mutation } from "@/lib/client-platform/api";
import { ModuleActivationError } from "@/lib/governance/module-activation";
import {
  OPTIONAL_COMMERCIAL_CAPABILITIES,
  COMMERCIAL_SCOPE_EXCLUSION_KEYS,
  readGovernedCommercialLaunchScope,
  readOptionalModuleActivation,
  requestCommercialLaunchScope,
  requestOptionalModuleActivation,
  reviewCommercialLaunchScope,
  reviewOptionalModuleActivation,
} from "@/lib/governance/commercial-scope";

const ActionSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("REQUEST_SCOPE"),
      approve: z.literal(true).optional(),
      mode: z.enum(["PARCEL_DIGITAL_V1", "MARKETPLACE_DIGITAL_V1", "CORE_LAUNCH_V1", "CUSTOM", "FULL_COMMERCIAL_SCOPE"]),
      excludedCapabilities: z.array(z.enum(COMMERCIAL_SCOPE_EXCLUSION_KEYS)).optional(),
      expectedVersion: z.number().int().min(0),
      reason: z.string().trim().min(10).max(500),
    })
    .strict(),
  z
    .object({
      action: z.literal("REVIEW_SCOPE"),
      expectedVersion: z.number().int().min(1),
      decision: z.enum(["APPROVE", "REVOKE"]),
      reason: z.string().trim().min(5).max(500),
    })
    .strict(),
  z
    .object({
      action: z.literal("REQUEST_MODULE"),
      approve: z.literal(true).optional(),
      moduleKey: z.enum(OPTIONAL_COMMERCIAL_CAPABILITIES),
      expectedVersion: z.number().int().min(0),
      reason: z.string().trim().min(10).max(500),
    })
    .strict(),
  z
    .object({
      action: z.literal("REVIEW_MODULE"),
      moduleKey: z.enum(OPTIONAL_COMMERCIAL_CAPABILITIES),
      expectedVersion: z.number().int().min(1),
      decision: z.enum(["APPROVE", "REVOKE"]),
      reason: z.string().trim().min(5).max(500),
    })
    .strict(),
]);

export async function GET(request: NextRequest) {
  const auth = await requireAdminApiPermission(
    PERMISSIONS.SYSTEM_READINESS_MANAGE,
    { request },
  );
  if (auth.response) return auth.response;

  const [scope, subscriptions, promoters, advertising] = await Promise.all([
    readGovernedCommercialLaunchScope(),
    readOptionalModuleActivation("SUBSCRIPTIONS"),
    readOptionalModuleActivation("PROMOTERS"),
    readOptionalModuleActivation("ADVERTISING"),
  ]);

  return json({
    scope,
    optionalModules: { subscriptions, promoters, advertising },
  });
}

export async function POST(request: NextRequest) {
  const auth = await requireAdminApiPermission(
    PERMISSIONS.SYSTEM_READINESS_MANAGE,
    { request },
  );
  if (auth.response) return auth.response;

  const body = await mutation(request, `readiness-scope:${auth.user.id}`);
  if ("response" in body) return body.response;

  const parsed = ActionSchema.safeParse(body.body);
  if (!parsed.success) {
    return json(
      { error: "Invalid scope or optional module request.", code: "INVALID_INPUT" },
      422,
    );
  }

  try {
    const cmd = parsed.data;
    if ("approve" in cmd && cmd.approve && auth.user.role !== "SUPER_ADMIN") {
      return json({ error: "Only a Super Admin can save and approve together." }, 403);
    }
    if (cmd.action === "REQUEST_SCOPE") {
      const scope = await requestCommercialLaunchScope(auth.user.id, cmd);
      return json({ scope }, 201);
    }
    if (cmd.action === "REVIEW_SCOPE") {
      const scope = await reviewCommercialLaunchScope(auth.user.id, {
        expectedVersion: cmd.expectedVersion,
        action: cmd.decision,
        reason: cmd.reason,
      });
      return json({ scope });
    }
    if (cmd.action === "REQUEST_MODULE") {
      const moduleState = await requestOptionalModuleActivation(auth.user.id, cmd);
      return json({ module: moduleState }, 201);
    }
    const moduleState = await reviewOptionalModuleActivation(auth.user.id, {
      moduleKey: cmd.moduleKey,
      expectedVersion: cmd.expectedVersion,
      action: cmd.decision,
      reason: cmd.reason,
    });
    return json({ module: moduleState });
  } catch (error) {
    if (error instanceof ModuleActivationError) {
      return json({ error: error.message, code: error.code }, error.status);
    }
    return json({ error: "Commercial scope update failed.", code: "SCOPE_ERROR" }, 500);
  }
}
