import { NextRequest } from "next/server";
import { z } from "zod";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { json, mutation } from "@/lib/client-platform/api";
import { ModuleActivationError } from "@/lib/governance/module-activation";
import {
  readGovernedCommerceControlState,
  setGovernedCommerceControlState,
} from "@/lib/governance/commercial-scope";

const ControlSchema = z
  .object({
    action: z.enum(["PAUSE", "RESUME"]),
    reason: z.string().trim().min(5).max(300),
  })
  .strict();

export async function GET(request: NextRequest) {
  const auth = await requireAdminApiPermission(
    PERMISSIONS.SYSTEM_READINESS_MANAGE,
    { request },
  );
  if (auth.response) return auth.response;

  const control = await readGovernedCommerceControlState();
  return json({ control });
}

export async function POST(request: NextRequest) {
  const auth = await requireAdminApiPermission(
    PERMISSIONS.SYSTEM_READINESS_MANAGE,
    { request },
  );
  if (auth.response) return auth.response;

  const body = await mutation(request, `readiness-control:${auth.user.id}`);
  if ("response" in body) return body.response;

  const parsed = ControlSchema.safeParse(body.body);
  if (!parsed.success) {
    return json(
      { error: "Provide action (PAUSE or RESUME) and reason.", code: "INVALID_INPUT" },
      422,
    );
  }

  try {
    const control = await setGovernedCommerceControlState(auth.user.id, {
      paused: parsed.data.action === "PAUSE",
      reason: parsed.data.reason,
    });
    return json({ control });
  } catch (error) {
    if (error instanceof ModuleActivationError) {
      return json({ error: error.message, code: error.code }, error.status);
    }
    return json({ error: "Failed to update commercial control.", code: "CONTROL_ERROR" }, 500);
  }
}
