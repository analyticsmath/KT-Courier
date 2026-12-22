import { beforeEach, describe, it, expect, vi } from "vitest";
const db = vi.hoisted(() => ({
  platformConversation: {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    upsert: vi.fn(),
    update: vi.fn(),
  },
  platformConversationMessage: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
  },
  platformConversationMember: { upsert: vi.fn(), findMany: vi.fn(), findUnique: vi.fn() },
  notificationEventIntent: { createMany: vi.fn() },
  user: { findUnique: vi.fn() },
  order: { findFirst: vi.fn() },
  $transaction: vi.fn(),
  $executeRaw: vi.fn(),
}));
const adminAlerts = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock("@/lib/notifications/admin-alert-dispatch.service", () => ({ recordAdminAlertIntentInTx: adminAlerts.record }));
const auth = vi.hoisted(() => ({ storeAccess: vi.fn(), permission: vi.fn() }));
vi.mock("@/lib/db/prisma", () => ({ prisma: db }));
vi.mock("@/lib/client-platform/store-access", () => ({
  storeAccess: auth.storeAccess,
}));
vi.mock("@/lib/auth/permissions", () => ({ hasPermission: auth.permission }));
import {
  listConversations,
  listDeliverySupportConversations,
  openConversation,
  conversationMessages,
  sendConversationMessage,
  ConversationSchema,
  MessageSchema,
} from "@/lib/client-platform/conversations.service";
const user = {
  id: "customer",
  name: "Customer",
  email: "customer@example.com",
  role: "CUSTOMER" as const,
  status: "ACTIVE" as const,
};
const orderId = "corder12345678901234567890",
  convId = "cconversation1234567890123";
beforeEach(() => {
  vi.resetAllMocks();
  db.$transaction.mockImplementation((fn: (tx: typeof db) => unknown) =>
    fn(db),
  );
  db.$executeRaw.mockResolvedValue(1);
  db.platformConversation.findMany.mockResolvedValue([]);
  db.platformConversation.findFirst.mockResolvedValue({
    id: convId,
    closedAt: null,
  });
  db.platformConversationMessage.findUnique.mockResolvedValue(null);
  db.platformConversationMessage.create.mockResolvedValue({ id: "message-1", createdAt: new Date() });
  db.platformConversationMember.upsert.mockResolvedValue({});
  db.platformConversationMember.findMany.mockResolvedValue([]);
  db.notificationEventIntent.createMany.mockResolvedValue({ count: 0 });
  db.platformConversation.update.mockResolvedValue({});
  auth.storeAccess.mockResolvedValue({
    store: { id: "business" },
    owner: false,
    permissions: ["chat"],
  });
});
describe("conversation authorization", () => {
  it("intersects a delivery reference with personal and store ownership before the list limit", async () => {
    await listConversations(user, "personal", orderId);
    expect(db.platformConversation.findMany.mock.calls[0][0].where).toMatchObject({
      AND: [{ OR: expect.any(Array) }, { kind: "DELIVERY", orderId }],
    });
    await listConversations(user, "STORE", orderId);
    expect(auth.storeAccess).toHaveBeenCalledWith(user.id, "chat");
    expect(db.platformConversation.findMany.mock.calls[1][0].where).toEqual({
      AND: [{ OR: [{ kind: "SUPPORT", storeId: "business" }, { kind: "DELIVERY", order: { storeId: "business" } }] }, { kind: "DELIVERY", orderId }],
    });
  });
  it("filters personal delivery chat by customer or current active driver", async () => {
    await listConversations(user, "personal");
    expect(
      db.platformConversation.findMany.mock.calls[0][0].where,
    ).toMatchObject({
      OR: [
        { kind: "SUPPORT", createdByUserId: user.id, storeId: null },
        {
          kind: "DELIVERY",
          order: {
            OR: [
              { customerId: user.id },
              { currentDriverProfile: { userId: user.id, status: "ACTIVE" } },
            ],
          },
        },
      ],
    });
  });
  it("scopes business chat to the authorized business and assigned chat module", async () => {
    await listConversations(user, "STORE");
    expect(auth.storeAccess).toHaveBeenCalledWith(user.id, "chat");
    expect(
      JSON.stringify(db.platformConversation.findMany.mock.calls[0][0].where),
    ).toContain('"storeId":"business"');
  });
  it("does not let a customer browse the admin support inbox", async () => {
    await expect(listConversations(user, "admin")).rejects.toMatchObject({
      status: 403,
    });
    expect(db.platformConversation.findMany).not.toHaveBeenCalled();
  });
  it("permits authorized admin support without exposing delivery chats", async () => {
    auth.permission.mockResolvedValue(true);
    await listConversations({ ...user, role: "ADMIN" }, "admin");
    expect(db.platformConversation.findMany.mock.calls[0][0].where).toEqual({
      kind: "SUPPORT",
    });
  });
  it("rejects a foreign conversation and a replaced driver's conversation", async () => {
    db.platformConversation.findFirst.mockResolvedValue(null);
    await expect(
      conversationMessages({ ...user, role: "DRIVER" }, convId, "personal"),
    ).rejects.toMatchObject({ status: 404 });
    expect(db.platformConversationMessage.findMany).not.toHaveBeenCalled();
    expect(
      JSON.stringify(db.platformConversation.findFirst.mock.calls[0][0]),
    ).toContain(
      '"currentDriverProfile":{"userId":"customer","status":"ACTIVE"}',
    );
  });
  it("requires current assignment before creating delivery chat", async () => {
    db.order.findFirst.mockResolvedValue({
      id: orderId,
      currentDriverProfile: null,
    });
    await expect(
      openConversation(user, {
        kind: "DELIVERY",
        subject: "Delivery chat",
        orderId,
        business: false,
      }),
    ).rejects.toMatchObject({ code: "DRIVER_NOT_ASSIGNED" });
  });
  it("does not create delivery chat for another customer's order", async () => {
    db.order.findFirst.mockResolvedValue(null);
    await expect(
      openConversation(user, {
        kind: "DELIVERY",
        subject: "Delivery chat",
        orderId,
        business: false,
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(db.platformConversation.upsert).not.toHaveBeenCalled();
  });
});
describe("persistent messages", () => {
  const input = {
    body: "Please call when you arrive.",
    operationId: "message-operation-1234",
  };
  it("records the actual actor and transactionally updates the thread", async () => {
    await expect(
      sendConversationMessage(user, convId, "personal", input),
    ).resolves.toEqual({ id: "message-1", replayed: false });
    expect(
      db.platformConversationMessage.create.mock.calls[0][0].data.senderUserId,
    ).toBe(user.id);
    expect(db.$executeRaw).toHaveBeenCalled();
  });
  it("replays matching operations once", async () => {
    db.platformConversationMessage.findUnique.mockResolvedValue({
      id: "existing",
      body: input.body,
    });
    await expect(
      sendConversationMessage(user, convId, "personal", input),
    ).resolves.toEqual({ id: "existing", replayed: true });
    expect(db.platformConversationMessage.create).not.toHaveBeenCalled();
  });
  it("rejects conflicting repeated operation IDs", async () => {
    db.platformConversationMessage.findUnique.mockResolvedValue({
      id: "existing",
      body: "Different message",
    });
    await expect(
      sendConversationMessage(user, convId, "personal", input),
    ).rejects.toMatchObject({ code: "MESSAGE_CONFLICT" });
  });
  it("prevents sending to a closed conversation", async () => {
    db.platformConversation.findFirst.mockResolvedValue({
      id: convId,
      closedAt: new Date(),
    });
    await expect(
      sendConversationMessage(user, convId, "personal", input),
    ).rejects.toMatchObject({ code: "CONVERSATION_CLOSED" });
  });
  it("bounds history to 50 and rejects cursor IDs from another thread", async () => {
    db.platformConversationMessage.findFirst.mockResolvedValue(null);
    await expect(
      conversationMessages(user, convId, "personal", "foreign"),
    ).rejects.toMatchObject({ code: "CHAT_CURSOR_INVALID" });
    db.platformConversationMessage.findMany.mockResolvedValue(
      Array.from({ length: 51 }, (_, i) => ({
        id: `m${i}`,
        body: "Message",
        createdAt: new Date(),
        senderUserId: user.id,
        sender: { name: "Customer", role: "CUSTOMER" },
      })),
    );
    const result = await conversationMessages(user, convId, "personal");
    expect(result.messages).toHaveLength(50);
    expect(result.hasMore).toBe(true);
    expect(db.platformConversationMessage.findMany.mock.calls[0][0].take).toBe(
      51,
    );
  });
  it("validates text length, delivery association and request fields", () => {
    expect(
      MessageSchema.safeParse({ ...input, body: "x".repeat(4001) }).success,
    ).toBe(false);
    expect(
      ConversationSchema.safeParse({
        kind: "DELIVERY",
        subject: "Delivery chat",
      }).success,
    ).toBe(false);
    expect(
      MessageSchema.safeParse({ ...input, senderUserId: "owner" }).success,
    ).toBe(false);
  });
});

describe("selected business conversation", () => {
  it("uses the exact selected store for list, history, and permission denial", async () => {
    await listConversations(user, "STORE", orderId, "business");
    expect(auth.storeAccess).toHaveBeenCalledWith(user.id, "chat", "business");
    db.platformConversationMessage.findMany.mockResolvedValue([]);
    await conversationMessages(user, convId, "STORE", undefined, undefined, "business");
    expect(db.platformConversation.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { AND: [{ id: convId }, { OR: [{ kind: "SUPPORT", storeId: "business" }, { kind: "DELIVERY", order: { storeId: "business" } }] }] },
    }));
    auth.storeAccess.mockRejectedValue(Object.assign(new Error("Denied"), { code: "STORE_ACCESS_DENIED" }));
    await expect(listConversations(user, "STORE", orderId, "foreign")).rejects.toMatchObject({ code: "STORE_ACCESS_DENIED" });
    await expect(listConversations(user, "personal", orderId, "business")).rejects.toMatchObject({ code: "CHAT_FORBIDDEN" });
  });
  it("rejects a store selection on personal support", () => {
    expect(ConversationSchema.safeParse({ kind: "SUPPORT", subject: "Support request", business: false, storeId: "business" }).success).toBe(false);
  });
});

describe("private order support", () => {
  const input = { kind: "SUPPORT" as const, subject: "Delivery support", orderId, business: false };
  it("opens an owned order-specific support thread before driver assignment and reuses it", async () => {
    db.order.findFirst.mockResolvedValue({ id: orderId, orderNumber: "KT-ORDER" });
    db.platformConversation.upsert.mockResolvedValue({ id: convId });
    await openConversation(user, input);
    expect(db.order.findFirst).toHaveBeenCalledWith({ where: { id: orderId, customerId: user.id }, select: { id: true, orderNumber: true } });
    expect(db.platformConversation.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { orderId_kind: { orderId, kind: "SUPPORT" } },
      create: expect.objectContaining({ subject: "Delivery support · KT-ORDER", createdByUserId: user.id, orderId, kind: "SUPPORT" }),
      update: {},
    }));
    expect(db.platformConversation.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { AND: [{ id: convId }, { OR: expect.arrayContaining([{ kind: "SUPPORT", createdByUserId: user.id, storeId: null }]) }] } }));
  });
  it("rejects foreign orders, driver access and store scope", async () => {
    db.order.findFirst.mockResolvedValue(null);
    await expect(openConversation(user, input)).rejects.toMatchObject({ code: "ORDER_NOT_FOUND" });
    await expect(openConversation({ ...user, role: "DRIVER" }, input)).rejects.toMatchObject({ code: "CHAT_FORBIDDEN" });
    expect(ConversationSchema.safeParse({ ...input, business: true }).success).toBe(false);
    expect(db.platformConversation.upsert).not.toHaveBeenCalled();
  });
  it("scopes delivery-specific support records to the owning customer only", async () => {
    await listDeliverySupportConversations(user, orderId);
    expect(db.platformConversation.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { kind: "SUPPORT", orderId, createdByUserId: user.id, storeId: null, order: { customerId: user.id } } }));
  });
  it("lets a promoter ask private support without allowing unrelated delivery or business chat", async () => {
    const promoter = { ...user, role: "PROMOTER" as const };
    db.platformConversation.create.mockResolvedValue({ id: convId });
    await openConversation(promoter, { kind: "SUPPORT", subject: "Programme question", business: false });
    expect(db.platformConversation.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ kind: "SUPPORT", createdByUserId: user.id, storeId: null }) }));
    await expect(openConversation(promoter, input)).rejects.toMatchObject({ code: "CHAT_FORBIDDEN" });
    await expect(openConversation(promoter, { kind: "DELIVERY", subject: "Delivery chat", orderId, business: false })).rejects.toMatchObject({ code: "CHAT_FORBIDDEN" });
  });
  it("alerts administrators about a new private support message even before any staff member joins", async () => {
    db.platformConversation.findFirst.mockResolvedValue({ id: convId, kind: "SUPPORT", closedAt: null });
    db.user.findUnique.mockResolvedValue({ isQaAcceptance: false });
    await sendConversationMessage(user, convId, "personal", { body: "Private customer information", operationId: "private-support-message" });
    expect(adminAlerts.record).toHaveBeenCalledWith(db, { eventType: "NEW_SUPPORT_MESSAGE", aggregateReference: "message-1", title: "New support message", summary: "A new private support message is available. Sign in to the support inbox to review it." });
    expect(JSON.stringify(adminAlerts.record.mock.calls[0][1])).not.toContain("Private customer information");
    db.platformConversationMessage.findUnique.mockResolvedValue({ id: "message-1", body: "Private customer information" });
    await sendConversationMessage(user, convId, "personal", { body: "Private customer information", operationId: "private-support-message" });
    expect(adminAlerts.record).toHaveBeenCalledTimes(1);
    expect(db.platformConversationMember.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ user: { status: "ACTIVE", role: { notIn: ["ADMIN", "SUPER_ADMIN"] } } }) }));
  });
  it("does not raise real operational support alerts for isolated QA actors", async () => {
    db.platformConversation.findFirst.mockResolvedValue({ id: convId, kind: "SUPPORT", closedAt: null });
    db.user.findUnique.mockResolvedValue({ isQaAcceptance: true });
    await sendConversationMessage(user, convId, "personal", { body: "QA support", operationId: "private-support-qa-message" });
    expect(adminAlerts.record).not.toHaveBeenCalled();
  });
});
