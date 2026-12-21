import { Decimal } from '@prisma/client/runtime/library';
import { assertPromotionsProductionReady } from './production-lock';
import { validateBudgetMovement, isBudgetExhausted, type BudgetState, calculateAvailableBudget } from './promotion-budget-policy';
import { PromotionBudgetRepo } from './promotion-repositories';

export interface BudgetMovementInput {
  budgetId: string;
  campaignVersionId: string;
  movementType: 'RESERVE' | 'COMMIT' | 'RELEASE' | 'REVERSE' | 'EXPIRE' | 'APPROVED_INCREASE' | 'APPROVED_DECREASE';
  amount: Decimal;
  operationId: string;
  requestHash: string;
  checkoutId?: string;
  storeOrderId?: string;
  redemptionId?: string;
}

export interface BudgetMovementResult {
  movementId: string;
  budgetId: string;
  movementType: string;
  amount: Decimal;
  balanceAfter: Decimal;
  budgetVersion: number;
}

type PrismaTransactionClient = Parameters<Parameters<import('@prisma/client').PrismaClient['$transaction']>[0]>[0];

export async function recordBudgetMovement(input: BudgetMovementInput, tx: PrismaTransactionClient): Promise<BudgetMovementResult> {
  assertPromotionsProductionReady(input.movementType === 'COMMIT' ? (input.checkoutId?.startsWith('PARCEL:') && input.redemptionId ? 'PARCEL_RESERVED_COMMITMENT' : 'COMMITMENT') : input.movementType === 'RELEASE' || input.movementType === 'EXPIRE' ? 'RELEASE' : input.movementType === 'REVERSE' ? 'REVERSAL' : 'BUDGET_MOVEMENT');

  const budgetRecord = await tx.promotionBudget.findUniqueOrThrow({
    where: { id: input.budgetId },
  });
  if (budgetRecord.campaignVersionId !== input.campaignVersionId) throw new Error('Promotion budget belongs to another campaign version.');
  if (!input.amount.isFinite() || input.amount.lessThanOrEqualTo(0)) throw new Error('Promotion budget movement amount must be positive.');
  if (budgetRecord.status === 'FROZEN' && input.movementType === 'RESERVE') throw new Error('Frozen promotion budget cannot fund new reservations.');
  const startOfToday = new Date();
  startOfToday.setUTCHours(0, 0, 0, 0);
  const committedToday = await tx.promotionBudgetMovement.aggregate({
    where: { budgetId: input.budgetId, movementType: "COMMIT", createdAt: { gte: startOfToday } },
    _sum: { amount: true },
  });

  const budgetState: BudgetState = {
    version: budgetRecord.version,
    approvedAmount: new Decimal(budgetRecord.approvedAmount),
    reservedAmount: new Decimal(budgetRecord.reservedAmount),
    committedAmount: new Decimal(budgetRecord.committedAmount),
    releasedAmount: new Decimal(budgetRecord.releasedAmount),
    reversedAmount: new Decimal(budgetRecord.reversedAmount),
    dailyCommitmentSum: new Decimal(committedToday._sum.amount ?? 0),
    dailyLimitAmount: budgetRecord.dailyLimit ? new Decimal(budgetRecord.dailyLimit) : undefined,
  };

  if (input.movementType === 'RESERVE' || input.movementType === 'COMMIT' || input.movementType === 'RELEASE' || input.movementType === 'REVERSE' || input.movementType === 'EXPIRE') {
    validateBudgetMovement(budgetState, input.amount, input.movementType === 'EXPIRE' ? 'RELEASE' : input.movementType);
  }
  if ((input.movementType === 'RELEASE' || input.movementType === 'EXPIRE') && budgetState.reservedAmount.minus(budgetState.releasedAmount).lessThan(input.amount)) throw new Error('Promotion release exceeds outstanding reserved budget.');
  if (input.movementType === 'REVERSE' && budgetState.committedAmount.minus(budgetState.reversedAmount).lessThan(input.amount)) throw new Error('Promotion reversal exceeds remaining commitment.');

  // Calculate new amounts
  if (input.movementType === 'RESERVE') budgetState.reservedAmount = budgetState.reservedAmount.plus(input.amount);
  if (input.movementType === 'COMMIT') {
    if (budgetState.reservedAmount.minus(budgetState.releasedAmount).lessThan(input.amount)) throw new Error('Promotion commitment exceeds outstanding reserved budget.');
    budgetState.reservedAmount = budgetState.reservedAmount.minus(input.amount);
    budgetState.committedAmount = budgetState.committedAmount.plus(input.amount);
  }
  if (input.movementType === 'RELEASE') budgetState.releasedAmount = budgetState.releasedAmount.plus(input.amount);
  if (input.movementType === 'REVERSE') budgetState.reversedAmount = budgetState.reversedAmount.plus(input.amount);
  if (input.movementType === 'EXPIRE') budgetState.releasedAmount = budgetState.releasedAmount.plus(input.amount); // expire reserve = release
  if (input.movementType === 'APPROVED_INCREASE') budgetState.approvedAmount = budgetState.approvedAmount.plus(input.amount);
  if (input.movementType === 'APPROVED_DECREASE') budgetState.approvedAmount = budgetState.approvedAmount.minus(input.amount);

  budgetState.version += 1;

  const balanceAfter = calculateAvailableBudget(budgetState);
  if (input.movementType === 'APPROVED_DECREASE' && (budgetState.approvedAmount.lessThan(0) || balanceAfter.lessThan(0))) throw new Error('Promotion budget decrease exceeds available funds.');

  await PromotionBudgetRepo.updateOptimistic(input.budgetId, budgetRecord.version, {
    approvedAmount: budgetState.approvedAmount,
    reservedAmount: budgetState.reservedAmount,
    committedAmount: budgetState.committedAmount,
    releasedAmount: budgetState.releasedAmount,
    reversedAmount: budgetState.reversedAmount,
    status: budgetRecord.status === 'FROZEN' ? 'FROZEN' : isBudgetExhausted(budgetState) ? 'EXHAUSTED' : 'ACTIVE',
  }, tx);

  const movement = await tx.promotionBudgetMovement.create({
    data: {
      budgetId: input.budgetId,
      movementType: input.movementType,
      amount: input.amount,
      balanceAfter,
      operationId: input.operationId,
      requestHash: input.requestHash,
      checkoutId: input.checkoutId,
      storeOrderId: input.storeOrderId,
      redemptionId: input.redemptionId,
    }
  });

  return {
    movementId: movement.id,
    budgetId: input.budgetId,
    movementType: input.movementType,
    amount: input.amount,
    balanceAfter,
    budgetVersion: budgetState.version,
  };
}
