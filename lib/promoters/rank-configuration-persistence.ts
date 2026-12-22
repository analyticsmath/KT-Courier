import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { RankConfiguration } from "./rank-configuration";

const reference = (prefix: string) => `${prefix}-${randomUUID().replaceAll("-", "").toUpperCase()}`;

/** Call only within the draft's transaction. Approved rows are immutable. */
export async function writeDraftRankConfiguration(tx: Prisma.TransactionClient, versionId: string, configuration: RankConfiguration, replace = false) {
  if (replace) {
    await tx.promoterRankDefinition.deleteMany({ where: { programVersionId: versionId } });
    await tx.promoterQualificationRule.deleteMany({ where: { programVersionId: versionId } });
  }
  await tx.promoterQualificationRule.createMany({ data: configuration.qualificationRules.map(rule => ({
    publicReference: reference("PQR"), programVersionId: versionId, code: rule.code,
    type: rule.type, configuration: rule.configuration, required: rule.required !== false,
  })) });
  await tx.promoterRankDefinition.createMany({ data: configuration.rankDefinitions.map(rank => ({
    publicReference: reference("PRD"), programVersionId: versionId, code: rank.code, displayName: rank.displayName,
    rankOrder: rank.rankOrder, qualificationRuleCodes: rank.qualificationRuleCodes,
    ...(rank.benefitConfiguration ? { benefitConfiguration: rank.benefitConfiguration as Prisma.InputJsonValue } : {}),
  })) });
}
