import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { GOVERNED_COMMERCE_CONTROL_KEY, readGovernedCommerceControlState } from "@/lib/governance/commercial-scope";
import { resolveExpectedServerReleaseSha } from "@/lib/runtime/commercial-release-authority";
import type { EnvironmentRecord } from "@/lib/runtime/commerce-switch";
import { classifyRuntimeEnvironment } from "@/lib/runtime/deployment-classification";
import { isCommercialOperationIncluded } from "@/lib/runtime/commercial-launch-profile";

export const CONTROLLED_ACCEPTANCE_SETTING_KEY = "kt_controlled_production_acceptance_window" as const;
export const CONTROLLED_ACCEPTANCE_MAX_AMOUNT_CENTS = 25_000 as const; // R250.00 hard ceiling
export const CONTROLLED_ACCEPTANCE_MAX_ORDERS = 5 as const;
export const CONTROLLED_ACCEPTANCE_MAX_DURATION_MINUTES = 240 as const;
export const CONTROLLED_ACCEPTANCE_DEFAULT_DURATION_MINUTES = 120 as const;

const SHA_HEX = /^[a-f0-9]{40}$/;

export type ControlledAcceptanceStatus =
  | "PENDING_APPROVAL"
  | "ACTIVE"
  | "REVOKED"
  | "EXPIRED"
  | "EXHAUSTED";

export type ControlledAcceptanceSubjectKind = "COURIER_ORDER" | "MARKETPLACE_CHECKOUT";

export type ControlledAcceptanceSubjectEntry = {
  kind: ControlledAcceptanceSubjectKind;
  slotKey?: string | null;
  subjectId: string;
  reference: string;
  userId: string;
  storeIds: string[];
  amountCents: number;
  currency?: string;
  bindingState?: "RESERVED" | "COMMITTED";
  fingerprint?: string | null;
  consumedAt: string;
  operationId: string;
};

function computeControlledSlotFingerprint(input: {
  windowId: string;
  windowVersion: number;
  releaseSha: string | null;
  userId: string;
  kind: ControlledAcceptanceSubjectKind;
  storeIds: readonly string[];
  slotKey?: string | null;
  subjectId: string;
  amountCents: number;
  currency: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        windowId: input.windowId,
        windowVersion: input.windowVersion,
        releaseSha: input.releaseSha,
        userId: input.userId,
        kind: input.kind,
        storeIds: [...input.storeIds].sort(),
        slotKey: input.slotKey ?? null,
        subjectId: input.subjectId,
        amountCents: input.amountCents,
        currency: input.currency,
      }),
    )
    .digest("hex");
}

function isReleaseShaValidForEnvironment(
  windowReleaseSha: string | null | undefined,
  env: EnvironmentRecord,
): boolean {
  const classification = classifyRuntimeEnvironment(env);
  if (!classification.isValid) return false;
  const serverSha = resolveExpectedServerReleaseSha(env);
  if (classification.runtime === "production") {
    return Boolean(serverSha && windowReleaseSha && SHA_HEX.test(serverSha) && SHA_HEX.test(windowReleaseSha) && serverSha === windowReleaseSha);
  }
  return !serverSha || !windowReleaseSha || serverSha === windowReleaseSha;
}

export type ControlledAcceptanceWindowRecord = {
  version: 1;
  windowId: string;
  status: ControlledAcceptanceStatus;
  releaseSha: string | null;
  requestedByUserId: string;
  requestedAt: string;
  requestReason: string;
  approvedByUserId: string | null;
  approvedAt: string | null;
  revokedByUserId: string | null;
  revokedAt: string | null;
  revokedReason: string | null;
  expiresAt: string;
  maxAmountCents: number;
  maxOrders: number;
  ordersUsed: number;
  totalCommittedCents: number;
  allowedUserIds: string[];
  allowedStoreIds: string[];
  consumedSubjects: ControlledAcceptanceSubjectEntry[];
  operationIds: string[];
};

export type RedactedControlledAcceptanceWindow = Readonly<
  Omit<ControlledAcceptanceWindowRecord, "operationIds"> & {
    effectiveStatus: ControlledAcceptanceStatus;
    remainingOrders: number;
    amountCapZar: string;
  }
>;

export class ControlledAcceptanceError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number = 409,
  ) {
    super(message);
    this.name = "ControlledAcceptanceError";
  }
}

type DbLike = typeof prisma;

export function toControlledAcceptanceCents(amount: unknown): number {
  if (typeof amount === "number") {
    if (!Number.isFinite(amount) || amount < 0) return 0;
    return Math.round(amount * 100);
  }
  try {
    const decimal = new Prisma.Decimal(amount as Prisma.Decimal.Value);
    if (!decimal.isFinite() || decimal.isNegative()) return 0;
    return Math.round(decimal.mul(100).toNumber());
  } catch {
    return 0;
  }
}

function normalizeIds(raw: readonly string[] | undefined): string[] {
  const unique = new Set<string>();
  for (const item of raw ?? []) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed.length >= 2 && trimmed.length <= 128) {
      unique.add(trimmed);
    }
  }
  return [...unique];
}

function parseWindowRecord(raw: unknown): ControlledAcceptanceWindowRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.windowId !== "string" || typeof obj.status !== "string") return null;
  return {
    version: 1,
    windowId: obj.windowId,
    status: obj.status as ControlledAcceptanceStatus,
    releaseSha: typeof obj.releaseSha === "string" ? obj.releaseSha : null,
    requestedByUserId: typeof obj.requestedByUserId === "string" ? obj.requestedByUserId : "",
    requestedAt: typeof obj.requestedAt === "string" ? obj.requestedAt : "",
    requestReason: typeof obj.requestReason === "string" ? obj.requestReason : "",
    approvedByUserId: typeof obj.approvedByUserId === "string" ? obj.approvedByUserId : null,
    approvedAt: typeof obj.approvedAt === "string" ? obj.approvedAt : null,
    revokedByUserId: typeof obj.revokedByUserId === "string" ? obj.revokedByUserId : null,
    revokedAt: typeof obj.revokedAt === "string" ? obj.revokedAt : null,
    revokedReason: typeof obj.revokedReason === "string" ? obj.revokedReason : null,
    expiresAt: typeof obj.expiresAt === "string" ? obj.expiresAt : "",
    maxAmountCents: Number(obj.maxAmountCents ?? 0),
    maxOrders: Number(obj.maxOrders ?? 0),
    ordersUsed: Number(obj.ordersUsed ?? 0),
    totalCommittedCents: Number(obj.totalCommittedCents ?? 0),
    allowedUserIds: Array.isArray(obj.allowedUserIds)
      ? obj.allowedUserIds.filter((v): v is string => typeof v === "string")
      : [],
    allowedStoreIds: Array.isArray(obj.allowedStoreIds)
      ? obj.allowedStoreIds.filter((v): v is string => typeof v === "string")
      : [],
    consumedSubjects: Array.isArray(obj.consumedSubjects)
      ? (obj.consumedSubjects as ControlledAcceptanceSubjectEntry[])
      : [],
    operationIds: Array.isArray(obj.operationIds)
      ? obj.operationIds.filter((v): v is string => typeof v === "string")
      : [],
  };
}

function resolveEffectiveStatus(
  window: ControlledAcceptanceWindowRecord,
  now: Date,
): ControlledAcceptanceStatus {
  if (window.status === "REVOKED") return "REVOKED";
  if (window.status === "PENDING_APPROVAL") {
    const expMs = Date.parse(window.expiresAt);
    return Number.isFinite(expMs) && now.getTime() > expMs ? "EXPIRED" : "PENDING_APPROVAL";
  }
  const expMs = Date.parse(window.expiresAt);
  if (!Number.isFinite(expMs) || now.getTime() > expMs) return "EXPIRED";
  if (window.ordersUsed >= window.maxOrders) return "EXHAUSTED";
  return "ACTIVE";
}

function redactWindow(
  window: ControlledAcceptanceWindowRecord,
  now: Date,
): RedactedControlledAcceptanceWindow {
  const effectiveStatus = resolveEffectiveStatus(window, now);
  const remainingOrders =
    effectiveStatus === "ACTIVE" ? Math.max(0, window.maxOrders - window.ordersUsed) : 0;
  return Object.freeze({
    version: window.version,
    windowId: window.windowId,
    status: window.status,
    effectiveStatus,
    releaseSha: window.releaseSha,
    requestedByUserId: window.requestedByUserId,
    requestedAt: window.requestedAt,
    requestReason: window.requestReason,
    approvedByUserId: window.approvedByUserId,
    approvedAt: window.approvedAt,
    revokedByUserId: window.revokedByUserId,
    revokedAt: window.revokedAt,
    revokedReason: window.revokedReason,
    expiresAt: window.expiresAt,
    maxAmountCents: window.maxAmountCents,
    maxOrders: window.maxOrders,
    ordersUsed: window.ordersUsed,
    remainingOrders,
    amountCapZar: new Prisma.Decimal(window.maxAmountCents).div(100).toFixed(2),
    totalCommittedCents: window.totalCommittedCents,
    allowedUserIds: [...window.allowedUserIds],
    allowedStoreIds: [...window.allowedStoreIds],
    consumedSubjects: window.consumedSubjects.map((s) => ({ ...s, storeIds: [...s.storeIds] })),
  });
}

async function runLockedWindowMutation<T>(
  db: DbLike,
  work: (tx: DbLike, current: ControlledAcceptanceWindowRecord | null) => Promise<T>,
): Promise<T> {
  const runInTx = async (tx: DbLike): Promise<T> => {
    const txWithRaw = tx as unknown as {
      $executeRaw?: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
    };
    if (typeof txWithRaw.$executeRaw === "function") {
      await txWithRaw.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('kt_controlled_production_acceptance_window'))`;
    }
    const existingRow = await tx.systemSetting.findUnique({
      where: { key: CONTROLLED_ACCEPTANCE_SETTING_KEY },
      select: { value: true },
    });
    const current = parseWindowRecord(existingRow?.value ?? null);
    return work(tx, current);
  };

  if (typeof db.$transaction === "function") {
    return db.$transaction(async (tx) => runInTx(tx as unknown as DbLike));
  }
  return runInTx(db);
}

async function persistWindow(tx: DbLike, window: ControlledAcceptanceWindowRecord): Promise<void> {
  await tx.systemSetting.upsert({
    where: { key: CONTROLLED_ACCEPTANCE_SETTING_KEY },
    create: {
      key: CONTROLLED_ACCEPTANCE_SETTING_KEY,
      label: "Controlled Production Acceptance Window",
      type: "JSON",
      description: "Dual-control bounded window permitting small real acceptance transactions while public commerce is closed.",
      value: window as unknown as Prisma.InputJsonValue,
    },
    update: {
      value: window as unknown as Prisma.InputJsonValue,
    },
  });
}

async function recordAudit(
  tx: DbLike,
  input: {
    actorUserId: string;
    action: "CREATE" | "STATUS_CHANGE" | "SYSTEM";
    entityId: string;
    message: string;
    metadata: Record<string, unknown>;
  },
): Promise<void> {
  const delegate = (tx as unknown as { adminActivityLog?: { create?: (args: unknown) => Promise<unknown> } }).adminActivityLog;
  if (typeof delegate?.create === "function") {
    await delegate.create({
      data: {
        actorUserId: input.actorUserId,
        action: input.action,
        entityType: "CONTROLLED_ACCEPTANCE_WINDOW",
        entityId: input.entityId,
        message: input.message,
        metadata: input.metadata,
      },
    });
  }
}

export async function getControlledAcceptanceStatus(
  options: Readonly<{ db?: DbLike; now?: Date; env?: EnvironmentRecord }> = {},
) {
  const db = options.db ?? prisma;
  const now = options.now ?? new Date();
  const env = options.env ?? process.env;
  const serverReleaseSha = resolveExpectedServerReleaseSha(env);
  const row = typeof db.systemSetting?.findUnique === "function"
    ? await db.systemSetting.findUnique({
        where: { key: CONTROLLED_ACCEPTANCE_SETTING_KEY },
        select: { value: true },
      }).catch(() => null)
    : null;
  const parsed = parseWindowRecord(row?.value ?? null);
  const redacted = parsed ? redactWindow(parsed, now) : null;
  const shaMatch = redacted ? isReleaseShaValidForEnvironment(redacted.releaseSha, env) : false;
  const activeForServerSha = Boolean(
    redacted && redacted.effectiveStatus === "ACTIVE" && shaMatch,
  );
  const inactiveReason = !redacted
    ? "NONE"
    : redacted.effectiveStatus !== "ACTIVE"
      ? `CONTROLLED_ACCEPTANCE_${redacted.effectiveStatus}`
      : !shaMatch
        ? "CONTROLLED_ACCEPTANCE_SHA_MISMATCH"
        : null;

  return Object.freeze({
    window: redacted,
    serverReleaseSha,
    activeForServerSha,
    inactiveReason,
    bounds: Object.freeze({
      maxAmountCents: CONTROLLED_ACCEPTANCE_MAX_AMOUNT_CENTS,
      maxOrders: CONTROLLED_ACCEPTANCE_MAX_ORDERS,
      maxDurationMinutes: CONTROLLED_ACCEPTANCE_MAX_DURATION_MINUTES,
      defaultDurationMinutes: CONTROLLED_ACCEPTANCE_DEFAULT_DURATION_MINUTES,
    }),
  });
}

export async function requestControlledAcceptanceWindow(
  input: Readonly<{
    actorUserId: string;
    operationId: string;
    requestReason: string;
    allowedUserIds: readonly string[];
    allowedStoreIds?: readonly string[];
    maxAmountCents: number;
    maxOrders: number;
    durationMinutes?: number;
    releaseSha?: string | null;
  }>,
  options: Readonly<{ db?: DbLike; now?: Date; env?: EnvironmentRecord }> = {},
): Promise<RedactedControlledAcceptanceWindow> {
  const db = options.db ?? prisma;
  const now = options.now ?? new Date();
  const env = options.env ?? process.env;
  const operationId = input.operationId.trim();
  const reason = input.requestReason.trim();
  if (!operationId || operationId.length > 120) {
    throw new ControlledAcceptanceError("CONTROLLED_ACCEPTANCE_INVALID_INPUT", "Valid operationId is required.", 422);
  }
  if (reason.length < 10 || reason.length > 500) {
    throw new ControlledAcceptanceError("CONTROLLED_ACCEPTANCE_INVALID_INPUT", "requestReason must be between 10 and 500 characters.", 422);
  }
  if (
    !Number.isInteger(input.maxAmountCents) ||
    input.maxAmountCents < 100 ||
    input.maxAmountCents > CONTROLLED_ACCEPTANCE_MAX_AMOUNT_CENTS
  ) {
    throw new ControlledAcceptanceError(
      "CONTROLLED_ACCEPTANCE_LIMIT_EXCEEDED",
      `Controlled acceptance per-order cap must be between 100 and ${CONTROLLED_ACCEPTANCE_MAX_AMOUNT_CENTS} cents.`,
      422,
    );
  }
  if (
    !Number.isInteger(input.maxOrders) ||
    input.maxOrders < 1 ||
    input.maxOrders > CONTROLLED_ACCEPTANCE_MAX_ORDERS
  ) {
    throw new ControlledAcceptanceError(
      "CONTROLLED_ACCEPTANCE_LIMIT_EXCEEDED",
      `Controlled acceptance maxOrders must be between 1 and ${CONTROLLED_ACCEPTANCE_MAX_ORDERS}.`,
      422,
    );
  }
  const durationMinutes = input.durationMinutes ?? CONTROLLED_ACCEPTANCE_DEFAULT_DURATION_MINUTES;
  if (
    !Number.isInteger(durationMinutes) ||
    durationMinutes < 5 ||
    durationMinutes > CONTROLLED_ACCEPTANCE_MAX_DURATION_MINUTES
  ) {
    throw new ControlledAcceptanceError(
      "CONTROLLED_ACCEPTANCE_LIMIT_EXCEEDED",
      `Controlled acceptance durationMinutes must be between 5 and ${CONTROLLED_ACCEPTANCE_MAX_DURATION_MINUTES}.`,
      422,
    );
  }

  const allowedUserIds = normalizeIds(input.allowedUserIds);
  const allowedStoreIds = normalizeIds(input.allowedStoreIds);
  if (allowedUserIds.length === 0 || allowedUserIds.length > 10 || allowedStoreIds.length > 10) {
    throw new ControlledAcceptanceError(
      "CONTROLLED_ACCEPTANCE_INVALID_INPUT",
      "Provide between 1 and 10 allowlisted user IDs (and at most 10 store IDs).",
      422,
    );
  }

  const classification = classifyRuntimeEnvironment(env);
  if (!classification.isValid) {
    throw new ControlledAcceptanceError("CONTROLLED_ACCEPTANCE_RUNTIME_INVALID", "Runtime classification is invalid.", 503);
  }
  const serverSha = resolveExpectedServerReleaseSha(env);
  const requestedSha = input.releaseSha?.trim().toLowerCase() ?? null;
  if (requestedSha && !SHA_HEX.test(requestedSha)) {
    throw new ControlledAcceptanceError("CONTROLLED_ACCEPTANCE_INVALID_INPUT", "Invalid releaseSha format.", 422);
  }
  if (classification.runtime === "production" && !serverSha && !requestedSha) {
    throw new ControlledAcceptanceError(
      "CONTROLLED_ACCEPTANCE_SHA_MISMATCH",
      "Production controlled acceptance requires a non-empty running server commit SHA.",
      409,
    );
  }
  if (serverSha && requestedSha && requestedSha !== serverSha) {
    throw new ControlledAcceptanceError(
      "CONTROLLED_ACCEPTANCE_SHA_MISMATCH",
      "Requested releaseSha does not match running server commit SHA.",
      409,
    );
  }
  const boundSha = requestedSha ?? serverSha ?? null;

  // Validate allowlisted users & stores are genuine active non-QA entities.
  const userRows = await db.user.findMany({
    where: { id: { in: allowedUserIds } },
    select: { id: true, role: true, isQaAcceptance: true, status: true },
  }) as Array<{ id: string; role: string; isQaAcceptance: boolean; status?: string }>;
  if (userRows.length !== allowedUserIds.length) {
    throw new ControlledAcceptanceError(
      "CONTROLLED_ACCEPTANCE_INVALID_INPUT",
      "All allowlisted user IDs must resolve to existing accounts.",
      422,
    );
  }
  if (userRows.some((u) => Boolean(u.isQaAcceptance))) {
    throw new ControlledAcceptanceError(
      "CONTROLLED_ACCEPTANCE_QA_FORBIDDEN",
      "QA acceptance accounts cannot be enrolled into controlled live acceptance.",
      409,
    );
  }
  if (userRows.some((u) => u.status != null && u.status !== "ACTIVE")) {
    throw new ControlledAcceptanceError(
      "CONTROLLED_ACCEPTANCE_INACTIVE_ACCOUNT",
      "Inactive accounts cannot be enrolled into controlled live acceptance.",
      409,
    );
  }

  if (allowedStoreIds.length > 0) {
    const storeRows = await db.store.findMany({
      where: { id: { in: allowedStoreIds } },
      select: { id: true, isQaAcceptance: true, status: true },
    });
    if (storeRows.length !== allowedStoreIds.length) {
      throw new ControlledAcceptanceError(
        "CONTROLLED_ACCEPTANCE_INVALID_INPUT",
        "All allowlisted store IDs must resolve to existing stores.",
        422,
      );
    }
    if (storeRows.some((s) => Boolean(s.isQaAcceptance))) {
      throw new ControlledAcceptanceError(
        "CONTROLLED_ACCEPTANCE_QA_FORBIDDEN",
        "QA acceptance stores cannot be enrolled into controlled live acceptance.",
        409,
      );
    }
    if (storeRows.some((s) => s.status !== "ACTIVE")) {
      throw new ControlledAcceptanceError(
        "CONTROLLED_ACCEPTANCE_STORE_INACTIVE",
        "Only active stores may be enrolled into controlled live acceptance.",
        409,
      );
    }
  }

  return runLockedWindowMutation(db, async (tx, current) => {
    if (current && current.operationIds.includes(`req:${operationId}`)) {
      return redactWindow(current, now);
    }
    const currentEffective = current ? resolveEffectiveStatus(current, now) : null;
    if (currentEffective === "ACTIVE" || currentEffective === "PENDING_APPROVAL") {
      throw new ControlledAcceptanceError(
        "CONTROLLED_ACCEPTANCE_ALREADY_OPEN",
        `Controlled acceptance window ${current?.windowId} is already ${currentEffective}; revoke it before opening another.`,
        409,
      );
    }

    const windowRecord: ControlledAcceptanceWindowRecord = {
      version: 1,
      windowId: `ctrla_${randomUUID().replaceAll("-", "").slice(0, 20)}`,
      status: "PENDING_APPROVAL",
      releaseSha: boundSha,
      requestedByUserId: input.actorUserId,
      requestedAt: now.toISOString(),
      requestReason: reason,
      approvedByUserId: null,
      approvedAt: null,
      revokedByUserId: null,
      revokedAt: null,
      revokedReason: null,
      expiresAt: new Date(now.getTime() + durationMinutes * 60_000).toISOString(),
      maxAmountCents: input.maxAmountCents,
      maxOrders: input.maxOrders,
      ordersUsed: 0,
      totalCommittedCents: 0,
      allowedUserIds,
      allowedStoreIds,
      consumedSubjects: [],
      operationIds: [`req:${operationId}`],
    };

    await persistWindow(tx, windowRecord);
    await recordAudit(tx, {
      actorUserId: input.actorUserId,
      action: "CREATE",
      entityId: windowRecord.windowId,
      message: "Requested bounded controlled production acceptance window.",
      metadata: {
        windowId: windowRecord.windowId,
        maxAmountCents: windowRecord.maxAmountCents,
        maxOrders: windowRecord.maxOrders,
        allowedUserCount: windowRecord.allowedUserIds.length,
        allowedStoreCount: windowRecord.allowedStoreIds.length,
        releaseSha: windowRecord.releaseSha,
        expiresAt: windowRecord.expiresAt,
      },
    });
    return redactWindow(windowRecord, now);
  });
}

export async function approveControlledAcceptanceWindow(
  input: Readonly<{ actorUserId: string; operationId: string; windowId: string }>,
  options: Readonly<{ db?: DbLike; now?: Date; env?: EnvironmentRecord }> = {},
): Promise<RedactedControlledAcceptanceWindow> {
  const db = options.db ?? prisma;
  const now = options.now ?? new Date();
  const env = options.env ?? process.env;
  const operationId = input.operationId.trim();
  if (!operationId || operationId.length > 120) {
    throw new ControlledAcceptanceError("CONTROLLED_ACCEPTANCE_INVALID_INPUT", "Valid operationId is required.", 422);
  }

  return runLockedWindowMutation(db, async (tx, current) => {
    if (!current || current.windowId !== input.windowId.trim()) {
      throw new ControlledAcceptanceError("CONTROLLED_ACCEPTANCE_NOT_FOUND", "Controlled acceptance window was not found.", 404);
    }
    if (current.operationIds.includes(`app:${operationId}`)) {
      return redactWindow(current, now);
    }
    const effective = resolveEffectiveStatus(current, now);
    if (effective !== "PENDING_APPROVAL") {
      throw new ControlledAcceptanceError(
        "CONTROLLED_ACCEPTANCE_INVALID_STATE",
        `Window cannot be approved while status is ${effective}.`,
        409,
      );
    }
    if (current.requestedByUserId === input.actorUserId) {
      throw new ControlledAcceptanceError(
        "CONTROLLED_ACCEPTANCE_MAKER_CHECKER_CONFLICT",
        "Controlled acceptance requires an independent second approver distinct from the requester.",
        409,
      );
    }
    if (!isReleaseShaValidForEnvironment(current.releaseSha, env)) {
      throw new ControlledAcceptanceError(
        "CONTROLLED_ACCEPTANCE_SHA_MISMATCH",
        "Window releaseSha does not match running server commit SHA.",
        409,
      );
    }

    const updated: ControlledAcceptanceWindowRecord = {
      ...current,
      status: "ACTIVE",
      approvedByUserId: input.actorUserId,
      approvedAt: now.toISOString(),
      operationIds: [...current.operationIds.slice(-49), `app:${operationId}`],
    };
    await persistWindow(tx, updated);
    await recordAudit(tx, {
      actorUserId: input.actorUserId,
      action: "STATUS_CHANGE",
      entityId: updated.windowId,
      message: "Approved bounded controlled production acceptance window under dual control.",
      metadata: {
        windowId: updated.windowId,
        requestedByUserId: updated.requestedByUserId,
        approvedByUserId: input.actorUserId,
        expiresAt: updated.expiresAt,
      },
    });
    return redactWindow(updated, now);
  });
}

export async function revokeControlledAcceptanceWindow(
  input: Readonly<{ actorUserId: string; operationId: string; windowId?: string; revokeReason?: string }>,
  options: Readonly<{ db?: DbLike; now?: Date }> = {},
): Promise<RedactedControlledAcceptanceWindow> {
  const db = options.db ?? prisma;
  const now = options.now ?? new Date();
  const operationId = input.operationId.trim();
  if (!operationId || operationId.length > 120) {
    throw new ControlledAcceptanceError("CONTROLLED_ACCEPTANCE_INVALID_INPUT", "Valid operationId is required.", 422);
  }

  return runLockedWindowMutation(db, async (tx, current) => {
    if (!current || (input.windowId && current.windowId !== input.windowId.trim())) {
      throw new ControlledAcceptanceError("CONTROLLED_ACCEPTANCE_NOT_FOUND", "Controlled acceptance window was not found.", 404);
    }
    if (current.operationIds.includes(`rev:${operationId}`)) {
      return redactWindow(current, now);
    }
    const updated: ControlledAcceptanceWindowRecord = {
      ...current,
      status: "REVOKED",
      revokedByUserId: input.actorUserId,
      revokedAt: now.toISOString(),
      revokedReason: input.revokeReason?.trim().slice(0, 300) || "Operator revoked controlled acceptance window.",
      operationIds: [...current.operationIds.slice(-49), `rev:${operationId}`],
    };
    await persistWindow(tx, updated);
    await recordAudit(tx, {
      actorUserId: input.actorUserId,
      action: "STATUS_CHANGE",
      entityId: updated.windowId,
      message: "Revoked controlled production acceptance window.",
      metadata: {
        windowId: updated.windowId,
        revokedByUserId: input.actorUserId,
        ordersUsed: updated.ordersUsed,
        totalCommittedCents: updated.totalCommittedCents,
      },
    });
    return redactWindow(updated, now);
  });
}

export async function evaluateControlledAcceptanceAccess(
  input: Readonly<{
    userId: string | null | undefined;
    storeIds?: readonly string[];
    amountCents?: number;
    subject?: Readonly<{ kind: ControlledAcceptanceSubjectKind; subjectId: string }>;
    kind?: ControlledAcceptanceSubjectKind;
  }>,
  options: Readonly<{ db?: DbLike; now?: Date; env?: EnvironmentRecord }> = {},
): Promise<
  Readonly<{
    eligible: boolean;
    windowId: string | null;
    maxAmountCents: number | null;
    remainingOrders: number;
    allowedStoreIds: string[];
    alreadyConsumedSubject: boolean;
    reason: string;
  }>
> {
  const deny = (reason: string, windowId: string | null = null) =>
    Object.freeze({
      eligible: false,
      windowId,
      maxAmountCents: null,
      remainingOrders: 0,
      allowedStoreIds: [],
      alreadyConsumedSubject: false,
      reason,
    });

  const userId = input.userId?.trim();
  if (!userId) return deny("CONTROLLED_ACCEPTANCE_AUTH_REQUIRED");

  const db = options.db ?? prisma;
  const now = options.now ?? new Date();
  const env = options.env ?? process.env;
  const classification = classifyRuntimeEnvironment(env);
  if (!classification.isValid) {
    return deny("CONTROLLED_ACCEPTANCE_RUNTIME_INVALID");
  }
  if ((input.kind === "MARKETPLACE_CHECKOUT" || input.subject?.kind === "MARKETPLACE_CHECKOUT") &&
      !isCommercialOperationIncluded("MARKETPLACE_CHECKOUT", env)) {
    return deny("CONTROLLED_ACCEPTANCE_OUTSIDE_RELEASE_SCOPE");
  }
  // A bounded acceptance grant may operate while public checkout is disabled,
  // but it never overrides an explicit emergency pause or an unreadable control.
  if ((await readGovernedCommerceControlState({ db })).paused) {
    return deny("CONTROLLED_ACCEPTANCE_PAUSED");
  }

  const row = typeof db.systemSetting?.findUnique === "function"
    ? await db.systemSetting.findUnique({
        where: { key: CONTROLLED_ACCEPTANCE_SETTING_KEY },
        select: { value: true },
      }).catch(() => null)
    : null;
  const window = parseWindowRecord(row?.value ?? null);
  if (!window) return deny("CONTROLLED_ACCEPTANCE_NOT_CONFIGURED");

  if (window.status === "REVOKED") {
    return deny("CONTROLLED_ACCEPTANCE_REVOKED", window.windowId);
  }
  if (window.status === "PENDING_APPROVAL" || !window.approvedByUserId) {
    return deny("CONTROLLED_ACCEPTANCE_NOT_ACTIVE", window.windowId);
  }
  if (!isReleaseShaValidForEnvironment(window.releaseSha, env)) {
    return deny("CONTROLLED_ACCEPTANCE_SHA_MISMATCH", window.windowId);
  }
  const expMs = Date.parse(window.expiresAt);
  if (!Number.isFinite(expMs) || now.getTime() > expMs) {
    return deny("CONTROLLED_ACCEPTANCE_EXPIRED", window.windowId);
  }
  if (!window.allowedUserIds.includes(userId)) {
    return deny("CONTROLLED_ACCEPTANCE_USER_NOT_ALLOWED", window.windowId);
  }

  const requestedStores = normalizeIds(input.storeIds);
  if (requestedStores.length > 0 && requestedStores.some((s) => !window.allowedStoreIds.includes(s))) {
    return deny("CONTROLLED_ACCEPTANCE_STORE_NOT_ALLOWED", window.windowId);
  }

  if (
    typeof input.amountCents === "number" &&
    (!Number.isFinite(input.amountCents) || input.amountCents <= 0 || input.amountCents > window.maxAmountCents)
  ) {
    return deny("CONTROLLED_ACCEPTANCE_AMOUNT_EXCEEDED", window.windowId);
  }

  if (input.subject) {
    const matched = window.consumedSubjects.find(
      (entry) =>
        entry.kind === input.subject!.kind &&
        entry.userId === userId &&
        (entry.subjectId === input.subject!.subjectId || entry.slotKey === input.subject!.subjectId),
    );
    if (!matched) {
      return deny("CONTROLLED_ACCEPTANCE_SUBJECT_NOT_AUTHORIZED", window.windowId);
    }
    if (matched.amountCents > window.maxAmountCents) {
      return deny("CONTROLLED_ACCEPTANCE_AMOUNT_EXCEEDED", window.windowId);
    }
    if (typeof input.amountCents === "number" && input.amountCents > matched.amountCents) {
      return deny("CONTROLLED_ACCEPTANCE_AMOUNT_EXCEEDED", window.windowId);
    }
    if (requestedStores.length > 0 && requestedStores.some((s) => !matched.storeIds.includes(s))) {
      return deny("CONTROLLED_ACCEPTANCE_STORE_NOT_ALLOWED", window.windowId);
    }
    return Object.freeze({
      eligible: true,
      windowId: window.windowId,
      maxAmountCents: window.maxAmountCents,
      remainingOrders: Math.max(0, window.maxOrders - window.ordersUsed),
      allowedStoreIds: [...window.allowedStoreIds],
      alreadyConsumedSubject: true,
      reason: "CONTROLLED_ACCEPTANCE_SUBJECT_AUTHORIZED",
    });
  }

  if (window.ordersUsed >= window.maxOrders) {
    return deny("CONTROLLED_ACCEPTANCE_ORDER_LIMIT_REACHED", window.windowId);
  }

  return Object.freeze({
    eligible: true,
    windowId: window.windowId,
    maxAmountCents: window.maxAmountCents,
    remainingOrders: Math.max(0, window.maxOrders - window.ordersUsed),
    allowedStoreIds: [...window.allowedStoreIds],
    alreadyConsumedSubject: false,
    reason: "CONTROLLED_ACCEPTANCE_ACTIVE",
  });
}

export async function consumeControlledAcceptanceSlot(
  input: Readonly<{
    userId: string;
    storeIds?: readonly string[];
    amountCents: number;
    currency?: string;
    kind: ControlledAcceptanceSubjectKind;
    subjectId: string;
    slotKey?: string;
    bindingState?: "RESERVED" | "COMMITTED";
    reference: string;
    operationId: string;
  }>,
  options: Readonly<{ db?: DbLike; now?: Date; env?: EnvironmentRecord }> = {},
) {
  const db = options.db ?? prisma;
  const now = options.now ?? new Date();
  const env = options.env ?? process.env;
  const requestedStores = normalizeIds(input.storeIds);
  const currency = (input.currency ?? "ZAR").trim().toUpperCase();
  if (input.kind === "MARKETPLACE_CHECKOUT" && !isCommercialOperationIncluded("MARKETPLACE_CHECKOUT", env)) {
    throw new ControlledAcceptanceError("CONTROLLED_ACCEPTANCE_OUTSIDE_RELEASE_SCOPE", "Marketplace checkout is outside the active launch profile.", 503);
  }

  return runLockedWindowMutation(db, async (tx, current) => {
    // Serialize fresh admission against the operator pause writer. A pause
    // committed before this reservation must be observed before consuming quota.
    if (typeof tx.$executeRaw === "function") {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${GOVERNED_COMMERCE_CONTROL_KEY}))`;
    }
    if ((await readGovernedCommerceControlState({ db: tx })).paused) {
      throw new ControlledAcceptanceError(
        "CONTROLLED_ACCEPTANCE_PAUSED",
        "New controlled acceptance transactions are paused by operations.",
        503,
      );
    }
    if (!current) {
      throw new ControlledAcceptanceError("CONTROLLED_ACCEPTANCE_NOT_CONFIGURED", "No controlled acceptance window exists.", 503);
    }
    if (current.status === "REVOKED") {
      throw new ControlledAcceptanceError("CONTROLLED_ACCEPTANCE_REVOKED", "Controlled acceptance window has been revoked.", 503);
    }
    if (current.status === "PENDING_APPROVAL" || !current.approvedByUserId) {
      throw new ControlledAcceptanceError("CONTROLLED_ACCEPTANCE_NOT_ACTIVE", "Controlled acceptance window awaits dual approval.", 503);
    }
    if (!isReleaseShaValidForEnvironment(current.releaseSha, env)) {
      throw new ControlledAcceptanceError("CONTROLLED_ACCEPTANCE_SHA_MISMATCH", "Controlled acceptance window does not match running release SHA.", 503);
    }
    const expMs = Date.parse(current.expiresAt);
    if (!Number.isFinite(expMs) || now.getTime() > expMs) {
      throw new ControlledAcceptanceError("CONTROLLED_ACCEPTANCE_EXPIRED", "Controlled acceptance window has expired.", 503);
    }
    if (!current.allowedUserIds.includes(input.userId)) {
      throw new ControlledAcceptanceError("CONTROLLED_ACCEPTANCE_USER_NOT_ALLOWED", "Account is not enrolled in controlled acceptance.", 403);
    }
    if (requestedStores.some((s) => !current.allowedStoreIds.includes(s))) {
      throw new ControlledAcceptanceError("CONTROLLED_ACCEPTANCE_STORE_NOT_ALLOWED", "Store is not enrolled in controlled acceptance.", 403);
    }
    if (!Number.isInteger(input.amountCents) || input.amountCents <= 0 || input.amountCents > current.maxAmountCents) {
      throw new ControlledAcceptanceError(
        "CONTROLLED_ACCEPTANCE_AMOUNT_EXCEEDED",
        `Transaction exceeds controlled acceptance cap of R${new Prisma.Decimal(current.maxAmountCents).div(100).toFixed(2)}.`,
        403,
      );
    }
    if (currency !== "ZAR") {
      throw new ControlledAcceptanceError("CONTROLLED_ACCEPTANCE_INVALID_INPUT", "Controlled acceptance requires ZAR currency.", 422);
    }

    const requestFingerprint = computeControlledSlotFingerprint({
      windowId: current.windowId,
      windowVersion: current.version,
      releaseSha: current.releaseSha,
      userId: input.userId,
      kind: input.kind,
      storeIds: requestedStores,
      slotKey: input.slotKey ?? null,
      subjectId: input.subjectId,
      amountCents: input.amountCents,
      currency,
    });

    const existing = current.consumedSubjects.find(
      (entry) =>
        entry.operationId === input.operationId ||
        entry.subjectId === input.subjectId ||
        (input.slotKey && (entry.slotKey === input.slotKey || entry.subjectId === input.slotKey)),
    );
    if (existing) {
      const sameStores =
        existing.storeIds.length === requestedStores.length &&
        [...existing.storeIds].sort().every((s, idx) => s === [...requestedStores].sort()[idx]);
      const exactFactMatch =
        existing.kind === input.kind &&
        existing.userId === input.userId &&
        existing.amountCents === input.amountCents &&
        (existing.currency ?? "ZAR") === currency &&
        sameStores &&
        (existing.subjectId === input.subjectId || (input.slotKey && existing.slotKey === input.slotKey)) &&
        existing.reference === input.reference;
      if (!exactFactMatch) {
        throw new ControlledAcceptanceError(
          "CONTROLLED_ACCEPTANCE_CONFLICT",
          "Idempotency key or subject slot collides with different booking or payment facts.",
          409,
        );
      }
      return Object.freeze({
        windowId: current.windowId,
        ordersUsed: current.ordersUsed,
        status: resolveEffectiveStatus(current, now),
        replayed: true,
      });
    }

    if (current.ordersUsed >= current.maxOrders) {
      throw new ControlledAcceptanceError(
        "CONTROLLED_ACCEPTANCE_ORDER_LIMIT_REACHED",
        "Controlled acceptance order limit has been reached.",
        503,
      );
    }

    const nextOrdersUsed = current.ordersUsed + 1;
    const nextStatus: ControlledAcceptanceStatus =
      nextOrdersUsed >= current.maxOrders ? "EXHAUSTED" : "ACTIVE";
    const updated: ControlledAcceptanceWindowRecord = {
      ...current,
      status: nextStatus,
      ordersUsed: nextOrdersUsed,
      totalCommittedCents: current.totalCommittedCents + input.amountCents,
      consumedSubjects: [
        ...current.consumedSubjects,
        {
          kind: input.kind,
          slotKey: input.slotKey ?? null,
          subjectId: input.subjectId,
          reference: input.reference,
          userId: input.userId,
          storeIds: [...requestedStores].sort(),
          amountCents: input.amountCents,
          currency,
          bindingState: input.bindingState ?? "COMMITTED",
          fingerprint: requestFingerprint,
          consumedAt: now.toISOString(),
          operationId: input.operationId,
        },
      ],
    };
    await persistWindow(tx, updated);
    await recordAudit(tx, {
      actorUserId: input.userId,
      action: "SYSTEM",
      entityId: updated.windowId,
      message: `Consumed controlled acceptance slot (${nextOrdersUsed}/${updated.maxOrders}).`,
      metadata: {
        windowId: updated.windowId,
        kind: input.kind,
        subjectId: input.subjectId,
        reference: input.reference,
        amountCents: input.amountCents,
        ordersUsed: nextOrdersUsed,
      },
    });
    return Object.freeze({
      windowId: updated.windowId,
      ordersUsed: updated.ordersUsed,
      status: nextStatus,
      replayed: false,
    });
  });
}

export async function bindControlledAcceptanceSubject(
  input: Readonly<{ windowId: string; fromSubjectId: string; toSubjectId: string; reference?: string }>,
  options: Readonly<{ db?: DbLike }> = {},
): Promise<boolean> {
  const db = options.db ?? prisma;
  return runLockedWindowMutation(db, async (tx, current) => {
    if (!current || current.windowId !== input.windowId) {
      throw new ControlledAcceptanceError("CONTROLLED_ACCEPTANCE_NOT_FOUND", "Controlled acceptance window disappeared during binding.", 409);
    }
    let changed = false;
    let matched = false;
    const consumedSubjects = current.consumedSubjects.map((entry) => {
      if (entry.subjectId === input.toSubjectId && entry.bindingState === "COMMITTED") {
        matched = true;
        return entry;
      }
      if (entry.subjectId === input.fromSubjectId || entry.slotKey === input.fromSubjectId) {
        matched = true;
        changed = true;
        return {
          ...entry,
          slotKey: entry.slotKey ?? input.fromSubjectId,
          subjectId: input.toSubjectId,
          reference: input.reference ?? entry.reference,
          bindingState: "COMMITTED" as const,
        };
      }
      return entry;
    });
    if (!matched) {
      throw new ControlledAcceptanceError("CONTROLLED_ACCEPTANCE_SUBJECT_NOT_FOUND", "Controlled acceptance reservation slot could not be bound.", 409);
    }
    if (changed) {
      await persistWindow(tx, { ...current, consumedSubjects });
    }
    return true;
  });
}

export async function releaseControlledAcceptanceSlot(
  input: Readonly<{ windowId: string; subjectId: string }>,
  options: Readonly<{ db?: DbLike; now?: Date }> = {},
): Promise<void> {
  const db = options.db ?? prisma;
  const now = options.now ?? new Date();
  await runLockedWindowMutation(db, async (tx, current) => {
    if (!current || current.windowId !== input.windowId) return;
    const target = current.consumedSubjects.find(
      (entry) => entry.subjectId === input.subjectId || entry.slotKey === input.subjectId,
    );
    if (!target) return;
    const consumedSubjects = current.consumedSubjects.filter((entry) => entry !== target);
    const nextOrdersUsed = Math.max(0, current.ordersUsed - 1);
    const expMs = Date.parse(current.expiresAt);
    const nextStatus: ControlledAcceptanceStatus =
      current.status === "REVOKED"
        ? "REVOKED"
        : !Number.isFinite(expMs) || now.getTime() > expMs
          ? "EXPIRED"
          : nextOrdersUsed < current.maxOrders
            ? "ACTIVE"
            : "EXHAUSTED";
    await persistWindow(tx, {
      ...current,
      status: nextStatus,
      ordersUsed: nextOrdersUsed,
      totalCommittedCents: Math.max(0, current.totalCommittedCents - target.amountCents),
      consumedSubjects,
    });
  });
}

export async function executeWithControlledAcceptanceCourierSlot<
  T extends { id: string; orderNumber: string },
>(
  input: Readonly<{
    userId: string;
    storeIds?: readonly string[];
    amountCents: number;
    slotKey: string;
    reference: string;
    operationId: string;
    verifyCommittedSubject?: () => Promise<{ id: string; orderNumber: string } | null>;
  }>,
  work: () => Promise<T>,
  options: Readonly<{ db?: DbLike; now?: Date; env?: EnvironmentRecord }> = {},
): Promise<T> {
  const slot = await consumeControlledAcceptanceSlot(
    {
      userId: input.userId,
      storeIds: input.storeIds,
      amountCents: input.amountCents,
      kind: "COURIER_ORDER",
      subjectId: input.slotKey,
      slotKey: input.slotKey,
      bindingState: "RESERVED",
      reference: input.reference,
      operationId: input.operationId,
    },
    options,
  );
  let committedOrder: { id: string; orderNumber: string } | null = null;
  try {
    const order = await work();
    committedOrder = { id: order.id, orderNumber: order.orderNumber };
    await bindControlledAcceptanceSubject(
      {
        windowId: slot.windowId,
        fromSubjectId: input.slotKey,
        toSubjectId: order.id,
        reference: order.orderNumber,
      },
      options,
    );
    return order;
  } catch (error) {
    const verifiedAfterError = committedOrder ?? (await input.verifyCommittedSubject?.().catch(() => null));
    if (verifiedAfterError) {
      // Order committed in DB: NEVER release quota; ensure durable subject binding instead.
      await bindControlledAcceptanceSubject(
        {
          windowId: slot.windowId,
          fromSubjectId: input.slotKey,
          toSubjectId: verifiedAfterError.id,
          reference: verifiedAfterError.orderNumber,
        },
        options,
      ).catch(() => {});
      throw error;
    }
    if (!slot.replayed) {
      await releaseControlledAcceptanceSlot(
        { windowId: slot.windowId, subjectId: input.slotKey },
        options,
      ).catch(() => {});
    }
    throw error;
  }
}

export async function isControlledAcceptancePaymentAuthorized(
  paymentId: string,
  userId: string,
  options: Readonly<{ db?: DbLike; now?: Date; env?: EnvironmentRecord }> = {},
): Promise<boolean> {
  const db = options.db ?? prisma;
  if (!paymentId || !userId || typeof db.payment?.findUnique !== "function") {
    return false;
  }
  const payment = (await db.payment.findUnique({
    where: { id: paymentId },
    select: {
      id: true,
      userId: true,
      orderId: true,
      marketplaceCheckoutId: true,
      amount: true,
      isQaAcceptance: true,
      order: { select: { id: true, customerId: true, storeId: true, priceEstimate: true, isQaAcceptance: true } },
      marketplaceCheckout: {
        select: {
          id: true,
          customerUserId: true,
          grandTotal: true,
          isQaAcceptance: true,
          storeGroups: { select: { storeId: true } },
        },
      },
    },
  }).catch(() => null)) as {
    id: string;
    userId: string | null;
    orderId: string | null;
    marketplaceCheckoutId: string | null;
    amount: unknown;
    isQaAcceptance: boolean;
    order: { id: string; customerId?: string; userId?: string; storeId: string | null; priceEstimate?: unknown; totalAmount?: unknown; isQaAcceptance: boolean } | null;
    marketplaceCheckout: {
      id: string;
      customerUserId: string | null;
      grandTotal: unknown;
      isQaAcceptance: boolean;
      storeGroups: Array<{ storeId: string }>;
    } | null;
  } | null;
  if (!payment || payment.isQaAcceptance) return false;
  if (payment.order?.isQaAcceptance || payment.marketplaceCheckout?.isQaAcceptance) return false;
  if (payment.userId && payment.userId !== userId) return false;

  const amountCents = toControlledAcceptanceCents(payment.amount);
  if (payment.marketplaceCheckoutId && payment.marketplaceCheckout) {
    if (payment.marketplaceCheckout.customerUserId !== userId) return false;
    const storeIds = payment.marketplaceCheckout.storeGroups.map((g) => g.storeId);
    const totalCents = toControlledAcceptanceCents(payment.marketplaceCheckout.grandTotal);
    const access = await evaluateControlledAcceptanceAccess(
      {
        userId,
        storeIds,
        amountCents: Math.max(amountCents, totalCents),
        subject: { kind: "MARKETPLACE_CHECKOUT", subjectId: payment.marketplaceCheckoutId },
      },
      options,
    );
    return access.eligible && access.alreadyConsumedSubject;
  }
  if (payment.orderId && payment.order) {
    const orderOwnerId = payment.order.customerId ?? payment.order.userId;
    if (orderOwnerId && orderOwnerId !== userId) return false;
    const grossOrderCents = Math.max(
      amountCents,
      toControlledAcceptanceCents(payment.order.priceEstimate ?? payment.order.totalAmount),
    );
    const storeIds = payment.order.storeId ? [payment.order.storeId] : undefined;
    const access = await evaluateControlledAcceptanceAccess(
      {
        userId,
        storeIds,
        amountCents: grossOrderCents,
        subject: { kind: "COURIER_ORDER", subjectId: payment.orderId },
      },
      options,
    );
    return access.eligible && access.alreadyConsumedSubject;
  }
  return false;
}
