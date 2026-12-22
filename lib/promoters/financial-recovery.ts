import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { postLedgerJournalWithinTransaction } from "@/lib/services/ledger-posting.service";
import { ensureLedgerAccountInTx } from "@/lib/services/wallet-account.service";
import { withLedgerRetry } from "@/lib/ledger/retry";
import { assertPromotersGovernedReady } from "./production-readiness";
import { canonicalPromoterQualification } from "./canonical-reconciliation";
import { PromoterError } from "./errors";

const blocked = () => new PromoterError("PROMOTER_NOT_ELIGIBLE", "The original, independently governed commission allocation and ledger evidence are required.");
const ref = () => "PER-" + randomUUID().replaceAll("-", "").toUpperCase();

/** Recover the projection from real commission allocations, never from an amount
 * supplied by an operator. Release moves existing payable funds, not order cash. */
export async function recoverPromoterFinancialEvidence(
  caseReference: string,
  operation: "accrual" | "release" | "reversal",
) {
  await assertPromotersGovernedReady();
  return withLedgerRetry(() => prisma.$transaction(async tx => {
    const finding = await tx.promoterReconciliationCase.findUnique({ where: { publicReference: caseReference } });
    if (!finding || !["OPEN", "MONITORING", "RESOLVED"].includes(finding.status)) throw blocked();
    const linked = finding.earningId ? await tx.promoterEarning.findUnique({ where: { id: finding.earningId } }) : null;
    if (linked?.supplementalQualificationId) throw blocked();
    const qualificationId = finding.qualificationId ?? linked?.qualificationId;
    if (!qualificationId) throw blocked();
    await tx.$queryRaw(Prisma.sql`SELECT id FROM "PromoterQualification" WHERE id = ${qualificationId} FOR UPDATE`);
    const q = await tx.promoterQualification.findUnique({
      where: { id: qualificationId },
      include: { earning: true, attribution: { include: { programVersion: true, promoterAccount: true } } },
    });
    if (!q || (linked && q.earning?.id !== linked.id) || (finding.attributionId && finding.attributionId !== q.attributionId)) throw blocked();
    const account = q.attribution.promoterAccount;
    const planId = q.attribution.programVersion.commissionPlanVersionId;
    const storeOrderIds = q.marketplaceOrderId ? (await tx.marketplaceStoreOrder.findMany({ where: { marketplaceOrderId: q.marketplaceOrderId }, select: { id: true } })).map(row => row.id) : q.marketplaceStoreOrderId ? [q.marketplaceStoreOrderId] : [];
    const matches = await tx.commissionAllocation.findMany({
      where: {
        attributionReference: q.attribution.publicReference, beneficiaryType: "PROMOTER", allocationType: "BENEFICIARY_COMMISSION_PAYABLE",
        beneficiaryOwnerId: account.id, currency: "ZAR",
        accrual: { isQaAcceptance: false, planId, OR: [
          ...(q.courierOrderId ? [{ subjectType: "COURIER_ORDER" as const, subjectId: q.courierOrderId }] : []),
          ...(storeOrderIds.length ? [{ subjectType: "MARKETPLACE_STORE_ORDER" as const, subjectId: { in: storeOrderIds } }] : []),
        ] },
      },
      include: { accrual: { include: { plan: true, ledgerJournal: { include: { entries: true } }, reversalLedgerJournal: true } }, ledgerAccount: { include: { wallet: true } } },
    });
    // The existing earning aggregate has a single immutable commission-accrual
    // link. Do not combine unrelated or ambiguous commercial allocations.
    if (!matches.length || new Set(matches.map(row => row.accrualId)).size !== 1) throw blocked();
    const original = matches[0]!.accrual;
    if (finding.commissionAccrualId && finding.commissionAccrualId !== original.id || finding.promoterAccountId && finding.promoterAccountId !== account.id) throw blocked();
    if (!original.plan.approvedByUserId || original.plan.approvedByUserId === original.plan.createdByUserId || original.plan.versionNumber !== original.planVersionNumber || matches.some(row =>
      !row.amount.gt(0) || row.ledgerAccount.wallet.ownerType !== "PROMOTER" || row.ledgerAccount.wallet.ownerId !== account.id ||
      row.ledgerAccount.wallet.isQaIsolated || row.ledgerAccount.wallet.id !== row.beneficiaryWalletId || row.ledgerAccount.purpose !== "COMMISSION_PAYABLE")) throw blocked();
    const gross = matches.reduce((sum, row) => sum.add(row.amount), new Prisma.Decimal(0));
    const payable = matches[0]!.ledgerAccount;
    if (matches.some(row => row.ledgerAccountId !== payable.id) ||
      !original.ledgerJournal.entries.filter(entry => entry.accountId === payable.id && entry.direction === "CREDIT").reduce((sum, entry) => sum.add(entry.amount), new Prisma.Decimal(0)).equals(gross)) throw blocked();
    const earning = q.earning;
    if (earning && (earning.commissionAccrualId !== original.id || earning.promoterAccountId !== account.id || !earning.grossAmount.equals(gross))) throw blocked();
    const key = createHash("sha256").update(q.id).digest("hex");
    if (operation === "reversal") {
      // The canonical commission reversal service owns reversal postings. An
      // observed reversal is only projected once its immutable journal exists.
      if (!earning || !earning.withdrawnAmount.isZero() || !earning.payableAmount.isZero() || earning.releasedAt ||
        original.status !== "REVERSED" || !original.reversalLedgerJournal || matches.some(row => row.status !== "REVERSED" || row.downstreamReleaseJournalId)) throw blocked();
      const result = await tx.promoterEarning.update({ where: { id: earning.id }, data: { status: "REVERSED", reversedAmount: gross, reversedAt: original.reversedAt ?? new Date() } });
      await tx.promoterQualification.update({ where: { id: q.id }, data: { status: "REVERSED", invalidatedAt: new Date() } });
      await tx.promoterEventIntent.upsert({ where: { operationId: "promoter-reversal-observed:" + key }, create: { operationId: "promoter-reversal-observed:" + key, eventType: "PROMOTER_EARNING_REVERSED", aggregateReference: result.publicReference }, update: {} });
      if (finding.reason === "REVERSAL_MISSING") await tx.promoterReconciliationCase.update({ where: { id: finding.id }, data: { status: "RESOLVED", resolvedAt: new Date(), resolutionCode: "CANONICAL_REVERSAL_OBSERVED" } });
      return result;
    }
    if (!(await canonicalPromoterQualification(tx, q, q.attribution)) || !q.holdUntil || original.status !== "ACCRUED" || original.reversalLedgerJournalId) throw blocked();
    if (operation === "accrual") {
      if (earning) return earning;
      if (finding.status === "RESOLVED" || finding.reason !== "COMMISSION_ACCRUAL_MISSING") throw blocked();
      if (!["QUALIFIED_HELD", "RELEASABLE"].includes(q.status) || matches.some(row => row.status !== "ACCRUED" || row.downstreamReleaseJournalId)) throw blocked();
      const result = await tx.promoterEarning.create({ data: { publicReference: ref(), promoterAccountId: account.id,
        qualificationId: q.id, commissionPlanVersionId: planId, commissionAccrualId: original.id, status: "ACCRUED_HELD", grossAmount: gross,
        holdUntil: q.holdUntil, operationId: "promoter-link:" + key, requestHash: key, accruedAt: original.createdAt } });
      await tx.promoterEventIntent.create({ data: { operationId: "promoter-accrual-linked:" + key, eventType: "PROMOTER_EARNING_ACCRUED", aggregateReference: result.publicReference } });
      if (finding.reason === "COMMISSION_ACCRUAL_MISSING") await tx.promoterReconciliationCase.update({ where: { id: finding.id }, data: { status: "RESOLVED", earningId: result.id, resolvedAt: new Date(), resolutionCode: "CANONICAL_ACCRUAL_LINKED" } });
      return result;
    }
    if (earning?.status === "PAYABLE" && matches.every(row => row.status === "RELEASED" && row.downstreamReleaseJournalId)) return earning;
    const otherFinding = await tx.promoterReconciliationCase.findFirst({ where: { id: { not: finding.id }, status: { in: ["OPEN", "MONITORING"] }, OR: [{ qualificationId: q.id }, { earningId: earning?.id ?? "" }, { attributionId: q.attributionId }] } });
    const fraud = await tx.promoterFraudCase.findFirst({ where: { promoterAccountId: account.id, status: { in: ["OPEN", "UNDER_REVIEW", "ACTION_REQUIRED", "CONFIRMED"] } } });
    if (finding.status === "RESOLVED" || !earning || earning.status !== "ACCRUED_HELD" || !earning.reversedAmount.isZero() || earning.holdUntil > new Date() || q.holdUntil > new Date() ||
      !["QUALIFIED_HELD", "RELEASABLE"].includes(q.status) || otherFinding || fraud || account.status !== "ACTIVE" || account.identityStatus !== "VERIFIED" ||
      account.taxProfileStatus !== "READY" || account.payoutReadinessStatus !== "READY" || account.agreementStatus !== "ACCEPTED" ||
      matches.some(row => row.status !== "ACCRUED" || row.downstreamReleaseJournalId) || payable.status !== "ACTIVE" || payable.wallet.status !== "ACTIVE" || payable.allowNegative ||
      !["RELEASE_BEFORE_HOLD_END", "PAYABLE_WITHOUT_COMPLIANCE", "COMMISSION_ACCRUAL_MISSING"].includes(finding.reason)) throw blocked();
    const existingDestination = await tx.ledgerAccount.findUnique({ where: { walletId_purpose_currency: { walletId: payable.walletId, purpose: "OWNER_WITHDRAWABLE", currency: "ZAR" } } });
    if (existingDestination && (existingDestination.status !== "ACTIVE" || existingDestination.allowNegative || existingDestination.category !== "LIABILITY")) throw blocked();
    const destination = await ensureLedgerAccountInTx(tx, { walletId: payable.walletId, code: existingDestination?.code ?? ("OWN-WD-" + payable.walletId).toUpperCase(), purpose: "OWNER_WITHDRAWABLE", category: "LIABILITY", currency: "ZAR" });
    for (const allocation of matches) {
      const journal = await postLedgerJournalWithinTransaction(tx, { idempotencyKey: "promoter-release:" + allocation.id, type: "ACCOUNT_TRANSFER", currency: "ZAR",
        sourceReference: allocation.publicReference + ":release", actor: { kind: "SYSTEM" }, entries: [
          { accountId: payable.id, direction: "DEBIT", amount: allocation.amount.toFixed(2), lineCode: "COMMISSION_PAYABLE" },
          { accountId: destination.id, direction: "CREDIT", amount: allocation.amount.toFixed(2), lineCode: "OWNER_WITHDRAWABLE" },
        ] });
      await tx.commissionAllocation.update({ where: { id: allocation.id }, data: { status: "RELEASED", downstreamReleaseJournalId: journal.id } });
    }
    const now = new Date();
    const result = await tx.promoterEarning.update({ where: { id: earning.id }, data: { status: "PAYABLE", payableAmount: gross, releasedAt: now } });
    await tx.promoterQualification.update({ where: { id: q.id }, data: { status: "RELEASED", releasedAt: now } });
    await tx.promoterEventIntent.create({ data: { operationId: "promoter-release-posted:" + key, eventType: "PROMOTER_EARNING_RELEASED", aggregateReference: result.publicReference } });
    await tx.promoterReconciliationCase.update({ where: { id: finding.id }, data: { status: "RESOLVED", resolvedAt: now, resolutionCode: "CANONICAL_RELEASE_POSTED" } });
    return result;
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}
