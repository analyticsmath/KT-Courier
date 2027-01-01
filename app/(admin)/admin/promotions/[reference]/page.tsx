import Link from "next/link";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { hasPermission } from "@/lib/auth/permissions";
import { prisma } from "@/lib/db/prisma";
import { AdminPromotionDraftForm, AdminPromotionActions } from "@/components/admin/AdminPromotionManager";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
import { notFound } from "next/navigation";
import { getAdminPromotionRecord } from "@/lib/client-platform/promotion-authoring.service";
import { PromotionReviewForm } from "@/components/forms/PromotionReviewForm";
import { PlatformError } from "@/lib/client-platform/contracts";
export default async function Page({
  params,
}: {
  params: Promise<{ reference: string }>;
}) {
  const user = await requireAdminPagePermission(PERMISSIONS.PROMOTIONS_READ);
  let c;
  try {
    c = await getAdminPromotionRecord(user, (await params).reference);
  } catch (e) {
    if (e instanceof PlatformError && e.status === 404) notFound();
    throw e;
  }
  const can = (permissionKey: string) => hasPermission({ userId: user.id, role: user.role, permissionKey });
  const [manage, target, submit, approve, review, budget, activate, pause, end] = await Promise.all([
    can(PERMISSIONS.PROMOTIONS_MANAGE), can(PERMISSIONS.CUSTOMERS_READ), can(PERMISSIONS.PROMOTIONS_SUBMIT),
    can(PERMISSIONS.PROMOTIONS_APPROVE), can(PERMISSIONS.PROMOTIONS_REVIEW), can(PERMISSIONS.PROMOTIONS_BUDGET_MANAGE),
    can(PERMISSIONS.PROMOTIONS_ACTIVATE), can(PERMISSIONS.PROMOTIONS_PAUSE), can(PERMISSIONS.PROMOTIONS_END),
  ]);
  const editing = c.ownerType === "PLATFORM" && ["DRAFT","REJECTED"].includes(c.status) && manage && (!c.targetedCustomerCount || target);
  const selectedTargets = editing ? [
    ...c.productIds.map(id => ({ id, label: id, kind: "PRODUCT" as const })),
    ...c.categoryIds.map(id => ({ id, label: id, kind: "CATEGORY" as const })),
    ...(target ? await prisma.promotionCampaignVersionCustomerAllowlist.findMany({
      where: { campaignVersion: { campaign: { publicReference: c.reference }, clientDraftRevision: c.revision } }, select: { customerUserId: true }, take: 1000,
    }).then(rows => rows.map(row => ({ id: row.customerUserId, label: row.customerUserId, kind: "CUSTOMER" as const }))) : []),
  ] : [];
  const actions: { endpoint: string; label: string }[] = [];
  if (c.ownerType === "PLATFORM" && c.status === "DRAFT" && submit) actions.push({ endpoint: "submit", label: user.role === "SUPER_ADMIN" ? "Submit for review" : "Submit for independent review" });
  if (c.ownerType === "PLATFORM" && c.status === "UNDER_REVIEW") {
    if (approve) actions.push({ endpoint: "approve", label: "Approve campaign rules" });
    if (review) actions.push({ endpoint: "reject", label: "Request changes" });
  }
  if (c.status === "APPROVED" && !c.hasApprovedBudget && budget) actions.push({ endpoint: "approve-initial-budget", label: "Approve proposed budget" });
  if (c.status === "APPROVED" && c.hasApprovedBudget && activate) actions.push({ endpoint: "activate", label: "Activate campaign" });
  if (c.status === "ACTIVE" && pause) actions.push({ endpoint: "pause", label: "Pause new uses" });
  if (c.status === "PAUSED" && activate) actions.push({ endpoint: "resume", label: "Resume campaign" });
  if (["ACTIVE","PAUSED"].includes(c.status) && end) actions.push({ endpoint: "end", label: "End campaign" });
  return (
    <ProtectedPageFrame>
      <ProtectedPageHeader
        title={c.name}
        description={`${c.storeName} · ${c.status}`}
      />
      <Link href="/admin/promotions">Back to promotion review</Link>
      <OperationalPanel title="Campaign rules">
        <p>{c.description}</p>
        <p>
          Discount: {c.value}
          {c.mechanism === "PERCENTAGE" ? "%" : " ZAR"} · Coupon:{" "}
          {c.couponMasked ?? "Automatic"} · Channel: {c.channel === "BOTH" ? "Parcel and marketplace" : c.channel === "PARCEL" ? "Parcel delivery" : "Marketplace"}
        </p>
        <p>
          Proposed budget: R {c.proposedBudget} · Maximum discount:{" "}
          {c.maximumDiscountAmount ?? "No cap proposed"} · Minimum subtotal:{" "}
          {c.minimumSubtotal ?? "None"}
        </p>
        <p>
          Dates (UTC): {c.startsAt} – {c.endsAt}
        </p>
        <p>
          Usage limits: {c.globalLimit} total, {c.perCustomerLimit} per customer
        </p>
        <p>
          Product targets: {c.productIds.join(", ") || "All catalog products"}
        </p>
        <p>
          Category targets:{" "}
          {c.categoryIds.join(", ") || "All catalog categories"}
        </p>
        <p>Customer audience: {c.targetedCustomerCount ? `${c.targetedCustomerCount} selected customers` : "All eligible customers"}</p>
        <p>Completed uses: {c.redemptions} · Budget {c.hasApprovedBudget ? "approved" : "awaiting approval"}</p>
        {c.reviewFeedback && <p>Feedback: {c.reviewFeedback}</p>}
      </OperationalPanel>
      {editing && <OperationalPanel title="Edit platform draft"><AdminPromotionDraftForm initial={c} selectedTargets={selectedTargets} canTargetCustomers={target} /></OperationalPanel>}
      {actions.length > 0 && <OperationalPanel title="Campaign actions"><AdminPromotionActions reference={c.reference} actions={actions} proposedBudget={c.proposedBudget} /></OperationalPanel>}
      {c.ownerType === "STORE" && c.status === "UNDER_REVIEW" && (
        <OperationalPanel title="Review">
          <PromotionReviewForm reference={c.reference} revision={c.revision} />
        </OperationalPanel>
      )}
      {c.status === "APPROVED" && (
        <p>
          Rules approved. Discounts remain inactive until funding and checkout
          activation are available.
        </p>
      )}
    </ProtectedPageFrame>
  );
}
