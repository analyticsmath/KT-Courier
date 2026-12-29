import { NextRequest } from "next/server";
import { z } from "zod";
import { readCheckoutControlPanel } from "@/lib/production-readiness/checkout-control.server";
import { digitalCheckoutConfig } from "@/lib/runtime/digital-checkout";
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
    action: z.enum(["PAUSE", "RESUME", "ENABLE_DIGITAL", "ENABLE_PARCEL_COD", "DISABLE_PARCEL_COD"]),
    policies: z.array(z.string().min(1).max(128)).max(500).optional(),
    expectedVersion: z.number().int().nonnegative().optional(),
    scopeVersion: z.number().int().nonnegative().optional(),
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
  return json({ control: { ...control, digitalCheckout: undefined } });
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
      { error: "Provide a valid checkout action and reason.", code: "INVALID_INPUT" },
      422,
    );
  }

  try {
    let personalCod;
    if (parsed.data.action === "ENABLE_PARCEL_COD" || parsed.data.action === "DISABLE_PARCEL_COD") {
      if (auth.user.role !== "SUPER_ADMIN") return json({ error: "Only a Super Admin can change personal parcel COD." }, 403);
      const panel = await readCheckoutControlPanel();
      const enabled = parsed.data.action === "ENABLE_PARCEL_COD";
      if (!panel.personalCod || panel.version !== parsed.data.expectedVersion || panel.scopeVersion !== parsed.data.scopeVersion ||
          (enabled && (!panel.personalCod.policies?.length || JSON.stringify(panel.personalCod.policies) !== JSON.stringify(parsed.data.policies)))) {
        return json({ error: "Payment settings or policies changed. Review them before retrying." }, 409);
      }
      personalCod = { enabled, scopeVersion: panel.scopeVersion, policies: parsed.data.policies ?? [] };
    }
    let enableDigital;
    if (parsed.data.action === "ENABLE_DIGITAL") {
      if (auth.user.role !== "SUPER_ADMIN") return json({ error: "Only a Super Admin can enable live payments." }, 403);
      const panel = await readCheckoutControlPanel();
      const config = digitalCheckoutConfig(process.env);
      if (!config || !panel.canEnableDigital || panel.version !== parsed.data.expectedVersion ||
          panel.scopeVersion !== parsed.data.scopeVersion) {
        return json({ error: "Checkout settings changed. Refresh to see the current status." }, 409);
      }
      enableDigital = { config, scopeVersion: panel.scopeVersion };
    }
    const control = await setGovernedCommerceControlState(auth.user.id, {
      expectedVersion: parsed.data.expectedVersion,
      enableDigital,
      personalCod,
      paused: parsed.data.action === "PAUSE",
      reason: parsed.data.reason,
    });
    return json({ control: { ...control, digitalCheckout: undefined } });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "P2034") {
      return json({ error: "Checkout settings changed. Refresh before trying again." }, 409);
    }
    if (error instanceof ModuleActivationError) {
      return json({ error: error.message, code: error.code }, error.status);
    }
    return json({ error: "Failed to update commercial control.", code: "CONTROL_ERROR" }, 500);
  }
}
