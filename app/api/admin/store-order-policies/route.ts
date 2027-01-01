import { type NextRequest } from "next/server";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { createStoreOrderOperationalPolicy, activateStoreOrderOperationalPolicy, approveStoreOrderOperationalPolicy, rejectStoreOrderOperationalPolicy, submitStoreOrderOperationalPolicy } from "@/lib/store-orders/operational-policy.service";
import { exactKeys, enforceStoreOrderMutation, integer, storeOrderBody, storeOrderError, storeOrderJson, text } from "@/lib/store-orders/api-policy";
import { hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";

export async function GET(request: NextRequest) {
  const auth = await requireAdminApiPermission("store_orders.read", { request }); if (auth.response) return auth.response;
  try { return storeOrderJson({ policies: await prisma.storeOrderOperationalPolicy.findMany({ orderBy: [{ name: "asc" }, { versionNumber: "desc" }] }) }); } catch (error) { return storeOrderError(error); }
}

export async function POST(request: NextRequest) {
  try {
    const blocked = await enforceStoreOrderMutation(request, "store"); if (blocked) return blocked;
    const auth = await requireAdminApiPermission("store_order_policies.manage", { request }); if (auth.response) return auth.response;
    const body = await storeOrderBody(request); const action = text(body, "action", 3, 20);
    const publishing = action === "saveAndActivate" || action === "publish";
    if (publishing && auth.user.role !== "SUPER_ADMIN") return storeOrderJson({ error: "Super Admin approval is required." }, 403);
    if (publishing || action === "approve" || action === "reject" || action === "activate") {
      if (!await hasPermission({ userId: auth.user.id, role: auth.user.role, permissionKey: "store_order_policies.approve" }))
        return storeOrderJson({ error: "You need store-order policy approval access." }, 403);
    }
    const expectedActive = () => body.expectedActive === null ? null : text(body, "expectedActive", 5, 128);
    if (action === "create" || action === "saveAndActivate") {
      exactKeys(body, ["action", "name", "versionNumber", "acceptanceWindowSeconds", "customerDecisionWindowSeconds", "maximumPrepMinutes", "maximumPrepExtensionMinutes", "maximumIssueCount", "maximumSubstitutionProposalsPerLine", "substitutionMode", "effectiveFrom", "effectiveUntil", ...(publishing ? ["expectedActive"] : [])]);
      const draft = {
        name: text(body, "name", 3, 120),
        versionNumber: integer(body, "versionNumber"),
        acceptanceWindowSeconds: integer(body, "acceptanceWindowSeconds"),
        customerDecisionWindowSeconds: integer(body, "customerDecisionWindowSeconds"),
        maximumPrepMinutes: integer(body, "maximumPrepMinutes"),
        maximumPrepExtensionMinutes: integer(body, "maximumPrepExtensionMinutes"),
        maximumIssueCount: integer(body, "maximumIssueCount"),
        maximumSubstitutionProposalsPerLine: integer(body, "maximumSubstitutionProposalsPerLine"),
        substitutionMode: text(body, "substitutionMode", 3, 40) as "REFUND_ONLY" | "CUSTOMER_APPROVAL_REQUIRED" | "PREAPPROVED_CHOICES_ONLY",
        effectiveFrom: new Date(text(body, "effectiveFrom", 20, 40)),
        effectiveUntil: typeof body.effectiveUntil === "string" && body.effectiveUntil ? new Date(body.effectiveUntil) : null };
      const policy = publishing ? await activateStoreOrderOperationalPolicy({
        ownerAction: "CREATE_AND_PUBLISH", draft, activatedByUserId: auth.user.id, expectedActive: expectedActive(),
      }) : await createStoreOrderOperationalPolicy(draft);
      return storeOrderJson({ policy }, 201);
    }
    if (action === "publish") {
      exactKeys(body, ["action", "reference", "expectedStatus", "expectedActive"]);
      const expectedStatus = body.expectedStatus;
      if (expectedStatus !== "DRAFT" && expectedStatus !== "UNDER_REVIEW") return storeOrderJson({ error: "Review the latest draft." }, 422);
      const policy = await activateStoreOrderOperationalPolicy({
        ownerAction: "PUBLISH", publicReference: text(body, "reference", 5, 128), activatedByUserId: auth.user.id,
        expectedStatus, expectedActive: expectedActive(),
      });
      return storeOrderJson({ policy });
    }
    if (action === "submit") { exactKeys(body, ["action", "reference"]); return storeOrderJson({ policy: await submitStoreOrderOperationalPolicy(text(body, "reference", 5, 128)) }); }
    if (action === "approve") { exactKeys(body, ["action", "reference"]); return storeOrderJson({ policy: await approveStoreOrderOperationalPolicy({ publicReference: text(body, "reference", 5, 128), approvedByUserId: auth.user.id }) }); }
    if (action === "reject") { exactKeys(body, ["action", "reference", "reasonCode", "operationId"]); return storeOrderJson({ policy: await rejectStoreOrderOperationalPolicy({ publicReference: text(body, "reference", 5, 128), rejectedByUserId: auth.user.id, reasonCode: text(body, "reasonCode", 3, 80), operationId: text(body, "operationId", 12, 160) }) }); }
    if (action === "activate") { exactKeys(body, ["action", "reference", "expectedActive"]); return storeOrderJson({ policy: await activateStoreOrderOperationalPolicy({ publicReference: text(body, "reference", 5, 128), activatedByUserId: auth.user.id, expectedActive: expectedActive() }) }); }
    return storeOrderJson({ error: "Unsupported policy action." }, 422);
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === "P2002") return storeOrderJson({ error: "This name and version already exist. Choose a new version." }, 409);
    if (code === "P2025" || code === "P2034") return storeOrderJson({ error: "The policy changed. Refresh before trying again." }, 409);
    return storeOrderError(error);
  }
}
