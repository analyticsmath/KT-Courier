import type { Prisma } from "@prisma/client";
import { BankInstructionsSchema } from "@/lib/client-platform/driver-cash.service";
import { evaluateCodPolicyReadiness } from "./cod-readiness";

type CodDb = Pick<Prisma.TransactionClient, "paymentMethodPolicy" | "systemSetting" | "deliveryServiceDefinition" | "deliveryRegion">;

export async function readParcelCodPolicies(db: CodDb, now: Date) {
  const rows = await db.paymentMethodPolicy.findMany({ where: {
    status: "ACTIVE", mode: "DEPOSIT_PLUS_COD", storeId: null, orderType: "PARCEL_DOCUMENT",
    effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
  } });
  const bank = await db.systemSetting.findUnique({ where: { key: "client_cash_deposit_bank" }, select: { value: true, updatedAt: true } });
  const bankParsed = bank ? BankInstructionsSchema.safeParse(bank.value) : null;
  const bankValid = !!bankParsed?.success;
  const [services, regions] = await Promise.all([
    db.deliveryServiceDefinition.findMany({
      where: { status: "ACTIVE" },
      select: { stableKey: true, status: true, effectiveFrom: true, effectiveTo: true },
    }),
    db.deliveryRegion.findMany({
      select: {
        id: true,
        active: true,
        pricingEnabled: true,
        province: true,
        coverageMode: true,
        centerLat: true,
        centerLng: true,
        coverageRadiusKm: true,
        maxDistanceKm: true,
      },
    }),
  ]);
  const activeServicesByKey = new Map(services.map((s) => [s.stableKey, s]));
  const regionsById = new Map(regions.map((r) => [r.id, r]));
  const bankMeta = (bank?.value && typeof bank.value === "object" ? bank.value : null) as { updatedByUserId?: string } | null;
  return evaluateCodPolicyReadiness(rows, {
    activeServicesByKey,
    regionsById,
    bank: {
      valid: bankValid,
      updatedAtIso: bank?.updatedAt.toISOString() ?? null,
      updatedByUserId: typeof bankMeta?.updatedByUserId === "string" ? bankMeta.updatedByUserId : null,
    },
    now,
  });
}

// This activation is deliberately narrower than a general cash release.
// A replacement policy or a revised split needs a fresh owner decision.
export async function currentHalfDepositPolicies(db: CodDb, now: Date) {
  const { eligible } = await readParcelCodPolicies(db, now);
  return eligible.filter(row => !row.orderId && Number(row.depositPercent) === 0.5)
    .map(row => row.id + ":" + row.versionNumber).sort();
}
