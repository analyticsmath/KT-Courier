import { isActiveSuperAdmin } from "@/lib/auth/owner-approval.server";
import { hasPolicyApproval } from "@/lib/auth/policy-approval";
import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { withLedgerRetry } from "@/lib/ledger/retry";
import { cashbackOfferSchema } from "./cashback-policy";
import { assertPromotionsProductionReady, isActualProductionInstance } from "@/lib/promotions/production-lock";
import { evaluateLiveCommerceActivation } from "@/lib/runtime/commercial-release-authority.server";
import { newCommerceAdmissionBlockReason } from "@/lib/runtime/new-commerce-admission.server";

export async function createCashbackDraft(raw: unknown, actorUserId: string) {
  const input = cashbackOfferSchema.parse(raw);
  const hash = createHash("sha256").update(JSON.stringify({ ...input, customerIds: [...input.customerIds].sort() })).digest("hex");
  return withLedgerRetry(() => prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${input.operationId},0))`;
    const actor = await tx.user.findUnique({ where: { id: actorUserId }, select: { role: true, status: true, isQaAcceptance: true } });
    if (!actor || !["ADMIN", "SUPER_ADMIN"].includes(actor.role) || actor.status !== "ACTIVE" || actor.isQaAcceptance) throw new Error("Active administrator required.");
    const prior = await tx.customerCashbackOffer.findUnique({ where: { operationId: input.operationId } });
    if (prior) {
      if (prior.createdByUserId !== actorUserId || prior.requestHash !== hash) throw new Error("Offer request conflicts with earlier submission.");
      return prior;
    }
    if (input.customerIds.length && await tx.user.count({ where: { id: { in: input.customerIds }, role: "CUSTOMER", status: "ACTIVE", isQaAcceptance: false } }) !== input.customerIds.length) throw new Error("Select active commercial customer accounts.");
    const offer = await tx.customerCashbackOffer.create({ data: {
      ...input, publicReference: `CB-${randomUUID().toUpperCase()}`, requestHash: hash,
      value: new Prisma.Decimal(input.value), minimumAmount: new Prisma.Decimal(input.minimumAmount),
      maximumAmount: new Prisma.Decimal(input.maximumAmount), approvedBudget: new Prisma.Decimal(input.approvedBudget),
      startsAt: new Date(input.startsAt), endsAt: new Date(input.endsAt), createdByUserId: actorUserId,
    } });
    await tx.adminActivityLog.create({ data: { actorUserId, action: "CREATE", entityType: "CustomerCashbackOffer", entityId: offer.id, message: "Created prospective cashback offer draft", metadata: { publicReference: offer.publicReference, proposedBudget: offer.approvedBudget.toFixed(2) } } });
    return offer;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}

export async function transitionCashbackOffer(reference: string, action: "APPROVE" | "ACTIVATE" | "END", actorUserId: string) {
  // Approval of terms is not authority to issue money. Publication is subject
  // to the same signed commercial scope and current emergency controls as checkout.
  const activation = action === "ACTIVATE" && isActualProductionInstance() ? await evaluateLiveCommerceActivation() : null;
  if (action === "ACTIVATE") {
    assertPromotionsProductionReady("CAMPAIGN_ACTIVATE");
    if (activation && !activation.publicCheckoutExposed) throw new Error("Commercial release authorization is required.");
  }
  return withLedgerRetry(() => prisma.$transaction(async tx => {
    const actor = await tx.user.findUnique({ where: { id: actorUserId }, select: { role: true, status: true, isQaAcceptance: true } });
    if (!actor || !["ADMIN", "SUPER_ADMIN"].includes(actor.role) || actor.status !== "ACTIVE" || actor.isQaAcceptance) throw new Error("Active administrator required.");
    if (activation) {
      const block = await newCommerceAdmissionBlockReason("MARKETPLACE_CHECKOUT", { db: tx, expectedScopeVersion: activation.launchScopeVersion });
      if (block) throw new Error("Commercial scope changed; activation is unavailable.");
    }
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "CustomerCashbackOffer" WHERE "publicReference" = ${reference} FOR UPDATE`);
    const offer = await tx.customerCashbackOffer.findUnique({ where: { publicReference: reference } });
    if (!offer) throw new Error("Offer not found.");
    const now = new Date();
    if (action === "APPROVE" && offer.status === "APPROVED" && offer.approvedByUserId === actorUserId) return offer;
    if (action === "ACTIVATE" && offer.status === "ACTIVE") return offer;
    if (action === "END" && offer.status === "ENDED") return offer;
    let patch: Prisma.CustomerCashbackOfferUpdateInput;
    if (action === "APPROVE") {
      const ownerApproved = actorUserId === offer.createdByUserId;
      if (offer.status !== "DRAFT" || (ownerApproved && !await isActiveSuperAdmin(tx, actorUserId)) || now >= offer.endsAt) throw new Error("A separate administrator must approve the current draft before it ends.");
      patch = { status: "APPROVED", ownerApproved, approvedByUserId: actorUserId, approvedAt: now };
    } else if (action === "ACTIVATE") {
      if (offer.status !== "APPROVED" || !offer.approvedByUserId || !hasPolicyApproval(offer.createdByUserId, offer.approvedByUserId, offer.ownerApproved) || now >= offer.endsAt) throw new Error("Current approval is required.");
      patch = { status: "ACTIVE", activatedAt: now };
    } else {
      patch = { status: "ENDED", endedAt: now };
    }
    const updated = await tx.customerCashbackOffer.update({ where: { id: offer.id }, data: patch });
    await tx.adminActivityLog.create({ data: { actorUserId, action: "UPDATE", entityType: "CustomerCashbackOffer", entityId: offer.id, message: `Cashback offer ${action.toLowerCase()}`, metadata: { ownerApproved: updated.ownerApproved, fromStatus: offer.status, toStatus: updated.status, publicReference: offer.publicReference } } });
    return updated;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}

export async function listCashbackAdminRecords() {
  const offers = await prisma.customerCashbackOffer.findMany({ orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 100 });
  const stats = await prisma.customerCashbackEvaluation.groupBy({
    by: ["offerId"], where: { offerId: { in: offers.map(offer => offer.id) }, issuedAmount: { gt: 0 } },
    _count: { _all: true }, _sum: { issuedAmount: true, recoveredAmount: true, recoveryRequired: true },
  });
  const byOffer = new Map(stats.map(row => [row.offerId, row]));
  return offers.map(offer => {
    const row = byOffer.get(offer.id);
    return { reference: offer.publicReference, name: offer.name, status: offer.status, mechanism: offer.mechanism,
      value: offer.value.toFixed(2), minimumAmount: offer.minimumAmount.toFixed(2), maximumAmount: offer.maximumAmount.toFixed(2), approvedBudget: offer.approvedBudget.toFixed(2),
      customerCount: offer.customerIds.length, perCustomerLimit: offer.perCustomerLimit, startsAt: offer.startsAt.toISOString(), endsAt: offer.endsAt.toISOString(),
      totalAwards: row?._count._all ?? 0, issuedAmount: row?._sum.issuedAmount?.toFixed(2) ?? "0.00", recoveredAmount: row?._sum.recoveredAmount?.toFixed(2) ?? "0.00", recoveryRequired: row?._sum.recoveryRequired?.toFixed(2) ?? "0.00" };
  });
}
