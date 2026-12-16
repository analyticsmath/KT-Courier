import type { NextRequest } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { newSubscriptionReference } from "@/lib/subscriptions/subscription-plan.service";
import { enforceSubscriptionMutation, readSubscriptionJson, subscriptionApiError, subscriptionJson } from "@/lib/subscriptions/api-policy";

const draftSchema = z.object({ code: z.string().trim().regex(/^[A-Za-z0-9_-]{3,64}$/), name: z.string().trim().min(3).max(100), description: z.string().trim().max(500).optional(), subjectType: z.enum(["CUSTOMER", "STORE"]) }).strict();
export async function GET(request: NextRequest) {
  const auth = await requireAdminApiPermission(PERMISSIONS.SUBSCRIPTION_PROGRAMS_READ, { request }); if (auth.response) return auth.response;
  try { return subscriptionJson({ programs: await prisma.subscriptionProgram.findMany({ orderBy: { createdAt: "desc" }, take: 200 }) }); } catch (error) { return subscriptionApiError(error); }
}
export async function POST(request: NextRequest) {
  const limited = await enforceSubscriptionMutation(request); if (limited) return limited;
  const auth = await requireAdminApiPermission(PERMISSIONS.SUBSCRIPTION_PROGRAMS_MANAGE, { request }); if (auth.response) return auth.response;
  try {
    const body = draftSchema.safeParse(await readSubscriptionJson(request));
    if (!body.success) return subscriptionJson({ error: "Enter a valid programme code, name and subject." }, 422);
    const program = await prisma.subscriptionProgram.create({ data: { ...body.data, publicReference: newSubscriptionReference("subprog"), status: "DRAFT" } });
    return subscriptionJson({ program }, 201);
  } catch (error) { return subscriptionApiError(error); }
}
