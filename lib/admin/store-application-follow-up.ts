import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";

const ENTITY = "StoreApplicationFollowUp";
export const STORE_CONTACT_STATUSES = ["NOT_CONTACTED", "CONTACTED", "AWAITING_OWNER", "FOLLOW_UP_REQUIRED", "READY_FOR_REVIEW"] as const;
const statuses = z.enum(STORE_CONTACT_STATUSES);
const channels = z.enum(["EMAIL", "PHONE", "DASHBOARD", "OTHER"]);
const base = { expectedEventId: z.string().min(1).max(100).nullable() };
export const StoreApplicationFollowUpSchema = z.object({ onboardingFollowUp: z.discriminatedUnion("action", [
  z.object({ ...base, action: z.literal("CLAIM") }).strict(),
  z.object({ ...base, action: z.literal("RELEASE") }).strict(),
  z.object({ ...base, action: z.literal("CONTACT"), status: statuses, channel: channels, note: z.string().trim().min(3).max(500) }).strict(),
]) }).strict();
type Command = z.infer<typeof StoreApplicationFollowUpSchema>["onboardingFollowUp"];
const stateSchema = z.object({ assignedToUserId: z.string().nullable(), contactStatus: statuses, channel: channels.nullable(), _note: z.string().nullable() });
type State = Omit<z.infer<typeof stateSchema>, "_note"> & { note: string | null };
const emptyState: State = { assignedToUserId: null, contactStatus: "NOT_CONTACTED", channel: null, note: null };
export class StoreApplicationFollowUpError extends Error {
  constructor(readonly code: "STORE_MISSING" | "FOLLOW_UP_CHANGED" | "FOLLOW_UP_ASSIGNED" | "FOLLOW_UP_HISTORY_INVALID", message: string) { super(message); }
}
function readState(metadata: unknown): State {
  const parsed = stateSchema.safeParse(metadata);
  if (!parsed.success) throw new StoreApplicationFollowUpError("FOLLOW_UP_HISTORY_INVALID", "The follow-up history needs administrator review.");
  const { _note, ...state } = parsed.data;
  return { ...state, note: _note };
}
const query = (storeId: string) => ({ where: { entityType: ENTITY, entityId: storeId }, orderBy: [{ createdAt: "desc" as const }, { id: "desc" as const }] });
/** The append-only administrative follow-up history is the single authority for operational follow-up.
 * This does not approve a store, alter pickup evidence, or authorize checkout. */
export async function readStoreApplicationFollowUp(storeId: string) {
  const events = await prisma.adminActivityLog.findMany({ ...query(storeId), take: 20, select: { id: true, createdAt: true, metadata: true, message: true, actorUser: { select: { name: true } } } });
  const state = events.length ? readState(events[0].metadata) : emptyState;
  const assignee = state.assignedToUserId ? await prisma.user.findUnique({ where: { id: state.assignedToUserId }, select: { name: true, status: true } }) : null;
  return { ...state, assignedToName: assignee?.name || (state.assignedToUserId ? "Assigned administrator" : null), assigneeActive: assignee?.status === "ACTIVE", lastEventId: events[0]?.id ?? null,
    history: events.map(event => ({ id: event.id, createdAt: event.createdAt.toISOString(), actorName: event.actorUser?.name ?? "Administrator", action: event.message, ...readState(event.metadata) })) };
}
export type StoreApplicationFollowUp = Awaited<ReturnType<typeof readStoreApplicationFollowUp>>;

export async function saveStoreApplicationFollowUp(storeId: string, actor: { id: string; role: string }, command: Command) {
  return prisma.$transaction(async tx => {
    const lock = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT "id" FROM "Store" WHERE "id" = ${storeId} FOR UPDATE`);
    if (!lock.length) throw new StoreApplicationFollowUpError("STORE_MISSING", "Store not found.");
    const prior = await tx.adminActivityLog.findFirst(query(storeId));
    if ((prior?.id ?? null) !== command.expectedEventId) throw new StoreApplicationFollowUpError("FOLLOW_UP_CHANGED", "Another administrator updated this follow-up. Reload the current history.");
    const current = prior ? readState(prior.metadata) : emptyState;
    let next: State = { ...current };
    if (command.action === "CLAIM" || command.action === "RELEASE") {
      if (current.assignedToUserId && current.assignedToUserId !== actor.id && actor.role !== "SUPER_ADMIN") {
        throw new StoreApplicationFollowUpError("FOLLOW_UP_ASSIGNED", "Another administrator owns this follow-up. Ask them or a Super Admin to release it.");
      }
      next = { ...current, assignedToUserId: command.action === "CLAIM" ? actor.id : null, channel: null, note: null };
    } else {
      next = { ...current, contactStatus: command.status, channel: command.channel, note: command.note };
    }
    const createdAt = new Date(Math.max(Date.now(), (prior?.createdAt.getTime() ?? 0) + 1));
    const { note, ...snapshot } = next;
    // General administrative activity DTOs strip underscore-prefixed metadata.
    // The note is displayed only in the store dossier under store-read access.
    const event = await tx.adminActivityLog.create({ data: { actorUserId: actor.id, action: "UPDATE", entityType: ENTITY, entityId: storeId, message: command.action === "CLAIM" ? "Follow-up assigned" : command.action === "RELEASE" ? "Follow-up released" : "Owner contact recorded", metadata: { ...snapshot, _note: note }, createdAt }, select: { id: true } });
    return { lastEventId: event.id };
  });
}


/** Only one current follow-up row per store in the protected paginated queue. */
export async function readStoreApplicationFollowUpSummaries(storeIds: readonly string[], db: Prisma.TransactionClient = prisma) {
  if (!storeIds.length) return new Map<string, { assigned: boolean; contactStatus: State["contactStatus"] }>();
  const rows = await db.$queryRaw<{ entityId: string; metadata: unknown }[]>(Prisma.sql`
    SELECT DISTINCT ON ("entityId") "entityId", "metadata" FROM "AdminActivityLog"
    WHERE "entityType" = ${ENTITY} AND "entityId" IN (${Prisma.join(storeIds)})
    ORDER BY "entityId", "createdAt" DESC, "id" DESC
  `);
  return new Map(rows.map(row => {
    const state = readState(row.metadata);
    return [row.entityId, { assigned: Boolean(state.assignedToUserId), contactStatus: state.contactStatus }] as const;
  }));
}
