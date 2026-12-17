import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { calculateCommission } from "@/lib/commissions/commission-calculator";
import { validateCommissionBasisSnapshot, type CommissionBasisSnapshot } from "@/lib/commissions/commission-basis";
import { ensureWalletForOwnerInTx, ensureLedgerAccountInTx } from "@/lib/services/wallet-account.service";
import { postLedgerJournalWithinTransaction } from "@/lib/services/ledger-posting.service";
import { PROMOTION_ACCOUNT_CODES } from "@/lib/promotions/promotion-ledger-policy";
import { withLedgerRetry } from "@/lib/ledger/retry";
import { canonicalPromoterQualification } from "./canonical-reconciliation";
import { assertPromotersGovernedReady } from "./production-readiness";
import { allocatePromoterRevenue, hasReviewedPromoterCompliance, hasCurrentPromoterAgreement } from "./revenue-funding-policy";

const zero = new Prisma.Decimal(0);
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
type Outcome = "accrued" | "released" | "reversed" | "deferred" | "reconciliation" | "unchanged";

async function flag(tx: Prisma.TransactionClient, q: { id: string; publicReference: string }, accountId: string, reason: "COMMISSION_ACCRUAL_MISSING" | "REVERSAL_MISSING", summary: string, earningId?: string) {
  const previous = await tx.promoterReconciliationCase.findFirst({ where: { qualificationId: q.id, reason, status: { in: ["OPEN", "MONITORING"] } } });
  if (!previous) await tx.promoterReconciliationCase.create({ data: { publicReference: "PRC-" + randomUUID().replaceAll("-", "").toUpperCase(), qualificationId: q.id, promoterAccountId: accountId, earningId, reason, priority: "HIGH", safeSummary: summary } });
  return "reconciliation" as const;
}

async function walletAccount(tx: Prisma.TransactionClient, ownerId: string, purpose: "COMMISSION_PAYABLE" | "OWNER_WITHDRAWABLE") {
  const wallet = await ensureWalletForOwnerInTx(tx, { ownerType: "PROMOTER", ownerId, currency: "ZAR" });
  if (wallet.isQaIsolated || wallet.status !== "ACTIVE") throw new Error("Promoter wallet is not commercially eligible.");
  const current = await tx.ledgerAccount.findUnique({ where: { walletId_purpose_currency: { walletId: wallet.id, purpose, currency: "ZAR" } } });
  if (current && (current.category !== "LIABILITY" || current.status !== "ACTIVE" || current.allowNegative)) throw new Error("Promoter ledger account is not eligible.");
  return ensureLedgerAccountInTx(tx, { walletId: wallet.id, code: current?.code ?? ((purpose === "OWNER_WITHDRAWABLE" ? "OWN-WD-" : "PROMOTER-COMMISSION-PAYABLE-") + wallet.id).toUpperCase(), purpose, category: "LIABILITY", currency: "ZAR" });
}

/** All inputs are IDs of stored records. No request-controlled monetary amount or
 * arbitrary source account can enter this workflow. */
export async function processPromoterRevenueQualification(qualificationId: string, operation?: "accrual" | "release" | "reversal"): Promise<Outcome> {
  await assertPromotersGovernedReady();
  return withLedgerRetry(() => prisma.$transaction(async tx => {
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "PromoterQualification" WHERE "id" = ${qualificationId} FOR UPDATE`);
    const q = await tx.promoterQualification.findUnique({ where: { id: qualificationId }, include: {
      earning: { include: { revenueFunding: { include: { sourceAllocation: { include: { accrual: true } } } } } },
      attribution: { include: { programVersion: { include: { program: true } }, promoterAccount: { include: { user: { select: { status: true, isQaAcceptance: true } } } } } },
    } });
    if (!q || !q.holdUntil || !q.qualifiedAt || !q.paymentId) return "deferred";
    const account = q.attribution.promoterAccount;
    if (account.user.isQaAcceptance) return "deferred";
    const key = hash(q.id);
    const earning = q.earning;
    const valid = await canonicalPromoterQualification(tx, q, q.attribution);
    const payment = await tx.payment.findUnique({ where: { id: q.paymentId }, select: { status: true, totalRefundedAmount: true, totalRefundReservedAmount: true, disputes: { select: { status: true } } } });
    if (!payment) return "deferred";
    const fraud = await tx.promoterFraudCase.findFirst({ where: { promoterAccountId: account.id, status: { in: ["OPEN", "UNDER_REVIEW", "ACTION_REQUIRED", "CONFIRMED"] } } });
    const compliant = account.status === "ACTIVE" && account.user.status === "ACTIVE" && account.identityStatus === "VERIFIED" && account.taxProfileStatus === "READY" && account.payoutReadinessStatus === "READY" && account.agreementStatus === "ACCEPTED" && hasReviewedPromoterCompliance(account.complianceEvidence) && await hasCurrentPromoterAgreement(tx, account.id);
    if (earning) {
      if (!earning.fundingLedgerJournalId || earning.status === "REVERSED") return "unchanged";
      const sourceInvalid = earning.revenueFunding.some(row => row.sourceAllocation.status === "REVERSED" || row.sourceAllocation.accrual.status === "REVERSED" || row.sourceAllocation.accrual.reversalLedgerJournalId);
      const confirmedLoss = payment.totalRefundedAmount.gt(0) || payment.disputes.some(row => row.status === "LOST") || q.attribution.status === "INVALIDATED" || q.status === "INVALIDATED" || sourceInvalid;
      if (confirmedLoss) {
        if (operation && operation !== "reversal") return "deferred";
        // A paid or reserved withdrawal cannot be clawed back from unrelated
        // earnings. Hold future payouts and record the actual recovery case.
        const payout = await tx.withdrawalEarningAllocation.findFirst({ where: { promoterEarningId: earning.id, status: { in: ["RESERVED", "SETTLED"] } } });
        if (payout || earning.withdrawnAmount.gt(0)) {
          await tx.promoterEarning.update({ where: { id: earning.id }, data: { status: "RECONCILIATION_REQUIRED" } });
          return flag(tx, q, account.id, "REVERSAL_MISSING", "A refunded or invalidated qualifying sale has reserved or paid promoter funds. Finance must reconcile the actual withdrawal before recovery.", earning.id);
        }
        const source = await walletAccount(tx, account.id, earning.releasedAt ? "OWNER_WITHDRAWABLE" : "COMMISSION_PAYABLE");
        if (new Prisma.Decimal(source.currentBalance).lt(earning.grossAmount)) {
          await tx.promoterEarning.update({ where: { id: earning.id }, data: { status: "RECONCILIATION_REQUIRED" } });
          return flag(tx, q, account.id, "REVERSAL_MISSING", "The original reward is not fully recoverable from its payable balance.", earning.id);
        }
        const platform = await ensureWalletForOwnerInTx(tx, { ownerType: "PLATFORM", ownerId: "platform", currency: "ZAR" });
        const expense = await ensureLedgerAccountInTx(tx, { walletId: platform.id, code: PROMOTION_ACCOUNT_CODES.PLATFORM_EXPENSE, purpose: "PLATFORM_PROMOTION_EXPENSE", category: "EXPENSE", currency: "ZAR" });
        const journal = await postLedgerJournalWithinTransaction(tx, { idempotencyKey: "kt50-reverse:" + key, type: "GENERAL", currency: "ZAR", actor: { kind: "SYSTEM" }, sourceReference: earning.publicReference + ":reverse", entries: [
          { accountId: source.id, direction: "DEBIT", amount: earning.grossAmount.toFixed(2), lineCode: "KT50_REWARD_REVERSAL" },
          { accountId: expense.id, direction: "CREDIT", amount: earning.grossAmount.toFixed(2), lineCode: "KT50_EXPENSE_REVERSAL" },
        ] });
        await tx.promoterEarning.update({ where: { id: earning.id }, data: { status: "REVERSED", reversedAmount: earning.grossAmount, payableAmount: zero, reversalLedgerJournalId: journal.id, reversedAt: new Date() } });
        await tx.promoterQualification.update({ where: { id: q.id }, data: { status: "REVERSED", invalidatedAt: new Date() } });
        await tx.promoterReconciliationCase.updateMany({ where: { qualificationId: q.id, reason: "REVERSAL_MISSING", status: { in: ["OPEN", "MONITORING"] } }, data: { status: "RESOLVED", resolvedAt: new Date(), resolutionCode: "LEDGER_REVERSED" } });
        await tx.promoterEventIntent.create({ data: { eventType: "PROMOTER_EARNING_REVERSED", aggregateReference: earning.publicReference, operationId: "kt50-event-reverse:" + key } });
        return "reversed";
      }
      if (operation && operation !== "release") return "deferred";
      if (earning.revenueFunding.length === 0 || earning.revenueFunding.some(row => row.sourceAllocation.status !== "ACCRUED" || row.sourceAllocation.accrual.status !== "ACCRUED") || earning.status !== "ACCRUED_HELD" || !valid || !compliant || fraud || q.holdUntil > new Date() || earning.holdUntil > new Date()) return "deferred";
      const open = await tx.promoterReconciliationCase.findFirst({ where: { status: { in: ["OPEN", "MONITORING"] }, OR: [{ qualificationId: q.id }, { earningId: earning.id }, { attributionId: q.attributionId }] } });
      if (open) return "deferred";
      const from = await walletAccount(tx, account.id, "COMMISSION_PAYABLE");
      const to = await walletAccount(tx, account.id, "OWNER_WITHDRAWABLE");
      await ensureLedgerAccountInTx(tx, { walletId: to.walletId, code: ("WD-HELD-" + to.walletId).toUpperCase(), purpose: "WITHDRAWAL_HELD", category: "LIABILITY", currency: "ZAR" });
      const journal = await postLedgerJournalWithinTransaction(tx, { idempotencyKey: "kt50-release:" + key, type: "ACCOUNT_TRANSFER", currency: "ZAR", actor: { kind: "SYSTEM" }, sourceReference: earning.publicReference + ":release", entries: [
        { accountId: from.id, direction: "DEBIT", amount: earning.grossAmount.toFixed(2), lineCode: "KT50_HELD_REWARD" },
        { accountId: to.id, direction: "CREDIT", amount: earning.grossAmount.toFixed(2), lineCode: "KT50_WITHDRAWABLE_REWARD" },
      ] });
      await tx.promoterEarning.update({ where: { id: earning.id }, data: { status: "PAYABLE", payableAmount: earning.grossAmount, releasedAt: new Date(), releaseLedgerJournalId: journal.id } });
      await tx.promoterQualification.update({ where: { id: q.id }, data: { status: "RELEASED", releasedAt: new Date() } });
      await tx.promoterEventIntent.create({ data: { eventType: "PROMOTER_EARNING_RELEASED", aggregateReference: earning.publicReference, operationId: "kt50-event-release:" + key } });
      return "released";
    }
    if (operation && operation !== "accrual") return "deferred";
    if (!valid || !compliant || fraud || !["QUALIFIED_HELD", "RELEASABLE"].includes(q.status)) return "deferred";
    const plan = await tx.commissionPlan.findUnique({ where: { id: q.attribution.programVersion.commissionPlanVersionId }, include: { rules: true } });
    if (!plan || plan.scopeKey !== "PROMOTER:" + q.attribution.programVersion.program.code.toUpperCase() || !["ACTIVE", "RETIRED"].includes(plan.status) || !plan.approvedByUserId || plan.createdByUserId === plan.approvedByUserId || plan.effectiveFrom > q.attribution.attributedAt || (plan.retiredAt && plan.retiredAt <= q.attribution.attributedAt) || (plan.effectiveUntil && plan.effectiveUntil <= q.attribution.attributedAt) || !plan.rules.length || plan.rules.some(rule => rule.beneficiaryType !== "PROMOTER" || rule.allocationType !== "BENEFICIARY_COMMISSION_PAYABLE")) {
      return flag(tx, q, account.id, "COMMISSION_ACCRUAL_MISSING", "The acquisition programme must reference a dedicated, independently approved KT50 reward plan effective when attribution occurred.");
    }
    // Resolve the frozen settlement, not an arbitrary historical commission for
    // the same order. Driver charges and marketplace snapshots are the authority.
    let sourceIds: string[] = [];
    if (q.courierOrderId) {
      const driver = await tx.driverEarning.findFirst({ where: { orderId: q.courierOrderId, paymentId: q.paymentId, isQaAcceptance: false, status: { in: ["ACCRUED", "RELEASED"] }, refundedAmount: 0, refundReservedAmount: 0, reversedAmount: 0 }, include: { commissionCharges: { include: { commissionAllocation: true } } } });
      if (!driver) return "deferred";
      sourceIds = [...new Set(driver.commissionCharges.map(row => row.commissionAllocation.accrualId))];
    } else {
      const storeIds = q.marketplaceStoreOrderId ? [q.marketplaceStoreOrderId] : q.marketplaceOrderId ? (await tx.marketplaceStoreOrder.findMany({ where: { marketplaceOrderId: q.marketplaceOrderId }, select: { id: true } })).map(row => row.id) : [];
      const snapshots = await tx.marketplaceSettlementSnapshot.findMany({ where: { marketplaceStoreOrderId: { in: storeIds }, status: "COMPLETED", sourcePaymentId: q.paymentId, commissionAccrualReference: { not: null } } });
      if (!storeIds.length || snapshots.length !== storeIds.length || new Set(snapshots.map(row => row.marketplaceStoreOrderId)).size !== storeIds.length) return "deferred";
      const accruals = await tx.commissionAccrual.findMany({ where: { publicReference: { in: snapshots.map(row => row.commissionAccrualReference!) }, subjectType: "MARKETPLACE_STORE_ORDER", subjectId: { in: storeIds } }, select: { id: true } });
      if (accruals.length !== storeIds.length) return "deferred";
      sourceIds = accruals.map(row => row.id);
    }
    if (!sourceIds.length) return "deferred";
    const accruals = await tx.commissionAccrual.findMany({ where: { id: { in: sourceIds }, isQaAcceptance: false, status: "ACCRUED", reversalLedgerJournalId: null }, include: { allocations: { where: { beneficiaryType: "PLATFORM", allocationType: "PLATFORM_COMMISSION_REVENUE", status: "ACCRUED", downstreamReleaseJournalId: null }, include: { ledgerAccount: { include: { wallet: true } } } } } });
    if (accruals.length !== sourceIds.length || accruals.some(row => q.courierOrderId ? row.subjectType !== "COURIER_ORDER" || row.subjectId !== q.courierOrderId : row.subjectType !== "MARKETPLACE_STORE_ORDER")) return "deferred";
    const sources = accruals.flatMap(row => row.allocations);
    if (!sources.length || sources.some(row => row.ledgerAccount.purpose !== "PLATFORM_REVENUE" || row.ledgerAccount.wallet.ownerType !== "PLATFORM" || row.ledgerAccount.wallet.ownerId !== "platform" || row.ledgerAccount.wallet.isQaIsolated)) return "deferred";
    const sourceKeys = sources.map(row => row.id).sort();
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "CommissionAllocation" WHERE "id" IN (${Prisma.join(sourceKeys)}) ORDER BY "id" FOR UPDATE`);
    const used = await tx.promoterRevenueFunding.groupBy({ by: ["sourceAllocationId"], where: { sourceAllocationId: { in: sourceKeys }, earning: { status: { not: "REVERSED" } } }, _sum: { amount: true } });
    const basis = accruals.map(row => validateCommissionBasisSnapshot(row.basisSnapshot as unknown as CommissionBasisSnapshot));
    const subtotal = basis.reduce((n, row) => n.add(row.subtotal), zero);
    const tax = basis.reduce((n, row) => n.add(row.tax), zero);
    const beneficiary = await walletAccount(tx, account.id, "COMMISSION_PAYABLE");
    const calculation = calculateCommission({ basis: { subjectType: q.courierOrderId ? "COURIER_ORDER" : "MARKETPLACE_STORE_ORDER", subjectId: q.id, subjectPublicReference: q.publicReference, pricingReference: q.publicReference, pricingVersion: "kt50-frozen-source-v1", authoritativeAt: q.qualifiedAt!.toISOString(), subtotal: subtotal.toFixed(2), tax: tax.toFixed(2), total: subtotal.add(tax).toFixed(2), currency: "ZAR" }, basisType: plan.basisType, calculationVersion: plan.calculationVersion, rules: plan.rules, beneficiaries: [{ beneficiaryType: "PROMOTER", ownerId: account.id, walletId: beneficiary.walletId, commissionPayableAccountId: beneficiary.id, attributionReference: q.attribution.publicReference, attributionVersion: q.programVersionId }] });
    const gross = new Prisma.Decimal(calculation.totalAmount);
    const funding = allocatePromoterRevenue(gross, sources.map(row => ({ id: row.id, amount: row.amount, alreadyFunded: used.find(entry => entry.sourceAllocationId === row.id)?._sum.amount ?? zero })));
    if (!funding) return flag(tx, q, account.id, "COMMISSION_ACCRUAL_MISSING", "The approved reward exceeds the unused platform commission from the qualifying sale. No funds were created.");
    const platform = await ensureWalletForOwnerInTx(tx, { ownerType: "PLATFORM", ownerId: "platform", currency: "ZAR" });
    const expense = await ensureLedgerAccountInTx(tx, { walletId: platform.id, code: PROMOTION_ACCOUNT_CODES.PLATFORM_EXPENSE, purpose: "PLATFORM_PROMOTION_EXPENSE", category: "EXPENSE", currency: "ZAR" });
    const reference = "PER-" + randomUUID().replaceAll("-", "").toUpperCase();
    const journal = await postLedgerJournalWithinTransaction(tx, { idempotencyKey: "kt50-accrue:" + key, type: "GENERAL", currency: "ZAR", actor: { kind: "SYSTEM" }, sourceReference: reference + ":accrue", entries: [
      { accountId: expense.id, direction: "DEBIT", amount: gross.toFixed(2), lineCode: "KT50_PROMOTION_EXPENSE" },
      { accountId: beneficiary.id, direction: "CREDIT", amount: gross.toFixed(2), lineCode: "KT50_COMMISSION_PAYABLE" },
    ] });
    const created = await tx.promoterEarning.create({ data: { publicReference: reference, promoterAccountId: account.id, qualificationId: q.id, commissionPlanVersionId: plan.id, fundingLedgerJournalId: journal.id, status: "ACCRUED_HELD", grossAmount: gross, holdUntil: q.holdUntil, operationId: "kt50-funding:" + key, requestHash: calculation.calculationHash, accruedAt: new Date(), revenueFunding: { create: funding } } });
    await tx.promoterReconciliationCase.updateMany({ where: { qualificationId: q.id, reason: "COMMISSION_ACCRUAL_MISSING", status: { in: ["OPEN", "MONITORING"] } }, data: { status: "RESOLVED", earningId: created.id, resolvedAt: new Date(), resolutionCode: "REVENUE_FUNDED" } });
    await tx.promoterEventIntent.create({ data: { eventType: "PROMOTER_EARNING_ACCRUED", aggregateReference: reference, operationId: "kt50-event-accrue:" + key } });
    return "accrued";
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
}

/** Bounded cyclic scan: held and reconciled old records must not starve new rewards. */
export async function runPromoterRevenueFundingBatch(limit: number) {
  const key = "kt50_revenue_funding_cursor";
  const cursor = await prisma.systemSetting.findUnique({ where: { key }, select: { value: true } });
  const rows = await prisma.promoterQualification.findMany({
    where: { ...(typeof cursor?.value === "string" && cursor.value ? { id: { gt: cursor.value } } : {}),
      status: { in: ["QUALIFIED_HELD", "RELEASABLE", "RELEASED", "INVALIDATED", "RECONCILIATION_REQUIRED"] },
      OR: [
        { earning: { is: null }, status: { in: ["QUALIFIED_HELD", "RELEASABLE"] } },
        { earning: { is: { fundingLedgerJournalId: { not: null }, status: { in: ["ACCRUED_HELD", "PAYABLE", "PARTIALLY_WITHDRAWN", "WITHDRAWN", "RECONCILIATION_REQUIRED"] } } } },
      ],
    },
    orderBy: { id: "asc" }, take: limit, select: { id: true },
  });
  let completed = 0, reconciled = 0, failed = 0;
  for (const row of rows) {
    try {
      const result = await processPromoterRevenueQualification(row.id);
      if (["accrued", "released", "reversed"].includes(result)) completed++;
      else if (result === "reconciliation") reconciled++;
    } catch { failed++; }
  }
  const next = rows.length === limit ? rows.at(-1)!.id : "";
  await prisma.systemSetting.upsert({ where: { key }, create: { key, value: next, type: "STRING", label: "KT50 revenue funding cursor" }, update: { value: next } });
  return { examined: rows.length, completed, reconciled, failed };
}
