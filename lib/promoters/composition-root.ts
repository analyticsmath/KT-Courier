/* eslint-disable @typescript-eslint/no-explicit-any -- Prisma client generation is deferred to Phase 26.5. */
import { createPromoterQualificationAuthorities } from "./qualification-authorities";
import { prisma } from "@/lib/db/prisma";
import { accrueCommissionInTransaction } from "@/lib/services/commission-accrual.service";
import { createWithdrawalRequest } from "@/lib/services/withdrawal-request.service";
import { ensureLedgerAccount, ensureWalletForOwner, getWalletAccount } from "@/lib/services/wallet-account.service";
import { createPrismaPromoterRepositories } from "./repositories";
import { PromoterLifecycleService } from "./lifecycle.service";
import * as qualificationEarning from "./qualification-earning.service";
import * as fraud from "./promoter-fraud.service";
import { processPromoterRevenueQualification } from "./revenue-funding.service";
import * as reconciliation from "./promoter-reconciliation.service";
import { PromoterProgrammeConfigService } from "./programme-config.service";
import { PromoterTeamQualificationService } from "./team-qualification.service";
import { assertPromotersProductionReady, resolvePromotersGovernedReady, PROMOTERS_PRODUCTION_BLOCK_REASON } from "./production-readiness";

/** Durable DB outbox: event intents are committed in the same transaction as the aggregate. */
class PrismaPromoterOutbox {
  constructor(private readonly db: any) {}
  append(input: { eventType: string; aggregateReference: string; operationId: string; safePayload?: object }) {
    return this.db.promoterEventIntent.create({ data: input });
  }
}

/**
 * Construction is deliberately complete before the non-overridable release gate.
 * No route or processor receives services until this resolves to LOCKED or READY.
 */
export async function resolvePromoterProductionComposition() {
  const database: any = prisma;
  const repositories = createPrismaPromoterRepositories(database);
  const identity = Object.freeze({ findUser: (id: string) => database.user.findUnique({ where: { id }, select: { id: true } }) });
  const qualification = createPromoterQualificationAuthorities(prisma);
  const finance = Object.freeze({ accrueCommissionInTransaction, ensureWalletForOwner, ensureLedgerAccount, getWalletAccount, requestWithdrawal: createWithdrawalRequest });
  const outbox = new PrismaPromoterOutbox(database);
  const services = Object.freeze({ lifecycle: new PromoterLifecycleService(database), qualificationEarning, revenueFunding: { processQualification: (input: { qualificationId: string; operation: "release" | "reversal"; operationId: string }) => { if (!/^[A-Za-z0-9._:-]{8,120}$/.test(input.operationId)) throw new Error("Stable processor operation ID required."); return processPromoterRevenueQualification(input.qualificationId, input.operation); } }, fraud, reconciliation, programmeConfig: new PromoterProgrammeConfigService(database), teamQualification: new PromoterTeamQualificationService(database) });
  const composition = Object.freeze({ repositories, identity, qualification, finance, outbox, services });
  try { if (!await resolvePromotersGovernedReady({ db: database })) assertPromotersProductionReady(); return Object.freeze({ status: "READY" as const, ...composition }); }
  catch { return Object.freeze({ status: "LOCKED" as const, code: PROMOTERS_PRODUCTION_BLOCK_REASON, ...composition }); }
}
