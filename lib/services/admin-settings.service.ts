import { prisma } from "@/lib/db/prisma";
import { VEHICLE_SUBTYPE_CATALOGUE_KEY } from "@/lib/driver-operations/vehicle-subtypes";
import { createHash } from "node:crypto";
import { withLedgerRetry } from "@/lib/ledger/retry";
import { Prisma } from "@prisma/client";
import {
  toSystemSettingDto,
  type SystemSettingDto,
} from "@/lib/dto/settings.dto";
import {
  validateSettingValue,
  isForbiddenKey,
  isVatSetting,
} from "@/lib/validation/admin-settings";
import { recordAdminActivity } from "./admin-activity.service";
import { AdminActionType } from "@/types/db";
import { getSystemSettingDefinition } from "@/lib/settings/catalog";
import { bumpGlobalCommercePolicyRevision } from "@/lib/admin/commerce-readiness-revision";
import { hasPermission } from "@/lib/auth/permissions";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { parseAdminAlertRecipients } from "@/lib/settings/admin-alert-recipient-policy";

// ─── List all settings ────────────────────────────────────────────────────────

export async function listSettings(): Promise<SystemSettingDto[]> {
  const settings = await prisma.systemSetting.findMany({
    orderBy: { key: "asc" },
  });
  return settings.map(toSystemSettingDto);
}

// ─── Get single setting ───────────────────────────────────────────────────────

export async function getSettingByKey(
  key: string
): Promise<SystemSettingDto | null> {
  const setting = await prisma.systemSetting.findUnique({ where: { key } });
  return setting ? toSystemSettingDto(setting) : null;
}

// ─── Update setting value ─────────────────────────────────────────────────────

/** Financial and delivery-risk settings must commit their audit receipt atomically.
 * Store SHA-256 digests, never sensitive raw policy values, in the activity log.
 */
function requiresCommercePolicyRevisionBump(key: string): boolean {
  return key === "pricing.vat.enabled"
    || key === "pricing.vat.rate"
    || key === "pricing.marketplace_vat.enabled"
    || key === "pricing.marketplace_vat.rate"
    || key === "pricing.quote_ttl_minutes"
    || key === "delivery.high_risk_region_ids"
    || key === "delivery.high_risk_areas"
    || key === "coverage.confirmation_required";
}

function requiresAtomicPolicyAudit(key: string): boolean {
  return key.startsWith("loyalty.")
    || key.startsWith("welcome.store.")
    || key === "referral.reward_zar"
    || key === "referral.reward_issuing_enabled"
    || key === "notifications.admin_alert_recipients"
    || key === VEHICLE_SUBTYPE_CATALOGUE_KEY
    || requiresCommercePolicyRevisionBump(key);
}

function valueDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function updateSettingValue(
  actorUserId: string,
  key: string,
  rawValue: unknown,
  reason?: string,
): Promise<{ setting: SystemSettingDto } | { error: string }> {
  // Refuse forbidden keys
  if (isForbiddenKey(key)) {
    return { error: "This setting key is not allowed." };
  }

  const existing = await prisma.systemSetting.findUnique({ where: { key } });
  if (!existing) {
    return { error: "Setting not found." };
  }

  const definition = getSystemSettingDefinition(key);
  if (!definition || definition.mutability !== "MUTABLE") {
    return { error: "This setting is not mutable through administrative settings." };
  }

  const validated = validateSettingValue(existing.type, rawValue, key);
  if (!validated.ok) {
    return { error: validated.error };
  }

  if (requiresAtomicPolicyAudit(key)) {
    return withLedgerRetry(() => prisma.$transaction(async (tx) => {
      const actor = await tx.user.findFirst({
        where: { id: actorUserId, role: { in: ["ADMIN", "SUPER_ADMIN"] }, status: "ACTIVE" },
        select: { id: true, role: true },
      });
      if (!actor) return { error: "An active authorized administrator is required." };
      if (isVatSetting(key)) {
        if (actor.role !== "SUPER_ADMIN") return { error: "Only the superuser may change VAT settings." };
        if (!reason || reason.trim().length < 5 || reason.trim().length > 500) return { error: "A VAT change reason of 5–500 characters is required." };
      }
      if (key === "notifications.admin_alert_recipients" || key === VEHICLE_SUBTYPE_CATALOGUE_KEY) {
        const permitted = await hasPermission({
          userId: actor.id,
          role: actor.role,
          permissionKey: PERMISSIONS.SETTINGS_UPDATE,
        });
        if (!permitted) {
          return { error: key === VEHICLE_SUBTYPE_CATALOGUE_KEY ? "Vehicle catalogue updates require settings.update permission." : "Recipient policy updates require settings.update permission." };
        }
      }
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "SystemSetting" WHERE "key" = ${key} FOR UPDATE`);
      const stored = await tx.systemSetting.findUnique({ where: { key } });
      if (!stored || stored.type !== definition.type) return { error: "Setting type or availability changed. Refresh settings." };
      const currentValue = validateSettingValue(stored.type, rawValue, key);
      if (!currentValue.ok) return { error: currentValue.error };
      if (key === "notifications.admin_alert_recipients" && actor.role !== "SUPER_ADMIN") {
        const priorRecipients = parseAdminAlertRecipients(stored.value) ?? [];
        const nextRecipients = parseAdminAlertRecipients(currentValue.value) ?? [];
        const superAdminSignature = (list: readonly { email: string; roleScope?: string; active: boolean; label: string; events: readonly string[] }[]) =>
          JSON.stringify(
            list
              .filter((r) => !r.roleScope || r.roleScope === "SUPER_ADMIN" || r.roleScope === "ALL")
              .map((r) => ({ email: r.email, roleScope: r.roleScope ?? "ALL", active: r.active, events: [...r.events].sort() }))
              .sort((a, b) => a.email.localeCompare(b.email)),
          );
        if (superAdminSignature(priorRecipients) !== superAdminSignature(nextRecipients)) {
          return { error: "Only SUPER_ADMIN may add or modify SUPER_ADMIN or ALL alert recipient policies." };
        }
      }
      const updated = await tx.systemSetting.update({
        where: { key },
        data: { value: currentValue.value as Prisma.InputJsonValue },
      });
      if (requiresCommercePolicyRevisionBump(key)) {
        await bumpGlobalCommercePolicyRevision(tx, {
          actorUserId,
          reason: isVatSetting(key) ? reason!.trim() : `Updated commerce policy setting ${key}`,
        });
      }
      await tx.adminActivityLog.create({
        data: {
          actorUserId,
          action: AdminActionType.UPDATE,
          entityType: "SystemSetting",
          entityId: stored.id,
          message: `Updated governed policy setting ${key}.`,
          metadata: {
            key,
            ...(isVatSetting(key) ? { reason: reason!.trim() } : {}),
            previousValueDigest: valueDigest(stored.value),
            newValueDigest: valueDigest(currentValue.value),
          },
        },
      });
      return { setting: toSystemSettingDto(updated) };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }));
  }

  const updated = await prisma.systemSetting.update({
    where: { key },
    data: { value: validated.value as Prisma.InputJsonValue },
  });

  await recordAdminActivity({
    actorUserId,
    action: AdminActionType.UPDATE,
    entityType: "SystemSetting",
    entityId: existing.id,
    message: `Updated system setting "${existing.label}" (${key}).`,
    metadata: { key },
  });

  return { setting: toSystemSettingDto(updated) };
}
