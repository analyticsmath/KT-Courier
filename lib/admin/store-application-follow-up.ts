import { recordAdminAlertIntentInTx } from "@/lib/notifications/admin-alert-dispatch.service";
import { hasCompleteStoreBusinessContact } from "@/lib/storefront/store-business-contact";
import { parseStoreOperatingHours } from "@/lib/qa-acceptance/operating-hours";
import { completeStorePickupAddress, selectStorePickupCandidate } from "@/lib/marketplace-checkout/store-pickup-selection";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";

const ENTITY = "StoreApplicationFollowUp";
export const STORE_CONTACT_STATUSES = ["NOT_CONTACTED", "CONTACTED", "AWAITING_OWNER", "FOLLOW_UP_REQUIRED", "READY_FOR_REVIEW"] as const;
const statuses = z.enum(STORE_CONTACT_STATUSES);
const channels = z.enum(["EMAIL", "PHONE", "DASHBOARD", "OTHER"]);
const requestedItem = z.enum(["CONTACT", "HOURS", "PICKUP"]);
const correctionList = z.array(requestedItem).min(1).max(3)
  .refine(items => new Set(items).size === items.length);
export const OwnerReviewRequestSchema = z.object({
  submitStoreProfile: z.object({ expectedEventId: z.string().min(1).max(100).nullable() }).strict(),
}).strict();
// Calendar date in Johannesburg. Omission preserves older clients' schedules,
// while an explicit null lets a reviewer clear the next contact.
const nextContactDate = z.iso.date().nullable().optional();
const base = { expectedEventId: z.string().min(1).max(100).nullable() };
export const StoreApplicationFollowUpSchema = z.object({ onboardingFollowUp: z.union([
  z.object({ ...base, action: z.literal("CLAIM") }).strict(),
  z.object({ ...base, action: z.literal("RELEASE") }).strict(),
  z.object({ ...base, action: z.literal("CONTACT"), status: statuses, channel: channels, nextContactDate, note: z.string().trim().min(3).max(500) }).strict(),
  z.object({ ...base, action: z.literal("REQUEST_CORRECTION"), items: correctionList, nextContactDate }).strict(),
  z.object({ ...base, action: z.literal("REQUEST_CORRECTION"), item: requestedItem, nextContactDate }).strict(),
]) }).strict();
type Command = z.infer<typeof StoreApplicationFollowUpSchema>["onboardingFollowUp"];
const stateSchema = z.object({ assignedToUserId: z.string().nullable(), contactStatus: statuses, channel: channels.nullable(), _note: z.string().nullable(), requestedItem: requestedItem.optional(), requestedItems: correctionList.optional(), submittedAt: z.iso.datetime().optional(), nextContactDate: z.iso.date().optional() });
type State = Omit<z.infer<typeof stateSchema>, "_note"> & { note: string | null };
const emptyState: State = { assignedToUserId: null, contactStatus: "NOT_CONTACTED", channel: null, note: null };
export class StoreApplicationFollowUpError extends Error {
  constructor(readonly code: "STORE_MISSING" | "FOLLOW_UP_CHANGED" | "FOLLOW_UP_ASSIGNED" | "FOLLOW_UP_HISTORY_INVALID" | "PROFILE_INCOMPLETE" | "OWNER_REQUIRED", message: string) { super(message); }
}
function readState(metadata: unknown): State {
  const parsed = stateSchema.safeParse(metadata);
  if (!parsed.success) throw new StoreApplicationFollowUpError("FOLLOW_UP_HISTORY_INVALID", "The follow-up history needs administrator review.");
  const { _note, ...state } = parsed.data;
  // Older events carry one task and may retain a previous submission date.
  // A pending correction always supersedes that submission.
  const items = state.requestedItems ?? (state.requestedItem ? [state.requestedItem] : []);
  if (items.length) {
    state.requestedItem = items[0];
    state.requestedItems = items;
    delete state.submittedAt;
  }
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
    const lock = await tx.$queryRaw<{ id: string; status: string; ownerUserId: string | null }[]>(Prisma.sql`SELECT "id", "status", "ownerUserId" FROM "Store" WHERE "id" = ${storeId} FOR UPDATE`);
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
    } else if (command.action === "REQUEST_CORRECTION") {
      if (!lock[0].ownerUserId || !["PENDING", "ACTIVE"].includes(lock[0].status)) {
        throw new StoreApplicationFollowUpError("OWNER_REQUIRED", "Corrections need a pending or active store with a linked owner.");
      }
      // The checklist replaces the selection. Older single-field clients
      // can add a task without inadvertently clearing the others.
      const items = "items" in command ? command.items : [...new Set([...(current.requestedItems ?? []), command.item])];
      next = { ...current, contactStatus: "AWAITING_OWNER", channel: "DASHBOARD",
        requestedItem: items[0], requestedItems: items, note: null };
      delete next.submittedAt;
    } else {
      next = { ...current, contactStatus: command.status, channel: command.channel, note: command.note };
      if (current.requestedItem && command.status === "READY_FOR_REVIEW") {
        throw new StoreApplicationFollowUpError("FOLLOW_UP_CHANGED", "The owner must return the profile before it is ready for review.");
      }
    }
    if ("nextContactDate" in command && command.nextContactDate !== undefined) {
      if (command.nextContactDate === null) delete next.nextContactDate;
      else next.nextContactDate = command.nextContactDate;
    }
    const createdAt = new Date(Math.max(Date.now(), (prior?.createdAt.getTime() ?? 0) + 1));
    const { note, ...snapshot } = next;
    // General administrative activity DTOs strip underscore-prefixed metadata.
    // The note is displayed only in the store dossier under store-read access.
    const event = await tx.adminActivityLog.create({ data: { actorUserId: actor.id, action: "UPDATE", entityType: ENTITY, entityId: storeId, message: command.action === "CLAIM" ? "Follow-up assigned" : command.action === "RELEASE" ? "Follow-up released" : command.action === "REQUEST_CORRECTION" ? "Profile correction requested" : "Owner contact recorded", metadata: { ...snapshot, _note: note }, createdAt }, select: { id: true } });
    return { lastEventId: event.id };
  });
}


/** Only one current follow-up row per store in the protected paginated queue. */
export async function readStoreApplicationFollowUpSummaries(storeIds: readonly string[], db: Prisma.TransactionClient = prisma) {
  if (!storeIds.length) return new Map<string, { assigned: boolean; contactStatus: State["contactStatus"]; nextContactDate?: string; submittedAt?: string; requestedItem?: State["requestedItem"] }>();
  const rows = await db.$queryRaw<{ entityId: string; metadata: unknown }[]>(Prisma.sql`
    SELECT DISTINCT ON ("entityId") "entityId", "metadata" FROM "AdminActivityLog"
    WHERE "entityType" = ${ENTITY} AND "entityId" IN (${Prisma.join(storeIds)})
    ORDER BY "entityId", "createdAt" DESC, "id" DESC
  `);
  return new Map(rows.map(row => {
    const state = readState(row.metadata);
    return [row.entityId, { assigned: Boolean(state.assignedToUserId), contactStatus: state.contactStatus, nextContactDate: state.nextContactDate, submittedAt: state.submittedAt, requestedItem: state.requestedItem }] as const;
  }));
}

const reviewFields = {
  id: true, name: true, status: true, contactName: true, contactEmail: true, contactPhone: true,
  operatingHours: true, defaultPickupAddress: true, savedAddresses: { where: { type: "PICKUP" } },
  ownerUser: { select: { status: true, emailVerifiedAt: true } },
} satisfies Prisma.StoreSelect;

const reviewSteps = {
  EMAIL: "verify your login email",
  CONTACT: "save a contact person, business email and phone",
  HOURS: "save your trading and collection hours",
  PICKUP: "confirm the pickup street, suburb, city, province, postal code and map pin",
};

function missingProfileItems(store: Prisma.StoreGetPayload<{ select: typeof reviewFields }>) {
  const missing: (keyof typeof reviewSteps)[] = [];
  if (!store.ownerUser?.emailVerifiedAt) missing.push("EMAIL");
  if (!hasCompleteStoreBusinessContact(store)) missing.push("CONTACT");
  if (!parseStoreOperatingHours(store.operatingHours)) missing.push("HOURS");
  const pickup = selectStorePickupCandidate(store.id, store.defaultPickupAddress, store.savedAddresses);
  if (!completeStorePickupAddress(pickup)) missing.push("PICKUP");
  return missing;
}

// Only these predefined tasks and the owner's submission timestamp cross the
// dashboard boundary. Contact notes and reviewer identity remain private.
export async function readOwnerReviewRequest(storeId: string, userId: string) {
  const store = await prisma.store.findFirst({
    where: { id: storeId, ownerUserId: userId, status: { in: ["PENDING", "ACTIVE"] } },
    select: reviewFields,
  });
  if (!store) return null;
  const prior = await prisma.adminActivityLog.findFirst({ ...query(storeId), select: { id: true, metadata: true } });
  const state = prior ? readState(prior.metadata) : emptyState;
  if (store.status !== "PENDING" && !state.requestedItem) return null;
  return {
    missing: missingProfileItems(store),
    expectedEventId: prior?.id ?? null,
    requestedItems: state.requestedItems ?? [],
    submittedAt: state.submittedAt ?? null,
  };
}

export async function submitStoreProfileForReview(storeId: string, userId: string, expectedEventId: string | null) {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Store" WHERE "id" = ${storeId} FOR UPDATE`);
    const store = await tx.store.findFirst({
      where: { id: storeId, ownerUserId: userId, status: { in: ["PENDING", "ACTIVE"] } },
      select: reviewFields,
    });
    if (!store || store.ownerUser?.status !== "ACTIVE") {
      throw new StoreApplicationFollowUpError("OWNER_REQUIRED", "Only the active owner can submit this store.");
    }
    const previous = await tx.adminActivityLog.findFirst(query(storeId));
    const state = previous ? readState(previous.metadata) : emptyState;
    if ((previous?.id ?? null) !== expectedEventId ||
        (!state.requestedItem && (store.status !== "PENDING" || state.submittedAt))) {
      throw new StoreApplicationFollowUpError("FOLLOW_UP_CHANGED", "The review has changed. Reload the store to see its current status.");
    }

    const missing = missingProfileItems(store).map(item => reviewSteps[item]);
    if (missing.length) {
      throw new StoreApplicationFollowUpError("PROFILE_INCOMPLETE", "Before submitting, please " + missing.join(", then ") + ".");
    }

    const createdAt = new Date(Math.max(Date.now(), (previous?.createdAt.getTime() ?? 0) + 1));
    const submittedAt = createdAt.toISOString();
    const event = await tx.adminActivityLog.create({
      data: {
        actorUserId: userId, action: "UPDATE", entityType: ENTITY, entityId: storeId, createdAt,
        message: state.requestedItem ? "Owner returned profile for review" : "Owner submitted business profile",
        metadata: { assignedToUserId: state.assignedToUserId, contactStatus: "READY_FOR_REVIEW", channel: "DASHBOARD", _note: null, submittedAt },
      },
      select: { id: true },
    });
    await recordAdminAlertIntentInTx(tx, {
      eventType: "NEW_STORE_APPLICATION", aggregateReference: `profile-review:${event.id}`,
      title: "Store profile ready for review",
      summary: `${store.name} submitted contact details, trading hours and a collection address for review.`,
      adminPath: `/admin/stores/${store.id}`, metadata: { storeId: store.id },
    });
    return { submittedAt };
  });
}
