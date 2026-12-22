import { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { prisma } from "@/lib/db/prisma";
import { PromoterTeamQualificationService, promoterPeriodBounds } from "./team-qualification.service";

const CURSOR_KEY = "operations.promoter_period_evaluation_cursor";

/** Find unevaluated prior months without allowing a failed enrolment to
 * monopolize the worker. The unique account/version/month key is authoritative.
 * UTC month boundaries agree with the existing CLI and evaluation service. */
export async function runPromoterPeriodEvaluationBatch(limit: number, now = new Date()) {
  const currentMonth = promoterPeriodBounds(now.toISOString().slice(0, 7)).start;
  const batchSize = Math.min(50, Math.max(1, Math.trunc(limit)));
  const stored = await prisma.systemSetting.findUnique({ where: { key: CURSOR_KEY }, select: { value: true } });
  const cursor = typeof stored?.value === "string" ? stored.value : "";
  const rows = await prisma.$queryRaw<{ id: string; accountId: string; versionId: string; periodKey: string }[]>(Prisma.sql`
    SELECT e.id, e."promoterAccountId" AS "accountId", e."programVersionId" AS "versionId",
           to_char(m.month, 'YYYY-MM') AS "periodKey"
    FROM "PromoterEnrollment" e
    JOIN "PromoterProgramVersion" v ON v.id = e."programVersionId"
    JOIN "PromoterAccount" a ON a.id = e."promoterAccountId"
    CROSS JOIN LATERAL (
      SELECT months.month
      FROM generate_series(
        date_trunc('month', greatest(e."enrolledAt", v."startsAt", v."activatedAt")),
        ${currentMonth}::timestamp - interval '1 month', interval '1 month'
      ) AS months(month)
      WHERE months.month < least(coalesce(v."endedAt", ${currentMonth}::timestamp), coalesce(v."endsAt", ${currentMonth}::timestamp))
        AND NOT EXISTS (
          SELECT 1 FROM "PromoterQualificationEvaluation" r
          WHERE r."promoterAccountId" = e."promoterAccountId" AND r."programVersionId" = e."programVersionId"
            AND r."periodKey" = to_char(months.month, 'YYYY-MM')
        )
      ORDER BY months.month ASC LIMIT 1
    ) m
    WHERE e.status = 'ACTIVE' AND a.status = 'ACTIVE'
      AND v.status IN ('ACTIVE', 'PAUSED', 'ENDED') AND v."activatedAt" IS NOT NULL
      AND e.id > ${cursor}
      AND EXISTS (SELECT 1 FROM "PromoterRankDefinition" d WHERE d."programVersionId" = v.id)
      AND EXISTS (SELECT 1 FROM "PromoterQualificationRule" q WHERE q."programVersionId" = v.id)
      AND greatest(e."enrolledAt", v."startsAt", v."activatedAt") < least(coalesce(v."endedAt", ${currentMonth}::timestamp), coalesce(v."endsAt", ${currentMonth}::timestamp), ${currentMonth}::timestamp)
    ORDER BY e.id ASC LIMIT ${batchSize}
  `);
  const service = new PromoterTeamQualificationService(prisma);
  let completed = 0, failed = 0;
  for (const row of rows) {
    try {
      await service.evaluatePeriod({
        promoterAccountId: row.accountId, programVersionId: row.versionId, periodKey: row.periodKey,
        operationId: "promoter-period:" + createHash("sha256").update(JSON.stringify([row.accountId, row.versionId, row.periodKey])).digest("hex"),
      });
      completed++;
    } catch { failed++; }
  }
  const next = rows.length === batchSize ? rows.at(-1)!.id : "";
  await prisma.systemSetting.upsert({ where: { key: CURSOR_KEY }, create: { key: CURSOR_KEY, value: next, type: "STRING", label: "Promoter monthly evaluation cursor" }, update: { value: next } });
  return { examined: rows.length, completed, failed };
}
