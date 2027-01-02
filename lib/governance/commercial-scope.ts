import { hasPolicyApproval } from "@/lib/auth/policy-approval";
import { isActiveSuperAdmin } from "@/lib/auth/owner-approval.server";
import { digitalCheckoutConfig, supportsDigitalScope, supportsPersonalCod } from "@/lib/runtime/digital-checkout";
import { subscriptionAuthorizationVaultConfigured } from "@/lib/subscriptions/providers/paystack-authorization-vault";
import { Prisma } from "@prisma/client";
import { PARCEL_DIGITAL_EXCLUDED_CAPABILITIES, digitalProfileDefinition, isScopedDigitalProfile } from "@/services/release-authority/src/launch-profiles.mjs";
import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import {
  evaluateGovernedActivationRecord,
  ModuleActivationError,
  ModuleActivationRecordSchema,
  runApprovalReview,
  type ActivationDbClient,
  type GovernedModuleActivationState,
  type ModuleActivationRecord,
} from "@/lib/governance/module-activation";
import { resolvePaystackConfiguration } from "@/lib/payments/providers/paystack/paystack-config";
import { advertisingSigningSecret, promoterSigningSecret } from "@/lib/runtime/commercial-signing-secrets";

export const OPTIONAL_COMMERCIAL_CAPABILITIES = [
  "SUBSCRIPTIONS",
  "PROMOTERS",
  "ADVERTISING",
] as const;

export type OptionalCommercialCapabilityKey =
  (typeof OPTIONAL_COMMERCIAL_CAPABILITIES)[number];

export const OPTIONAL_MODULE_SPECS = Object.freeze({
  SUBSCRIPTIONS: {
    settingKey: "module_activation.subscriptions",
    label: "Merchant Subscriptions",
    lockReason: "SUBSCRIPTIONS_CONSOLIDATED_VALIDATION_NOT_APPROVED",
  },
  PROMOTERS: {
    settingKey: "module_activation.promoters",
    label: "Promoter / KT50 Hierarchy",
    lockReason: "PROMOTERS_CONSOLIDATED_VALIDATION_NOT_APPROVED",
  },
  ADVERTISING: {
    settingKey: "module_activation.advertising",
    label: "Advertising & Managed Marketing",
    lockReason: "ADVERTISING_CONSOLIDATED_VALIDATION_NOT_APPROVED",
  },
});

export const GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY =
  "platform.commercial_launch_scope" as const;
export const GOVERNED_COMMERCE_CONTROL_KEY =
  "kt_commercial_activation_control" as const;

export const COMMERCIAL_SCOPE_EXCLUSION_KEYS = [
  ...OPTIONAL_COMMERCIAL_CAPABILITIES,
  ...PARCEL_DIGITAL_EXCLUDED_CAPABILITIES,
] as const;

export type CommercialScopeExclusionKey = (typeof COMMERCIAL_SCOPE_EXCLUSION_KEYS)[number];

export type CommercialLaunchScopeMode =
  | "PARCEL_DIGITAL_V1"
  | "MARKETPLACE_DIGITAL_V1"
  | "CORE_LAUNCH_V1"
  | "CUSTOM"
  | "FULL_COMMERCIAL_SCOPE";

export const CommercialLaunchScopeRecordSchema = z
  .object({
    status: z.enum(["DRAFT_REQUESTED", "APPROVED", "REVOKED"]),
    mode: z.enum(["PARCEL_DIGITAL_V1", "MARKETPLACE_DIGITAL_V1", "CORE_LAUNCH_V1", "CUSTOM", "FULL_COMMERCIAL_SCOPE"]),
    excludedCapabilities: z.array(z.enum(COMMERCIAL_SCOPE_EXCLUSION_KEYS)),
    requestedByUserId: z.string().min(1),
    requestedAt: z.string().datetime(),
    reason: z.string().min(10).max(500),
    ownerApproved: z.boolean().optional(),
    approvedByUserId: z.string().min(1).nullable(),
    approvedAt: z.string().datetime().nullable(),
    approvalNote: z.string().min(1).max(500).nullable(),
    revokedByUserId: z.string().min(1).nullable(),
    revokedAt: z.string().datetime().nullable(),
    version: z.number().int().min(1),
  })
  .strict()
  .superRefine((record, context) => {
    const unique = [...new Set(record.excludedCapabilities)].sort();
    const expected = digitalProfileDefinition(record.mode)?.excludedCapabilities;
    const digitalExpected = expected ? [...expected].sort() : [];
    const valid = Boolean(expected)
      ? unique.length === record.excludedCapabilities.length &&
        unique.length === digitalExpected.length &&
        unique.every((key, index) => key === digitalExpected[index])
      : unique.every(key => (OPTIONAL_COMMERCIAL_CAPABILITIES as readonly string[]).includes(key));
    if (!valid) context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["excludedCapabilities"],
      message: "The exclusions must match the explicitly selected launch profile.",
    });
  });

export type CommercialLaunchScopeRecord = z.infer<
  typeof CommercialLaunchScopeRecordSchema
>;

export type GovernedCommercialLaunchScopeState = Readonly<{
  settingKey: typeof GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY;
  mode: CommercialLaunchScopeMode;
  scopeLabel:
    | "PARCEL_DIGITAL_ONLY"
    | "MARKETPLACE_DIGITAL_ONLY"
    | "APPROVED_CORE_SCOPE_ONLY"
    | "CUSTOM_GOVERNED_SCOPE"
    | "FULL_COMMERCIAL_SCOPE";
  excludedCapabilities: readonly CommercialScopeExclusionKey[];
  /** Display the actual draft for review without widening runtime admission. */
  proposal?: Readonly<{ mode: CommercialLaunchScopeMode; excludedCapabilities: readonly CommercialScopeExclusionKey[] }>;
  /** False when persisted scope cannot be read or validated. */
  readAvailable?: boolean;
  status:
    | "DEFAULT_CORE_LAUNCH_V1"
    | "DRAFT_REQUESTED"
    | "APPROVED"
    | "REVOKED";
  governed: boolean;
  approved: boolean;
  version: number;
  requestedByUserId: string | null;
  requestedAt: string | null;
  approvedByUserId: string | null;
  approvedAt: string | null;
  reason: string | null;
}>;

export const CommercialControlSchema = z
  .object({
    state: z.enum(["ACTIVE", "PAUSED"]).optional(),
    paused: z.boolean().optional(),
    digitalCheckout: z.object({
      personalCod: z.object({
        policies: z.array(z.string().min(1)).min(1).max(500),
        enabledBy: z.string().min(1),
        enabledAt: z.string().datetime(),
      }).strict().optional(),
      config: z.string().regex(/^[0-9a-f]{64}$/),
      scopeVersion: z.number().int().nonnegative(),
      enabledBy: z.string().min(1),
      enabledAt: z.string().datetime(),
    }).strict().optional(),
    reason: z.string().trim().min(5).max(300).nullable(),
    updatedByUserId: z.string().min(1).nullable(),
    updatedAt: z.string().datetime().nullable(),
    version: z.number().int().min(1),
  })
  .strict();

export type GovernedCommerceControlState = Readonly<{
  state: "ACTIVE" | "PAUSED";
  paused: boolean;
  digitalCheckout?: z.infer<typeof CommercialControlSchema>["digitalCheckout"];
  reason: string | null;
  updatedByUserId: string | null;
  updatedAt: string | null;
  version: number;
}>;

export function normalizeExcludedOptionalCapabilities(
  input: readonly OptionalCommercialCapabilityKey[],
): OptionalCommercialCapabilityKey[] {
  const unique = new Set<OptionalCommercialCapabilityKey>(input);
  return [...unique].sort() as OptionalCommercialCapabilityKey[];
}

export function resolveOptionalModuleRuntime(
  moduleKey: OptionalCommercialCapabilityKey,
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
): Readonly<{ configured: boolean; blockerCode: string; summary: string }> {
  if (moduleKey === "SUBSCRIPTIONS") {
    const paystack =
      typeof resolvePaystackConfiguration === "function"
        ? resolvePaystackConfiguration(env).state
        : {
            configured: Boolean(env.PAYSTACK_SECRET_KEY),
            active: Boolean(env.PAYSTACK_SECRET_KEY && env.PAYSTACK_MODE === "live"),
            blockReason: "PAYSTACK_DISABLED",
          };
    if (!paystack.configured || !subscriptionAuthorizationVaultConfigured(env)) {
      return Object.freeze({
        configured: false,
        blockerCode: !paystack.configured ? (paystack.blockReason ?? "PAYSTACK_DISABLED") : "SUBSCRIPTION_AUTHORIZATION_VAULT_NOT_CONFIGURED",
        summary:
          "Merchant subscriptions require configured Paystack credentials and the encrypted authorization vault before activation.",
      });
    }
    return Object.freeze({
      configured: true,
      blockerCode: "",
      summary: "Merchant subscriptions runtime prerequisites are configured.",
    });
  }
  if (moduleKey === "PROMOTERS" && !promoterSigningSecret(env)) {
    return Object.freeze({
      configured: false,
      blockerCode: "PROMOTER_REFERRAL_SIGNING_NOT_CONFIGURED",
      summary: "KT50 requires a valid server-side PROMOTER_REFERRAL_HMAC_SECRET before activation.",
    });
  }
  if (moduleKey === "ADVERTISING" && !advertisingSigningSecret(env)) {
    return Object.freeze({
      configured: false,
      blockerCode: "ADVERTISING_SIGNING_NOT_CONFIGURED",
      summary: "Advertising requires a valid server-side AD_SECRET before activation.",
    });
  }
  return Object.freeze({
    configured: true,
    blockerCode: "",
    summary: `${OPTIONAL_MODULE_SPECS[moduleKey].label} runtime prerequisites are configured.`,
  });
}

function evaluateOptionalRecord(
  moduleKey: OptionalCommercialCapabilityKey,
  rawValue: unknown,
  runtime: Readonly<{ configured: boolean; blockerCode: string; summary: string }>,
  now: Date,
): GovernedModuleActivationState {
  // Reuse strict dual-control parsing/evaluation rules from module-activation
  const spec = OPTIONAL_MODULE_SPECS[moduleKey];
  const baseFail = (
    status: "UNREQUESTED" | "DRAFT_REQUESTED" | "REVOKED",
    version: number,
    recordExists: boolean,
    fields?: Partial<ModuleActivationRecord>,
    blockerCode = spec.lockReason,
    summary = `${spec.label} requires Super Admin approval or a separate reviewer.`,
  ): GovernedModuleActivationState =>
    Object.freeze({
      moduleKey: moduleKey as unknown as GovernedModuleActivationState["moduleKey"],
      settingKey: spec.settingKey as GovernedModuleActivationState["settingKey"],
      approved: false,
      runtimeConfigured: runtime.configured,
      active: false,
      status,
      version,
      requestedByUserId: fields?.requestedByUserId ?? null,
      requestedAt: fields?.requestedAt ?? null,
      approvedByUserId: fields?.approvedByUserId ?? null,
      approvedAt: fields?.approvedAt ?? null,
      reason: fields?.reason ?? null,
      blockerCode: runtime.configured ? blockerCode : runtime.blockerCode,
      summary: runtime.configured ? summary : runtime.summary,
      recordExists,
    });

  if (rawValue === null || rawValue === undefined) {
    return baseFail("UNREQUESTED", 0, false);
  }
  const parsed = ModuleActivationRecordSchema.safeParse(rawValue);
  if (!parsed.success) {
    return baseFail("UNREQUESTED", 0, true);
  }
  const record = parsed.data;
  if (record.status === "DRAFT_REQUESTED") {
    return baseFail(
      "DRAFT_REQUESTED",
      record.version,
      true,
      record,
      spec.lockReason,
      `${spec.label} activation draft is awaiting approval.`,
    );
  }
  if (record.status === "REVOKED") {
    return baseFail(
      "REVOKED",
      record.version,
      true,
      record,
      spec.lockReason,
      `${spec.label} activation has been revoked.`,
    );
  }
  const nowMs = now.getTime();
  const reqMs = Date.parse(record.requestedAt);
  const appMs = record.approvedAt ? Date.parse(record.approvedAt) : Number.NaN;
  const valid =
    Boolean(record.approvedByUserId) &&
    hasPolicyApproval(record.requestedByUserId, record.approvedByUserId, record.ownerApproved) &&
    Number.isFinite(reqMs) &&
    Number.isFinite(appMs) &&
    reqMs <= appMs &&
    appMs <= nowMs &&
    record.revokedAt === null &&
    record.revokedByUserId === null;
  if (!valid) {
    return baseFail("UNREQUESTED", record.version, true, record);
  }
  const active = runtime.configured;
  return Object.freeze({
    moduleKey: moduleKey as unknown as GovernedModuleActivationState["moduleKey"],
    settingKey: spec.settingKey as GovernedModuleActivationState["settingKey"],
    approved: true,
    runtimeConfigured: runtime.configured,
    active,
    status: "APPROVED",
    version: record.version,
    requestedByUserId: record.requestedByUserId,
    requestedAt: record.requestedAt,
    approvedByUserId: record.approvedByUserId,
    approvedAt: record.approvedAt,
    reason: record.reason,
    blockerCode: active ? null : runtime.blockerCode,
    summary: active
      ? `${spec.label} is approved and runtime-configured.`
      : runtime.summary,
    recordExists: true,
  });
}

// Keep TypeScript reference to evaluateGovernedActivationRecord intact without altering its runtime behavior.
void evaluateGovernedActivationRecord;

export async function readOptionalModuleActivation(
  moduleKey: OptionalCommercialCapabilityKey,
  options: Readonly<{
    db?: ActivationDbClient;
    env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
    now?: Date;
  }> = {},
): Promise<GovernedModuleActivationState> {
  const spec = OPTIONAL_MODULE_SPECS[moduleKey];
  const db = options.db ?? prisma;
  const runtime = resolveOptionalModuleRuntime(
    moduleKey,
    options.env ?? process.env,
  );
  const now = options.now ?? new Date();
  if (typeof db?.systemSetting?.findUnique !== "function") {
    return evaluateOptionalRecord(moduleKey, null, runtime, now);
  }
  const row = await db.systemSetting
    .findUnique({ where: { key: spec.settingKey }, select: { value: true, updatedAt: true } })
    .catch(() => null);
  return evaluateOptionalRecord(moduleKey, row?.value ?? null, runtime, now);
}

export async function requestOptionalModuleActivation(
  actorUserId: string,
  input: Readonly<{
    moduleKey: OptionalCommercialCapabilityKey;
    expectedVersion: number;
    approve?: boolean;
    reason: string;
  }>,
  options: Readonly<{
    env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
    now?: Date;
  }> = {},
): Promise<GovernedModuleActivationState> {
  if (!input.reason || input.reason.trim().length < 10) {
    throw new ModuleActivationError(
      "MODULE_ACTIVATION_REQUEST_INVALID",
      422,
      "Provide an approval reason of at least 10 characters.",
    );
  }
  const spec = OPTIONAL_MODULE_SPECS[input.moduleKey];
  const runtime = resolveOptionalModuleRuntime(
    input.moduleKey,
    options.env ?? process.env,
  );
  if (!runtime.configured) {
    throw new ModuleActivationError(runtime.blockerCode, 422, runtime.summary);
  }
  const now = options.now ?? new Date();
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`module-activation:${spec.settingKey}`}))`;
      const currentRow = await tx.systemSetting.findUnique({
        where: { key: spec.settingKey },
      });
      const parsed = currentRow?.value
        ? ModuleActivationRecordSchema.safeParse(currentRow.value)
        : null;
      const currentVersion = parsed?.success ? parsed.data.version : 0;
      if (currentVersion !== input.expectedVersion) {
        throw new ModuleActivationError(
          "MODULE_ACTIVATION_VERSION_CONFLICT",
          409,
          "Module activation state changed. Reload and retry.",
        );
      }
      if (parsed?.success && parsed.data.status === "APPROVED") {
        throw new ModuleActivationError(
          "MODULE_ACTIVATION_ALREADY_APPROVED",
          409,
          "Module activation is already approved; revoke it before submitting a new request.",
        );
      }
      const next: ModuleActivationRecord = {
        status: "DRAFT_REQUESTED",
        requestedByUserId: actorUserId,
        requestedAt: now.toISOString(),
        reason: input.reason.trim(),
        approvedByUserId: null,
        approvedAt: null,
        approvalNote: null,
        revokedByUserId: null,
        revokedAt: null,
        version: currentVersion + 1,
      };
      await tx.systemSetting.upsert({
        where: { key: spec.settingKey },
        create: {
          key: spec.settingKey,
          label: spec.label,
          type: "JSON",
          value: next as unknown as Prisma.InputJsonValue,
        },
        update: {
          label: spec.label,
          value: next as unknown as Prisma.InputJsonValue,
        },
      });
      await tx.adminActivityLog.create({
        data: {
          actorUserId,
          action: "UPDATE",
          entityType: "SystemSetting",
          entityId: spec.settingKey,
          message: `${spec.label} activation requested`,
          metadata: {
            moduleKey: input.moduleKey,
            event: "REQUEST_ACTIVATION",
            version: next.version,
          },
        },
      });
      if (input.approve) {
        const result = await reviewOptionalModuleActivation(actorUserId, {
          moduleKey: input.moduleKey, action: "APPROVE", expectedVersion: next.version, reason: input.reason,
        }, { ...options, now, tx });
        if (!result.active) throw new ModuleActivationError("APPROVAL_INCOMPLETE", 409, "Approval could not be verified. No changes saved.");
        return result;
      }
      return evaluateOptionalRecord(input.moduleKey, next, runtime, now);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

export async function reviewOptionalModuleActivation(
  reviewerUserId: string,
  input: Readonly<{
    moduleKey: OptionalCommercialCapabilityKey;
    expectedVersion: number;
    action: "APPROVE" | "REVOKE";
    reason: string;
  }>,
  options: Readonly<{
    env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
    tx?: Prisma.TransactionClient; now?: Date;
  }> = {},
): Promise<GovernedModuleActivationState> {
  if (!input.reason || input.reason.trim().length < 5) {
    throw new ModuleActivationError(
      "MODULE_ACTIVATION_REVIEW_INVALID",
      422,
      "Provide a review reason of at least 5 characters.",
    );
  }
  const spec = OPTIONAL_MODULE_SPECS[input.moduleKey];
  const runtime = resolveOptionalModuleRuntime(
    input.moduleKey,
    options.env ?? process.env,
  );
  if (input.action === "APPROVE" && !runtime.configured) {
    throw new ModuleActivationError(runtime.blockerCode, 422, runtime.summary);
  }
  const now = options.now ?? new Date();
  return runApprovalReview(options.tx,
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`module-activation:${spec.settingKey}`}))`;
      const currentRow = await tx.systemSetting.findUnique({
        where: { key: spec.settingKey },
      });
      const parsed = currentRow?.value
        ? ModuleActivationRecordSchema.safeParse(currentRow.value)
        : null;
      if (!parsed?.success) {
        throw new ModuleActivationError(
          "MODULE_ACTIVATION_DRAFT_MISSING",
          409,
          "Submit an activation request draft before review.",
        );
      }
      const current = parsed.data;
      if (current.version !== input.expectedVersion) {
        throw new ModuleActivationError(
          "MODULE_ACTIVATION_VERSION_CONFLICT",
          409,
          "Module activation state changed. Reload and retry.",
        );
      }
      if (input.action === "APPROVE") {
        if (current.status !== "DRAFT_REQUESTED") {
          throw new ModuleActivationError(
            "MODULE_ACTIVATION_NOT_PENDING",
            409,
            "Only a pending activation request draft can be approved.",
          );
        }
        if (current.requestedByUserId === reviewerUserId && !await isActiveSuperAdmin(tx, reviewerUserId)) {
          throw new ModuleActivationError(
            "MODULE_ACTIVATION_SELF_APPROVAL_FORBIDDEN",
            403,
            "An independent second administrator must approve module activation.",
          );
        }
      } else if (current.status === "REVOKED") {
        throw new ModuleActivationError(
          "MODULE_ACTIVATION_ALREADY_REVOKED",
          409,
          "Module activation is already revoked.",
        );
      }
      const nowIso = now.toISOString();
      const next: ModuleActivationRecord =
        input.action === "APPROVE"
          ? {
              ...current,
              status: "APPROVED",
              ownerApproved: current.requestedByUserId === reviewerUserId,
              approvedByUserId: reviewerUserId,
              approvedAt: nowIso,
              approvalNote: input.reason.trim(),
              revokedByUserId: null,
              revokedAt: null,
              version: current.version + 1,
            }
          : {
              ...current,
              status: "REVOKED",
              revokedByUserId: reviewerUserId,
              revokedAt: nowIso,
              version: current.version + 1,
            };
      await tx.systemSetting.upsert({
        where: { key: spec.settingKey },
        create: {
          key: spec.settingKey,
          label: spec.label,
          type: "JSON",
          value: next as unknown as Prisma.InputJsonValue,
        },
        update: {
          label: spec.label,
          value: next as unknown as Prisma.InputJsonValue,
        },
      });
      await tx.adminActivityLog.create({
        data: {
          actorUserId: reviewerUserId,
          action: "UPDATE",
          entityType: "SystemSetting",
          entityId: spec.settingKey,
          message: `${spec.label} ${input.action.toLowerCase()}`,
          metadata: {
            moduleKey: input.moduleKey,
            event:
              input.action === "APPROVE"
                ? "APPROVE_ACTIVATION"
                : "REVOKE_ACTIVATION",
            version: next.version,
          },
        },
      });
      return evaluateOptionalRecord(input.moduleKey, next, runtime, now);
    },
  );
}

export function evaluateGovernedCommercialLaunchScope(
  rawValue: unknown,
  now = new Date(),
): GovernedCommercialLaunchScopeState {
  const defaultState = (
    status: GovernedCommercialLaunchScopeState["status"] = "DEFAULT_CORE_LAUNCH_V1",
    version = 0,
    fields?: Partial<CommercialLaunchScopeRecord>,
  ): GovernedCommercialLaunchScopeState =>
    Object.freeze({
      settingKey: GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY,
      mode: isScopedDigitalProfile(fields?.mode) ? fields.mode : "CORE_LAUNCH_V1",
      scopeLabel: fields?.mode === "MARKETPLACE_DIGITAL_V1" ? "MARKETPLACE_DIGITAL_ONLY" : fields?.mode === "PARCEL_DIGITAL_V1" ? "PARCEL_DIGITAL_ONLY" : "APPROVED_CORE_SCOPE_ONLY",
      excludedCapabilities: isScopedDigitalProfile(fields?.mode)
        ? [...digitalProfileDefinition(fields.mode).excludedCapabilities].sort()
        : [...OPTIONAL_COMMERCIAL_CAPABILITIES].sort(),
      readAvailable: true,
      status,
      governed: status !== "DEFAULT_CORE_LAUNCH_V1",
      approved: false,
      version,
      requestedByUserId: fields?.requestedByUserId ?? null,
      requestedAt: fields?.requestedAt ?? null,
      approvedByUserId: fields?.approvedByUserId ?? null,
      approvedAt: fields?.approvedAt ?? null,
      reason: fields?.reason ?? null,
    });

  if (rawValue === null || rawValue === undefined) {
    return defaultState();
  }
  const parsed = CommercialLaunchScopeRecordSchema.safeParse(rawValue);
  if (!parsed.success) {
    return Object.freeze({ ...defaultState(), readAvailable: false });
  }
  const record = parsed.data;
  if (record.status === "DRAFT_REQUESTED") {
    const excludedCapabilities = [...new Set(record.excludedCapabilities)].sort();
    const mode: CommercialLaunchScopeMode = isScopedDigitalProfile(record.mode) ? record.mode
      : !excludedCapabilities.length ? "FULL_COMMERCIAL_SCOPE"
      : excludedCapabilities.length === OPTIONAL_COMMERCIAL_CAPABILITIES.length ? "CORE_LAUNCH_V1" : "CUSTOM";
    return Object.freeze({
      ...defaultState("DRAFT_REQUESTED", record.version, record),
      proposal: { mode, excludedCapabilities },
    });
  }
  if (record.status === "REVOKED") {
    return defaultState("REVOKED", record.version, record);
  }
  const nowMs = now.getTime();
  const reqMs = Date.parse(record.requestedAt);
  const appMs = record.approvedAt ? Date.parse(record.approvedAt) : Number.NaN;
  const validApproval =
    Boolean(record.approvedByUserId) &&
    hasPolicyApproval(record.requestedByUserId, record.approvedByUserId, record.ownerApproved) &&
    Number.isFinite(reqMs) &&
    Number.isFinite(appMs) &&
    reqMs <= appMs &&
    appMs <= nowMs &&
    record.revokedAt === null &&
    record.revokedByUserId === null;
  if (!validApproval) {
    return Object.freeze({ ...defaultState(record.status, record.version, record), readAvailable: false });
  }
  const excluded: CommercialScopeExclusionKey[] = isScopedDigitalProfile(record.mode)
    ? [...digitalProfileDefinition(record.mode).excludedCapabilities].sort()
    : normalizeExcludedOptionalCapabilities(record.excludedCapabilities as OptionalCommercialCapabilityKey[]);
  const mode: CommercialLaunchScopeMode = isScopedDigitalProfile(record.mode)
    ? record.mode
    : excluded.length === 0
      ? "FULL_COMMERCIAL_SCOPE"
      : excluded.length === OPTIONAL_COMMERCIAL_CAPABILITIES.length
        ? "CORE_LAUNCH_V1"
        : "CUSTOM";
  const scopeLabel =
    mode === "MARKETPLACE_DIGITAL_V1"
      ? "MARKETPLACE_DIGITAL_ONLY"
      : mode === "PARCEL_DIGITAL_V1"
      ? "PARCEL_DIGITAL_ONLY"
      : mode === "FULL_COMMERCIAL_SCOPE"
      ? "FULL_COMMERCIAL_SCOPE"
      : mode === "CORE_LAUNCH_V1"
        ? "APPROVED_CORE_SCOPE_ONLY"
        : "CUSTOM_GOVERNED_SCOPE";
  return Object.freeze({
    settingKey: GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY,
    mode,
    scopeLabel,
    excludedCapabilities: excluded,
    readAvailable: true,
    status: "APPROVED",
    governed: true,
    approved: true,
    version: record.version,
    requestedByUserId: record.requestedByUserId,
    requestedAt: record.requestedAt,
    approvedByUserId: record.approvedByUserId,
    approvedAt: record.approvedAt,
    reason: record.reason,
  });
}

export async function readGovernedCommercialLaunchScope(
  options: Readonly<{ db?: ActivationDbClient; now?: Date }> = {},
): Promise<GovernedCommercialLaunchScopeState> {
  const db = options.db ?? prisma;
  const now = options.now ?? new Date();
  const unavailable = () => Object.freeze({
    ...evaluateGovernedCommercialLaunchScope(null, now),
    readAvailable: false,
  });
  if (typeof db?.systemSetting?.findUnique !== "function") return unavailable();
  try {
    const row = await db.systemSetting.findUnique({
      where: { key: GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY },
      select: { value: true, updatedAt: true },
    });
    return evaluateGovernedCommercialLaunchScope(row?.value ?? null, now);
  } catch {
    return unavailable();
  }
}

export async function requestCommercialLaunchScope(
  actorUserId: string,
  input: Readonly<{
    mode: CommercialLaunchScopeMode;
    excludedCapabilities?: readonly CommercialScopeExclusionKey[];
    expectedVersion: number;
    approve?: boolean;
    reason: string;
  }>,
  options: Readonly<{ now?: Date }> = {},
): Promise<GovernedCommercialLaunchScopeState> {
  if (!input.reason || input.reason.trim().length < 10) {
    throw new ModuleActivationError(
      "COMMERCIAL_SCOPE_REQUEST_INVALID",
      422,
      "Provide a scope change reason of at least 10 characters.",
    );
  }
  if (input.excludedCapabilities) {
    const requested = [...input.excludedCapabilities].sort();
    const allowed = isScopedDigitalProfile(input.mode) ? [...digitalProfileDefinition(input.mode).excludedCapabilities].sort() : null;
    if (allowed
      ? requested.length !== allowed.length || requested.some((key, index) => key !== allowed[index])
      : requested.some(key => !(OPTIONAL_COMMERCIAL_CAPABILITIES as readonly string[]).includes(key))) {
      throw new ModuleActivationError("COMMERCIAL_SCOPE_REQUEST_INVALID", 422, "Exclusions do not match the selected launch profile.");
    }
  }
  const excluded: CommercialScopeExclusionKey[] =
    isScopedDigitalProfile(input.mode)
      ? [...digitalProfileDefinition(input.mode).excludedCapabilities].sort()
      : input.mode === "FULL_COMMERCIAL_SCOPE"
      ? []
      : input.mode === "CORE_LAUNCH_V1"
        ? [...OPTIONAL_COMMERCIAL_CAPABILITIES].sort()
        : normalizeExcludedOptionalCapabilities(
            (input.excludedCapabilities ?? OPTIONAL_COMMERCIAL_CAPABILITIES) as readonly OptionalCommercialCapabilityKey[],
          );
  const now = options.now ?? new Date();
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY}))`;
      const row = await tx.systemSetting.findUnique({
        where: { key: GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY },
      });
      const parsed = row?.value
        ? CommercialLaunchScopeRecordSchema.safeParse(row.value)
        : null;
      const currentVersion = parsed?.success ? parsed.data.version : 0;
      if (currentVersion !== input.expectedVersion) {
        throw new ModuleActivationError(
          "COMMERCIAL_SCOPE_VERSION_CONFLICT",
          409,
          "Commercial launch scope changed. Reload and retry.",
        );
      }
      const next: CommercialLaunchScopeRecord = {
        status: "DRAFT_REQUESTED",
        mode:
          isScopedDigitalProfile(input.mode)
            ? input.mode
            : excluded.length === 0
            ? "FULL_COMMERCIAL_SCOPE"
            : excluded.length === OPTIONAL_COMMERCIAL_CAPABILITIES.length
              ? "CORE_LAUNCH_V1"
              : "CUSTOM",
        excludedCapabilities: excluded,
        requestedByUserId: actorUserId,
        requestedAt: now.toISOString(),
        reason: input.reason.trim(),
        approvedByUserId: null,
        approvedAt: null,
        approvalNote: null,
        revokedByUserId: null,
        revokedAt: null,
        version: currentVersion + 1,
      };
      await tx.systemSetting.upsert({
        where: { key: GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY },
        create: {
          key: GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY,
          label: "Commercial Launch Scope",
          type: "JSON",
          value: next as unknown as Prisma.InputJsonValue,
        },
        update: {
          label: "Commercial Launch Scope",
          value: next as unknown as Prisma.InputJsonValue,
        },
      });
      await tx.adminActivityLog.create({
        data: {
          actorUserId,
          action: "UPDATE",
          entityType: "SystemSetting",
          entityId: GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY,
          message: `Commercial launch scope draft (${next.mode}) requested`,
          metadata: {
            mode: next.mode,
            excludedCapabilities: next.excludedCapabilities,
            version: next.version,
          },
        },
      });
      if (input.approve) {
        const result = await reviewCommercialLaunchScope(actorUserId, {
          action: "APPROVE", expectedVersion: next.version, reason: input.reason,
        }, { ...options, now, tx });
        if (!result.approved) throw new ModuleActivationError("APPROVAL_INCOMPLETE", 409, "Approval could not be verified. No changes saved.");
        return result;
      }
      return evaluateGovernedCommercialLaunchScope(next, now);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

export async function reviewCommercialLaunchScope(
  reviewerUserId: string,
  input: Readonly<{
    expectedVersion: number;
    action: "APPROVE" | "REVOKE";
    reason: string;
  }>,
  options: Readonly<{ tx?: Prisma.TransactionClient; now?: Date }> = {},
): Promise<GovernedCommercialLaunchScopeState> {
  if (!input.reason || input.reason.trim().length < 5) {
    throw new ModuleActivationError(
      "COMMERCIAL_SCOPE_REVIEW_INVALID",
      422,
      "Provide a review reason of at least 5 characters.",
    );
  }
  const now = options.now ?? new Date();
  return runApprovalReview(options.tx,
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY}))`;
      const row = await tx.systemSetting.findUnique({
        where: { key: GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY },
      });
      const parsed = row?.value
        ? CommercialLaunchScopeRecordSchema.safeParse(row.value)
        : null;
      if (!parsed?.success) {
        throw new ModuleActivationError(
          "COMMERCIAL_SCOPE_DRAFT_MISSING",
          409,
          "Submit a commercial launch scope draft before review.",
        );
      }
      const current = parsed.data;
      if (current.version !== input.expectedVersion) {
        throw new ModuleActivationError(
          "COMMERCIAL_SCOPE_VERSION_CONFLICT",
          409,
          "Commercial launch scope changed. Reload and retry.",
        );
      }
      if (input.action === "APPROVE") {
        if (current.status !== "DRAFT_REQUESTED") {
          throw new ModuleActivationError(
            "COMMERCIAL_SCOPE_NOT_PENDING",
            409,
            "Only a pending scope draft can be approved.",
          );
        }
        if (current.requestedByUserId === reviewerUserId && !await isActiveSuperAdmin(tx, reviewerUserId)) {
          throw new ModuleActivationError(
            "COMMERCIAL_SCOPE_SELF_APPROVAL_FORBIDDEN",
            403,
            "An independent second administrator must approve commercial scope changes.",
          );
        }
      }
      const nowIso = now.toISOString();
      const next: CommercialLaunchScopeRecord =
        input.action === "APPROVE"
          ? {
              ...current,
              status: "APPROVED",
              ownerApproved: current.requestedByUserId === reviewerUserId,
              approvedByUserId: reviewerUserId,
              approvedAt: nowIso,
              approvalNote: input.reason.trim(),
              revokedByUserId: null,
              revokedAt: null,
              version: current.version + 1,
            }
          : {
              ...current,
              status: "REVOKED",
              revokedByUserId: reviewerUserId,
              revokedAt: nowIso,
              version: current.version + 1,
            };
      await tx.systemSetting.upsert({
        where: { key: GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY },
        create: {
          key: GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY,
          label: "Commercial Launch Scope",
          type: "JSON",
          value: next as unknown as Prisma.InputJsonValue,
        },
        update: {
          label: "Commercial Launch Scope",
          value: next as unknown as Prisma.InputJsonValue,
        },
      });
      await tx.adminActivityLog.create({
        data: {
          actorUserId: reviewerUserId,
          action: "UPDATE",
          entityType: "SystemSetting",
          entityId: GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY,
          message: `Commercial launch scope ${input.action.toLowerCase()}`,
          metadata: {
            mode: next.mode,
            excludedCapabilities: next.excludedCapabilities,
            version: next.version,
          },
        },
      });
      return evaluateGovernedCommercialLaunchScope(next, now);
    },
  );
}

export async function readGovernedCommerceControlState(
  options: Readonly<{ db?: ActivationDbClient }> = {},
): Promise<GovernedCommerceControlState> {
  const db = options.db ?? prisma;
  const fallback = Object.freeze({
    state: "ACTIVE" as const,
    paused: false,
    reason: null,
    updatedByUserId: null,
    updatedAt: null,
    version: 0,
  });
  // An absent setting preserves the established unpaused default. A failed
  // read or malformed persisted setting is not evidence that an existing
  // operational pause was lifted.
  const unavailable = Object.freeze({
    ...fallback,
    state: "PAUSED" as const,
    paused: true,
    reason: "Commerce control could not be verified. Retry before accepting new orders.",
  });
  if (typeof db?.systemSetting?.findUnique !== "function") {
    return unavailable;
  }
  let row;
  try {
    row = await db.systemSetting.findUnique({
      where: { key: GOVERNED_COMMERCE_CONTROL_KEY },
      select: { value: true, updatedAt: true },
    });
  } catch {
    return unavailable;
  }
  if (!row) return fallback;
  const parsed = CommercialControlSchema.safeParse(row.value);
  if (!parsed.success || (parsed.data.state === undefined && parsed.data.paused === undefined)) {
    return unavailable;
  }
  const paused =
    parsed.data.state === "PAUSED" ||
    parsed.data.paused === true;
  return Object.freeze({
    state: paused ? ("PAUSED" as const) : ("ACTIVE" as const),
    paused,
    ...(parsed.data.digitalCheckout ? { digitalCheckout: parsed.data.digitalCheckout } : {}),
    reason: parsed.data.reason,
    updatedByUserId: parsed.data.updatedByUserId,
    updatedAt: parsed.data.updatedAt,
    version: parsed.data.version,
  });
}

export async function setGovernedCommerceControlState(
  actorUserId: string,
  input: Readonly<{ paused: boolean; reason: string; expectedVersion?: number;
    personalCod?: { enabled: boolean; scopeVersion: number; policies: string[] };
    enableDigital?: { config: string; scopeVersion: number } }>,
  options: Readonly<{ now?: Date }> = {},
): Promise<GovernedCommerceControlState> {
  if (!input.reason || input.reason.trim().length < 5) {
    throw new ModuleActivationError(
      "COMMERCE_CONTROL_INVALID_INPUT",
      422,
      "Provide an operational reason of at least 5 characters.",
    );
  }
  const now = options.now ?? new Date();
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${GOVERNED_COMMERCE_CONTROL_KEY}))`;
      const existing = await tx.systemSetting.findUnique({
        where: { key: GOVERNED_COMMERCE_CONTROL_KEY },
      });
      const parsed = CommercialControlSchema.safeParse(existing?.value);
      const version = parsed.success ? parsed.data.version : 0;
      if (input.expectedVersion !== undefined && input.expectedVersion !== version) {
        throw new ModuleActivationError("CONTROL_CHANGED", 409, "Checkout settings changed. Refresh before trying again.");
      }
      let digitalCheckout = parsed.success ? parsed.data.digitalCheckout : undefined;
      if (input.personalCod) {
        const actor = await tx.user.findFirst({ where: { id: actorUserId, status: "ACTIVE", role: "SUPER_ADMIN" }, select: { id: true } });
        if (!actor) throw new ModuleActivationError("OWNER_REQUIRED", 403, "Only an active Super Admin can change personal parcel cash.");
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY}))`;
        const scope = await readGovernedCommercialLaunchScope({ db: tx, now });
        if (!parsed.success || !digitalCheckout || parsed.data.paused || parsed.data.state !== "ACTIVE" || input.paused ||
            input.expectedVersion === undefined || input.enableDigital || digitalCheckout.scopeVersion !== scope.version ||
            input.personalCod.scopeVersion !== scope.version || digitalCheckout.config !== digitalCheckoutConfig(process.env) ||
            !supportsPersonalCod(scope, process.env)) {
          throw new ModuleActivationError("CONTROL_CHANGED", 409, "Refresh checkout before changing parcel cash.");
        }
        if (input.personalCod.enabled) {
          const { currentHalfDepositPolicies } = await import("@/lib/production-readiness/parcel-cod.server");
          const policies = await currentHalfDepositPolicies(tx, now);
          if (!policies.length || policies.length > 500 || JSON.stringify(policies) !== JSON.stringify(input.personalCod.policies)) {
            throw new ModuleActivationError("CONTROL_CHANGED", 409, "Approved policies changed. Review the latest parcel cash terms.");
          }
          digitalCheckout = { ...digitalCheckout, personalCod: { policies, enabledBy: actor.id, enabledAt: now.toISOString() } };
        } else {
          delete digitalCheckout.personalCod;
        }
      }
      if (input.enableDigital) {
        const actor = await tx.user.findFirst({ where: { id: actorUserId, status: "ACTIVE", role: "SUPER_ADMIN" }, select: { id: true } });
        if (!actor) throw new ModuleActivationError("OWNER_REQUIRED", 403, "Only an active Super Admin can open digital checkout.");
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY}))`;
        const scope = await readGovernedCommercialLaunchScope({ db: tx, now });
        const config = digitalCheckoutConfig(process.env);
        if (!config || config !== input.enableDigital.config || !supportsDigitalScope(scope, process.env) ||
            scope.version !== input.enableDigital.scopeVersion || input.paused || input.expectedVersion === undefined) {
          throw new ModuleActivationError("DIGITAL_CONFIG_CHANGED", 409, "The payment settings changed. Refresh before opening checkout.");
        }
        digitalCheckout = { config, scopeVersion: scope.version, enabledBy: actor.id, enabledAt: now.toISOString() };
      }
      const next = {
        state: input.paused ? ("PAUSED" as const) : ("ACTIVE" as const),
        paused: input.paused,
        ...(digitalCheckout ? { digitalCheckout } : {}),
        reason: input.reason.trim(),
        updatedByUserId: actorUserId,
        updatedAt: now.toISOString(),
        version: (parsed.success ? parsed.data.version : 0) + 1,
      };
      await tx.systemSetting.upsert({
        where: { key: GOVERNED_COMMERCE_CONTROL_KEY },
        create: {
          key: GOVERNED_COMMERCE_CONTROL_KEY,
          label: "Commercial Activation Pause Control",
          type: "JSON",
          value: next as unknown as Prisma.InputJsonValue,
        },
        update: {
          label: "Commercial Activation Pause Control",
          value: next as unknown as Prisma.InputJsonValue,
        },
      });
      await tx.adminActivityLog.create({
        data: {
          actorUserId,
          action: "UPDATE",
          entityType: "SystemSetting",
          entityId: GOVERNED_COMMERCE_CONTROL_KEY,
          message: input.personalCod ? (input.personalCod.enabled ? "Super Admin enabled approved personal parcel COD" : "Super Admin disabled personal parcel COD") : input.enableDigital ? "Super Admin enabled digital customer checkout" : `Public commerce control set to ${input.paused ? "PAUSED" : "RESUMED"}`,
          metadata: next,
        },
      });
      return Object.freeze(next);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}
