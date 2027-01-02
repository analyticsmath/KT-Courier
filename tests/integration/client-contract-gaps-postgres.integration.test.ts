import { createHash, randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Prisma } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/db/prisma";
import { requireDisposableStoreSettlementDatabase } from "@/scripts/disposable-store-settlement-guard";
import { ensureLedgerAccount, ensureWalletForOwner } from "@/lib/services/wallet-account.service";
import { postLedgerJournal } from "@/lib/services/ledger-posting.service";
import {
  activateRetentionPolicy,
  createRetentionPolicyVersion,
  executeAccountAnonymisation,
  executeRetentionTarget,
  reviewRetentionPolicyVersion,
} from "@/lib/retention/privacy-retention.service";
import { expenseCsv, storeExpenses } from "@/lib/client-platform/expenses.service";
import { getStoreOperationsSnapshot } from "@/lib/services/admin-store-operations.service";
import { setStoreFeatured, setStoreRecommendation } from "@/lib/services/admin-stores.service";
import { PromoterProgrammeConfigService } from "@/lib/promoters/programme-config.service";
import { submitStoreReview, listMyStoreReviewOpportunities, listStoreSellerReviews, replyStoreReview } from "@/lib/client-platform/store-reviews.service";
import { updateStoreProfile, getStoreProfile } from "@/lib/services/profiles.service";
import { storeEditVersion, StoreEditConflict } from "@/lib/storefront/store-edit-version";
import { listStores, getStoreDetail, setStoreStatus, adminUpdateStore } from "@/lib/services/admin-stores.service";
import { submitProductReview } from "@/lib/client-platform/product-reviews.service";
import { AdvertisingProductionLockedError } from "@/lib/advertising/production-lock";

import { readOwnerReviewRequest, submitStoreProfileForReview, readStoreApplicationFollowUp, readStoreApplicationFollowUpSummaries, saveStoreApplicationFollowUp } from "@/lib/admin/store-application-follow-up";
import { hasCompleteStoreBusinessContact } from "@/lib/storefront/store-business-contact";
import { readStoreReadinessCensus } from "@/lib/admin/store-readiness-census";
import { activePublicStoreDocumentSql, storeBusinessContactConfiguredSql, storeOperatingHoursConfiguredSql } from "@/lib/storefront/sql-store-publication";
import { DEFAULT_STORE_OPERATING_HOURS, parseStoreOperatingHours } from "@/lib/qa-acceptance/operating-hours";

const tag = randomUUID().slice(0, 8);
const marker = `gaps-${tag}`;
const localRoot = path.join(os.tmpdir(), `kt-gaps-private-media-${tag}`);

describe("Section 4 functional gaps verified against isolated PostgreSQL", () => {
  beforeAll(() => {
    requireDisposableStoreSettlementDatabase();
    process.env.PRIVATE_MEDIA_STORAGE = "local";
    process.env.PRIVATE_MEDIA_LOCAL_DIR = localRoot;
  });

  afterAll(async () => {
    await rm(localRoot, { recursive: true, force: true });
    await prisma.$disconnect();
  });

  it("reconciles the complete store census with the canonical public query on PostgreSQL", async () => {
    const census = await readStoreReadinessCensus({ filter: "ALL", page: 1, pageSize: 25 });
    const total = await prisma.store.count();
    const qa = await prisma.store.count({ where: { isQaAcceptance: true } });
    const [{ count }] = await prisma.$queryRaw<{ count: number }[]>`SELECT COUNT(*)::int AS count FROM "StorefrontStoreDocument" WHERE "publicStatus" = 'ACTIVE' AND "publishedOfferCount" > 0 AND ${activePublicStoreDocumentSql}`;
    expect(census.counts.total).toBe(total);
    expect(census.counts.qa).toBe(qa);
    expect(census.counts.public).toBe(count);
    expect(census.total).toBe(total);
    expect(census.rows.length).toBe(Math.min(total, 25));
  });

  it("keeps contact changes and approval evidence in the chosen business workspace", async () => {
    const owner = await prisma.user.create({ data: {
      name: "Account owner", role: "STORE", email: marker + "-multiple@example.test", status: "ACTIVE", emailVerifiedAt: new Date(),
      storeProfile: { create: { storeName: "First", businessEmail: "first@example.test" } },
    } });
    const first = await prisma.store.create({ data: { name: "First", ownerUserId: owner.id, slug: marker + "-first", status: "PENDING" } });
    try {
      expect((await getStoreProfile(owner.id, first.id))?.storeProfile?.storeName).toBe("First");
      await adminUpdateStore(first.id, { contactEmail: "first@example.test" });
      await adminUpdateStore(first.id, { contactEmail: "" });
      await expect(setStoreStatus(first.id, "ACTIVE")).rejects.toMatchObject({ blockers: ["BUSINESS_CONTACT_MISSING"] });
      await adminUpdateStore(first.id, { contactEmail: "first@example.test" });
      const second = await prisma.store.create({ data: { name: "Second", ownerUserId: owner.id, slug: marker + "-second", status: "PENDING" } });
      expect((await getStoreDetail(second.id))?.ownerUser?.storeProfile).toBeNull();
      expect((await getStoreProfile(owner.id, second.id))?.storeProfile).toBeNull();
      await expect(setStoreStatus(second.id, "ACTIVE")).rejects.toMatchObject({ blockers: ["BUSINESS_CONTACT_MISSING"] });
      const updated = await updateStoreProfile(owner.id, { contactPerson: "Shop manager", businessPhone: "0115550123" }, second.id);
      expect(updated.store).toMatchObject({ id: second.id, contactName: "Shop manager" });
      expect((await setStoreStatus(second.id, "ACTIVE")).status).toBe("ACTIVE");
      const profileVersion = storeEditVersion(updated.store!, "profile");
      const contactVersion = storeEditVersion(updated.store!, "contacts");
      const hoursVersion = storeEditVersion(updated.store!, "hours");
      await adminUpdateStore(second.id, { expectedContactVersion: contactVersion, contactName: "Corrected name" });
      await expect(updateStoreProfile(owner.id, { expectedProfileVersion: profileVersion, contactPerson: "Old name" }, second.id))
        .rejects.toBeInstanceOf(StoreEditConflict);
      await expect(adminUpdateStore(second.id, { expectedContactVersion: contactVersion, contactName: "Other reviewer" }))
        .rejects.toBeInstanceOf(StoreEditConflict);
      const withHours = await adminUpdateStore(second.id, { expectedHoursVersion: hoursVersion, operatingHours: DEFAULT_STORE_OPERATING_HOURS });
      expect(withHours.contactName).toBe("Corrected name");
      await expect(adminUpdateStore(second.id, { expectedHoursVersion: hoursVersion, operatingHours: DEFAULT_STORE_OPERATING_HOURS }))
        .rejects.toBeInstanceOf(StoreEditConflict);
      const fresh = await updateStoreProfile(owner.id, {
        expectedProfileVersion: storeEditVersion(withHours, "profile"), businessEmail: "second@example.test",
      }, second.id);
      expect(fresh.store).toMatchObject({ contactName: "Corrected name", contactEmail: "second@example.test" });
      expect(await prisma.user.findUniqueOrThrow({ where: { id: owner.id }, include: { storeProfile: true } }))
        .toMatchObject({ name: "Account owner", storeProfile: { contactPerson: null, businessPhone: null, businessEmail: "first@example.test" } });
      expect((await getStoreProfile(owner.id, first.id))?.store?.contactPhone).toBeNull();
    } finally {
      await prisma.adminActivityLog.deleteMany({ where: { actorUserId: owner.id } });
      await prisma.storefrontStoreDocument.deleteMany({ where: { store: { ownerUserId: owner.id } } });
      await prisma.store.deleteMany({ where: { ownerUserId: owner.id } });
      await prisma.user.delete({ where: { id: owner.id } });
    }
  });

  it("serializes real store application claims and preserves a contact history without granting activation", async () => {
    const owner = await prisma.user.create({ data: { email: `${marker}-followup-owner@example.test`, role: "STORE", status: "ACTIVE" } });
    const first = await prisma.user.create({ data: { email: `${marker}-followup-admin-a@example.test`, role: "ADMIN", status: "ACTIVE", name: "Reviewer A" } });
    const second = await prisma.user.create({ data: { email: `${marker}-followup-admin-b@example.test`, role: "ADMIN", status: "ACTIVE", name: "Reviewer B" } });
    const store = await prisma.store.create({ data: { name: "Follow-up store", slug: `followup-${tag}`, ownerUserId: owner.id, status: "PENDING" } });
    try {
      const drafts = () => listStores({ search: store.slug, draft: true, page: 1, pageSize: 1 });
      const submitted = () => listStores({ search: store.slug, submitted: true, page: 1, pageSize: 1 });
      expect(await submitted()).toEqual({ total: 0, data: [] });
      expect(await drafts()).toMatchObject({ total: 1, data: [{ id: store.id }] });
      const claims = await Promise.allSettled([first, second].map(actor => saveStoreApplicationFollowUp(store.id, actor, { action: "CLAIM", expectedEventId: null })));
      expect(claims.filter(result => result.status === "fulfilled")).toHaveLength(1);
      expect(claims.filter(result => result.status === "rejected")).toHaveLength(1);
      const initial = await readStoreApplicationFollowUp(store.id);
      const current = await saveStoreApplicationFollowUp(store.id, first, { action: "CONTACT", expectedEventId: initial.lastEventId, status: "AWAITING_OWNER", channel: "EMAIL", note: "Awaiting verified collection address" });
      const saved = await readStoreApplicationFollowUp(store.id);
      expect(saved).toMatchObject({ lastEventId: current.lastEventId, assignedToUserId: initial.assignedToUserId, contactStatus: "AWAITING_OWNER" });
      expect(saved.history).toHaveLength(2);
      expect((await readStoreApplicationFollowUpSummaries([store.id])).get(store.id)).toEqual({ assigned: true, contactStatus: "AWAITING_OWNER" });
      const correction = await saveStoreApplicationFollowUp(store.id, first, {
        action: "REQUEST_CORRECTION", item: "PICKUP", expectedEventId: current.lastEventId, nextContactDate: "2027-01-12",
      });
      expect((await readStoreApplicationFollowUpSummaries([store.id])).get(store.id)?.nextContactDate).toBe("2027-01-12");
      expect(await readOwnerReviewRequest(store.id, owner.id)).toEqual({
        missing: ["EMAIL", "CONTACT", "HOURS", "PICKUP"], expectedEventId: correction.lastEventId, requestedItems: ["PICKUP"], submittedAt: null,
      });
      expect(await readOwnerReviewRequest(store.id, second.id)).toBeNull();
      const submit = (userId: string) => submitStoreProfileForReview(store.id, userId, correction.lastEventId);
      await expect(submit(second.id)).rejects.toMatchObject({ code: "OWNER_REQUIRED" });
      await expect(submit(owner.id)).rejects.toMatchObject({ code: "PROFILE_INCOMPLETE" });
      await prisma.user.update({ where: { id: owner.id }, data: { emailVerifiedAt: new Date() } });
      await prisma.store.update({ where: { id: store.id }, data: {
        contactName: "Store contact", contactEmail: owner.email, contactPhone: "0115550123",
        operatingHours: DEFAULT_STORE_OPERATING_HOURS,
      } });
      expect((await readOwnerReviewRequest(store.id, owner.id))?.missing).toEqual(["PICKUP"]);
      await expect(submit(owner.id)).rejects.toThrow("map pin");
      await prisma.address.create({ data: {
        type: "PICKUP", storeId: store.id, line1: "12 Test Road", suburb: "Marshalltown",
        city: "Johannesburg", province: "Gauteng", postalCode: "2001", latitude: -26.2, longitude: 28.04,
      } });
      const sent = await Promise.allSettled([submit(owner.id), submit(owner.id)]);
      expect(sent.filter(result => result.status === "fulfilled")).toHaveLength(1);
      expect(sent.find(result => result.status === "rejected")).toMatchObject({ reason: { code: "FOLLOW_UP_CHANGED" } });
      const reviewed = await readStoreApplicationFollowUp(store.id);
      expect(await drafts()).toEqual({ total: 0, data: [] });
      expect(await submitted()).toMatchObject({ total: 1, data: [{ id: store.id }] });
      expect(reviewed.nextContactDate).toBeUndefined();
      expect(reviewed.history[1].nextContactDate).toBe("2027-01-12");
      expect(reviewed).toMatchObject({ assignedToUserId: initial.assignedToUserId, contactStatus: "READY_FOR_REVIEW" });
      expect(await readOwnerReviewRequest(store.id, owner.id)).toEqual({
        missing: [], requestedItems: [], expectedEventId: reviewed.lastEventId, submittedAt: expect.any(String),
      });
      expect(await prisma.notificationEventIntent.count({ where: {
        eventType: "NEW_STORE_APPLICATION", aggregateReference: `profile-review:${reviewed.lastEventId}`,
      } })).toBe(1);
      const request = await saveStoreApplicationFollowUp(store.id, first, {
        action: "REQUEST_CORRECTION", items: ["HOURS", "CONTACT"], expectedEventId: reviewed.lastEventId,
      });
      const corrections = () => listStores({ search: store.slug, corrections: true, page: 1, pageSize: 1 });
      const contact = { action: "CONTACT", expectedEventId: request.lastEventId, channel: "PHONE", note: "Private follow-up" } as const;
      await expect(saveStoreApplicationFollowUp(store.id, first, { ...contact, status: "READY_FOR_REVIEW" }))
        .rejects.toMatchObject({ code: "FOLLOW_UP_CHANGED" });
      const call = await saveStoreApplicationFollowUp(store.id, first, { ...contact, status: "CONTACTED" });
      expect(await readOwnerReviewRequest(store.id, owner.id)).toEqual({
        expectedEventId: call.lastEventId, missing: [], requestedItems: ["HOURS", "CONTACT"], submittedAt: null,
      });
      expect(await corrections()).toMatchObject({ total: 1, data: [{ id: store.id }] });
      expect(await drafts()).toEqual({ total: 0, data: [] });
      expect(await submitted()).toEqual({ total: 0, data: [] });
      await submitStoreProfileForReview(store.id, owner.id, call.lastEventId);
      expect(await corrections()).toEqual({ total: 0, data: [] });
      expect(await submitted()).toMatchObject({ total: 1, data: [{ id: store.id }] });
      const returned = await readStoreApplicationFollowUp(store.id);
      expect(returned.requestedItems).toBeUndefined();
      await prisma.notificationEventIntent.deleteMany({ where: { aggregateReference: { in: [reviewed, returned].map(row => `profile-review:${row.lastEventId}`) } } });
      expect((await prisma.store.findUniqueOrThrow({ where: { id: store.id } })).status).toBe("PENDING");
    } finally {
      await prisma.adminActivityLog.deleteMany({ where: { entityType: "StoreApplicationFollowUp", entityId: store.id } });
      await prisma.store.delete({ where: { id: store.id } });
      await prisma.user.deleteMany({ where: { id: { in: [owner.id, first.id, second.id] } } });
    }
  });

  it("requires the same merchant contact name, email and phone in JavaScript and public PostgreSQL eligibility", async () => {
    const complete = { contactName: "Owner Name", contactEmail: "owner@example.test", contactPhone: "+27 (82) 123-4567" };
    const cases = [complete, { ...complete, contactName: null }, { ...complete, contactName: " " }, { ...complete, contactEmail: null }, { ...complete, contactEmail: "not-an-email" }, { ...complete, contactPhone: null }, { ...complete, contactPhone: "+2782" }, { ...complete, contactPhone: "not-a-phone" }];
    for (const contact of cases) {
      const [row] = await prisma.$queryRaw<{ ready: boolean }[]>(Prisma.sql`SELECT (${storeBusinessContactConfiguredSql}) AS ready FROM (SELECT ${contact.contactName}::text AS "contactName", ${contact.contactEmail}::text AS "contactEmail", ${contact.contactPhone}::text AS "contactPhone") store`);
      expect(row.ready).toBe(hasCompleteStoreBusinessContact(contact));
    }
  });

  it("uses the same trading-hours validity decision in the storefront SQL and server validator", async () => {
    const defaults = DEFAULT_STORE_OPERATING_HOURS;
    const cases: unknown[] = [
      null, [], {}, defaults, { ...defaults, timezone: undefined }, { ...defaults, timezone: null },
      { ...defaults, timezone: "UTC" }, { ...defaults, collectionWindowNote: null },
      { ...defaults, collectionWindowNote: "x".repeat(241) },
      { ...defaults, days: { ...defaults.days, monday: { closed: false, open: "23:00", close: "04:00" } } },
      { ...defaults, days: { ...defaults.days, monday: { closed: false, open: "08:00", close: "08:00" } } },
      { ...defaults, days: { ...defaults.days, monday: { closed: false, open: "08:00" } } },
      { ...defaults, days: { ...defaults.days, sunday: { closed: true, open: null } } },
      { ...defaults, days: { ...defaults.days, sunday: { closed: true, open: "invalid" } } },
      { ...defaults, days: { ...defaults.days, sunday: { closed: "true" } } },
      { ...defaults, days: Object.fromEntries(Object.keys(defaults.days).map(day => [day, { closed: true }])) },
    ];
    for (const value of cases) {
      const [{ configured }] = await prisma.$queryRaw<{ configured: boolean }[]>`SELECT COALESCE((${storeOperatingHoursConfiguredSql}), false) AS configured FROM (SELECT ${JSON.stringify(value)}::jsonb AS "operatingHours") store`;
      expect(configured, JSON.stringify(value)).toBe(Boolean(parseStoreOperatingHours(value)));
    }
  });

  it("executes PRIVATE_MEDIA retention deletion while protecting deposit proof financial holds and active legal holds", async () => {
    const admin = await prisma.user.create({
      data: { email: `${marker}-ret-admin@example.test`, role: "SUPER_ADMIN", status: "ACTIVE" },
    });
    const reviewer = await prisma.user.create({
      data: { email: `${marker}-ret-reviewer@example.test`, role: "ADMIN", status: "ACTIVE" },
    });
    const customer = await prisma.user.create({
      data: { email: `${marker}-ret-cust@example.test`, role: "CUSTOMER", status: "ACTIVE" },
    });
    const driverUser = await prisma.user.create({
      data: { email: `${marker}-ret-drv@example.test`, role: "DRIVER", status: "ACTIVE" },
    });
    const driver = await prisma.driverProfile.create({
      data: { userId: driverUser.id, driverCode: `DRV${tag}`, status: "ACTIVE", active: true },
    });
    const policyDraft = await createRetentionPolicyVersion({
      dataClass: "PRIVATE_MEDIA",
      action: "DELETE",
      retentionDays: 0,
      draftRationale: "Disposable fixture for the independently reviewed retention lifecycle.",
      actorUserId: admin.id,
    });
    await reviewRetentionPolicyVersion({ publicReference: String(policyDraft.publicReference), actorUserId: reviewer.id, decision: "APPROVE", reason: "Verified the configured deletion action against the disposable test policy.", sourceReference: `TEST-${tag}`, attested: true });
    await activateRetentionPolicy({ publicReference: String(policyDraft.publicReference), actorUserId: admin.id });

    // Non-held object deletes cleanly and updates PrivateMediaObject.status -> DELETED
    const storageUuid = randomUUID();
    const deletableKey = `private-media/${storageUuid}`;
    await mkdir(path.join(localRoot, "private-media"), { recursive: true });
    await writeFile(path.join(localRoot, deletableKey), Buffer.from("89504e470d0a1a0a", "hex"));
    const cleanMedia = await prisma.privateMediaObject.create({
      data: {
        publicReference: `PMO-CLEAN-${tag}`,
        ownerType: "USER",
        ownerId: customer.id,
        purpose: "OTHER",
        status: "READY",
        storageProvider: "local",
        storageKey: deletableKey,
        originalFileName: "avatar.png",
        declaredMimeType: "image/png",
        detectedMimeType: "image/png",
        byteSize: 8,
        checksum: "a".repeat(64),
        createdByUserId: customer.id,
      },
    });
    const cleanOutcome = await executeRetentionTarget({
      dataClass: "PRIVATE_MEDIA",
      resourceType: "PrivateMediaObject",
      resourceReference: cleanMedia.publicReference,
      resourceCreatedAt: new Date(Date.now() - 86_400_000),
      subjectType: "USER",
      subjectReference: customer.id,
      operationId: `ret-clean-${tag}`,
      actorReference: admin.id,
    });
    expect(cleanOutcome).toMatchObject({ status: "COMPLETED", safeReasonCode: "PRIVATE_MEDIA_DELETED" });
    expect((await prisma.privateMediaObject.findUniqueOrThrow({ where: { id: cleanMedia.id } })).status).toBe("DELETED");

    // Linked DriverCashDeposit receipt stays HELD / immutable
    const order = await prisma.order.create({
      data: {
        orderNumber: `KT-RET-${tag}`,
        source: "CUSTOMER",
        status: "CONFIRMED",
        deliveryType: "SAME_DAY",
        currency: "ZAR",
        customerId: customer.id,
      },
    });
    const receiptKey = `retention-${tag}-receipt.pdf`;
    await writeFile(path.join(localRoot, receiptKey), Buffer.from("%PDF-1.4\n"));
    const receiptMedia = await prisma.privateMediaObject.create({
      data: {
        publicReference: `PMO-RCPT-${tag}`,
        ownerType: "DRIVER",
        ownerId: driver.id,
        purpose: "DRIVER_CASH_DEPOSIT_RECEIPT",
        status: "READY",
        storageProvider: "local",
        storageKey: receiptKey,
        originalFileName: "receipt.pdf",
        declaredMimeType: "application/pdf",
        detectedMimeType: "application/pdf",
        byteSize: 9,
        checksum: "b".repeat(64),
        createdByUserId: driverUser.id,
      },
    });
    await prisma.driverCashDeposit.create({
      data: {
        orderId: order.id,
        bankReference: `REF-${tag}`,
        operationId: `dep-${tag}`,
        amount: new Prisma.Decimal("50.00"),
        remittanceMethod: "BANK_DEPOSIT",
        driverProfileId: driver.id,
        privateMediaObjectId: receiptMedia.id,
      },
    });
    const heldReceipt = await executeRetentionTarget({
      dataClass: "PRIVATE_MEDIA",
      resourceType: "PrivateMediaObject",
      resourceReference: receiptMedia.publicReference,
      resourceCreatedAt: new Date(Date.now() - 86_400_000),
      subjectType: "DRIVER",
      subjectReference: driver.id,
      operationId: `ret-rcpt-${tag}`,
      actorReference: admin.id,
    });
    expect(heldReceipt).toMatchObject({ status: "HELD", safeReasonCode: "DEPOSIT_PROOF_FINANCIAL_HOLD" });
    expect((await prisma.privateMediaObject.findUniqueOrThrow({ where: { id: receiptMedia.id } })).status).toBe("READY");

    // Account anonymisation also clears Address.suburb and formattedAddress
    const erasureCustomer = await prisma.user.create({ data: { email: `erasure-${tag}@example.test`, role: "CUSTOMER", status: "ACTIVE" } });
    const savedAddress = await prisma.address.create({
      data: {
        type: "CUSTOMER",
        userId: erasureCustomer.id,
        line1: "12 Oxford Rd",
        line2: "Unit 4B",
        suburb: "Rosebank",
        city: "Johannesburg",
        province: "Gauteng",
        postalCode: "2196",
        formattedAddress: "12 Oxford Rd, Rosebank, Johannesburg",
      },
    });
    const accountPolicyDraft = await createRetentionPolicyVersion({
      dataClass: "ACCOUNT_PROFILE",
      action: "ANONYMIZE",
      retentionDays: 0,
      draftRationale: "Disposable fixture for the independently reviewed retention lifecycle.",
      actorUserId: admin.id,
    });
    await reviewRetentionPolicyVersion({ publicReference: String(accountPolicyDraft.publicReference), actorUserId: reviewer.id, decision: "APPROVE", reason: "Verified the account anonymisation action against the disposable test policy.", sourceReference: `TEST-ACCOUNT-${tag}`, attested: true });
    const accountPolicy = await activateRetentionPolicy({ publicReference: String(accountPolicyDraft.publicReference), actorUserId: admin.id });
    const retained = await executeAccountAnonymisation({ userId: customer.id, policyVersionId: String(accountPolicy.id), operationId: `anon-held-${tag}`, actorReference: admin.id });
    expect(retained).toMatchObject({ status: "HELD", safeReasonCode: "ACCOUNT_COMMERCIAL_OR_OPERATING_RELATIONSHIP_REVIEW_REQUIRED" });
    expect((await prisma.user.findUniqueOrThrow({ where: { id: customer.id } })).status).toBe("ACTIVE");
    await executeAccountAnonymisation({
      userId: erasureCustomer.id,
      policyVersionId: String(accountPolicy.id),
      operationId: `anon-${tag}`,
      actorReference: admin.id,
    });
    const anonymizedAddr = await prisma.address.findUniqueOrThrow({ where: { id: savedAddress.id } });
    expect(anonymizedAddr.suburb).toBeNull();
    expect(anonymizedAddr.formattedAddress).toBeNull();
    expect(anonymizedAddr.line1).toBe("Anonymized");
  });

  it("queries real PG store expenses, neutralizes CSV formula injection, and rejects foreign owners", async () => {
    const ownerA = await prisma.user.create({
      data: { email: `${marker}-exp-a@example.test`, role: "STORE", status: "ACTIVE" },
    });
    const ownerB = await prisma.user.create({
      data: { email: `${marker}-exp-b@example.test`, role: "STORE", status: "ACTIVE" },
    });
    const storeA = await prisma.store.create({
      data: { name: "Store A", slug: `store-a-${tag}`, ownerUserId: ownerA.id, status: "ACTIVE" },
    });
    await prisma.store.create({
      data: { name: "Store B", slug: `store-b-${tag}`, ownerUserId: ownerB.id, status: "ACTIVE" },
    });
    const order = await prisma.order.create({
      data: {
        orderNumber: `=CMD|'/C calc'!A0-${tag}`,
        source: "STORE",
        status: "DELIVERED",
        deliveryType: "SAME_DAY",
        currency: "ZAR",
        storeId: storeA.id,
        priceEstimate: new Prisma.Decimal("129.00"),
      },
    });
    const result = await storeExpenses(ownerA.id, {});
    expect(result.rows.some((row) => row.reference === order.orderNumber && row.amount === "129.00")).toBe(true);
    const csv = expenseCsv(result.rows);
    expect(csv).toContain(`"'=CMD|'/C calc'!A0-${tag}"`);
    expect(await storeExpenses(ownerB.id, {})).toMatchObject({ rows: [] });
  });

  it("derives paid store rankings strictly from SUCCEEDED payments and gates featured overrides", async () => {
    const admin = await prisma.user.create({
      data: { email: `${marker}-rank-admin@example.test`, role: "SUPER_ADMIN", status: "ACTIVE" },
    });
    const buyer = await prisma.user.create({
      data: { email: `${marker}-rank-buyer@example.test`, role: "CUSTOMER", status: "ACTIVE" },
    });
    const sellerA = await prisma.user.create({
      data: { email: `${marker}-rank-sa@example.test`, role: "STORE", status: "ACTIVE" },
    });
    const sellerB = await prisma.user.create({
      data: { email: `${marker}-rank-sb@example.test`, role: "STORE", status: "ACTIVE" },
    });
    const storeA = await prisma.store.create({
      data: { name: `Paid Winner ${tag}`, slug: `paid-winner-${tag}`, ownerUserId: sellerA.id, status: "ACTIVE" },
    });
    const storeB = await prisma.store.create({
      data: { name: `Unpaid Store ${tag}`, slug: `unpaid-store-${tag}`, ownerUserId: sellerB.id, status: "ACTIVE" },
    });

    const cartA = await prisma.marketplaceCart.create({
      data: { publicReference: `rcart-a-${tag}`, ownerType: "CUSTOMER", customerUserId: buyer.id, status: "CONVERTED" },
    });
    const cartB = await prisma.marketplaceCart.create({
      data: { publicReference: `rcart-b-${tag}`, ownerType: "CUSTOMER", customerUserId: buyer.id, status: "CONVERTED" },
    });
    const chkA = await prisma.marketplaceCheckout.create({
      data: { publicReference: `rchk-a-${tag}`, cartId: cartA.id, customerUserId: buyer.id, status: "PAYMENT_CONFIRMED", merchandiseSubtotal: 450, grandTotal: 450 },
    });
    const chkB = await prisma.marketplaceCheckout.create({
      data: { publicReference: `rchk-b-${tag}`, cartId: cartB.id, customerUserId: buyer.id, status: "PAYMENT_PENDING", merchandiseSubtotal: 9999, grandTotal: 9999 },
    });
    const grpA = await prisma.marketplaceCheckoutStoreGroup.create({
      data: { checkoutId: chkA.id, storeId: storeA.id, fulfilmentMode: "COURIER_DELIVERY" },
    });
    const grpB = await prisma.marketplaceCheckoutStoreGroup.create({
      data: { checkoutId: chkB.id, storeId: storeB.id, fulfilmentMode: "COURIER_DELIVERY" },
    });
    const platform = await ensureWalletForOwner({ ownerType: "PLATFORM", ownerId: "platform", currency: "ZAR" });
    const cash = await ensureLedgerAccount({ walletId: platform.id, code: "PLATFORM-CASH-CLEARING-ZAR", purpose: "CASH_CLEARING", category: "ASSET", currency: "ZAR" });
    const held = await ensureLedgerAccount({ walletId: platform.id, code: "PLATFORM-CUSTOMER-FUNDS-HELD-ZAR", purpose: "HELD", category: "LIABILITY", currency: "ZAR" });
    const payA = await prisma.payment.create({
      data: { publicReference: `rpay-a-${tag}`, userId: buyer.id, subjectType: "MARKETPLACE_CHECKOUT", marketplaceCheckoutId: chkA.id, provider: "PAYSTACK", status: "PENDING", amount: "450.00", creationIdempotencyKey: `ra-${tag}`, creationRequestHash: "a".repeat(64) },
    });
    const receipt = await postLedgerJournal({
      idempotencyKey: `${marker}-receipt`,
      sourceReference: `RANKTEST:${tag.toUpperCase()}`,
      correlationId: payA.publicReference,
      type: "EXTERNAL_PAYMENT_RECEIPT",
      currency: "ZAR",
      actor: { kind: "SYSTEM" },
      entries: [
        { accountId: cash.id, direction: "DEBIT", amount: "450.00", lineCode: "CASH" },
        { accountId: held.id, direction: "CREDIT", amount: "450.00", lineCode: "HELD" },
      ],
    });
    const attempt = await prisma.paymentAttempt.create({
      data: { paymentId: payA.id, attemptNumber: 1, provider: "PAYSTACK", idempotencyKey: `ra-att-${tag}`, requestHash: "a".repeat(64), merchantReference: `merchant-ref-${tag}`, status: "SUCCEEDED", amount: "450.00", currency: "ZAR", providerEnvironment: "SANDBOX", providerConfirmedAt: new Date() },
    });
    const webhook = await prisma.paymentWebhookEvent.create({
      data: { publicReference: `pwe_rank_${tag}_${randomUUID().replaceAll("-", "").slice(0, 12)}`, provider: "PAYSTACK", environment: "SANDBOX", eventFingerprint: createHash("sha256").update(tag).digest("hex"), merchantReference: attempt.merchantReference, providerStatus: "success", normalizedStatus: "COMPLETE", processingStatus: "APPLIED", paymentId: payA.id, attemptId: attempt.id, sourceAddressVerified: true, signatureVerified: true, merchantVerified: true, amountVerified: true, providerDataVerified: true, verifiedAt: new Date(), appliedAt: new Date(), ledgerJournalId: receipt.id },
    });
    await prisma.payment.update({ where: { id: payA.id }, data: { status: "SUCCEEDED", successfulAttemptId: attempt.id, successWebhookEventId: webhook.id, successLedgerJournalId: receipt.id, providerConfirmedAt: new Date(), succeededAt: new Date(), version: { increment: 1 } } });
    const payB = await prisma.payment.create({
      data: { publicReference: `rpay-b-${tag}`, userId: buyer.id, subjectType: "MARKETPLACE_CHECKOUT", marketplaceCheckoutId: chkB.id, status: "FAILED", amount: 9999, creationIdempotencyKey: `rb-${tag}`, creationRequestHash: "b".repeat(64) },
    });
    const ordA = await prisma.marketplaceOrder.create({
      data: { publicReference: `rord-a-${tag}`, checkoutId: chkA.id, paymentId: payA.id, customerUserId: buyer.id, merchandiseSubtotal: 450, modifierSubtotal: 0, deliveryFeeTotal: 0, grandTotal: 450, commercialFingerprint: `fpa-${tag}`, status: "CONFIRMED" },
    });
    const ordB = await prisma.marketplaceOrder.create({
      data: { publicReference: `rord-b-${tag}`, checkoutId: chkB.id, paymentId: payB.id, customerUserId: buyer.id, merchandiseSubtotal: 9999, modifierSubtotal: 0, deliveryFeeTotal: 0, grandTotal: 9999, commercialFingerprint: `fpb-${tag}`, status: "CANCELLED" },
    });
    // Use a uniquely historical reporting window, separate from the current
    // reviews, so other closure fixtures cannot compete in the top-ten ranking.
    const rankDate = new Date("2024-02-12T10:00:00.000Z");
    const deliveredStoreOrder = await prisma.marketplaceStoreOrder.create({
      data: { createdAt: rankDate, derivedStatus: "DELIVERED", publicReference: `rso-a-${tag}`, marketplaceOrderId: ordA.id, checkoutStoreGroupId: grpA.id, storeId: storeA.id, status: "SETTLED", merchandiseSubtotal: 450, modifierSubtotal: 0, deliveryFee: 0, groupTotal: 450 },
    });
    await prisma.marketplaceStoreOrder.create({
      data: { createdAt: rankDate, publicReference: `rso-b-${tag}`, marketplaceOrderId: ordB.id, checkoutStoreGroupId: grpB.id, storeId: storeB.id, status: "CANCELLED", merchandiseSubtotal: 9999, modifierSubtotal: 0, deliveryFee: 0, groupTotal: 9999 },
    });

    const reviewedCheckoutLine = await prisma.marketplaceCheckoutLineSnapshot.create({ data: {
      checkoutId: chkA.id, storeGroupId: grpA.id, productReference: `review-product-${tag}`, variantReference: `review-variant-${tag}`,
      offerReference: `review-offer-${tag}`, storeReference: storeA.id, productTitle: "Verified item", variantTitle: "Default", quantity: 3,
      sellingUnit: "EACH", publicationVersion: "1", priceVersion: "1", baseUnitPrice: 150, modifierUnitTotal: 0,
      effectiveUnitPrice: 150, lineTotal: 450, taxTreatment: "INCLUDED",
    } });
    const reviewedOrderLine = await prisma.marketplaceOrderLine.create({ data: {
      marketplaceStoreOrderId: deliveredStoreOrder.id, checkoutLineSnapshotId: reviewedCheckoutLine.id,
      productReference: reviewedCheckoutLine.productReference, variantReference: reviewedCheckoutLine.variantReference,
      offerReference: reviewedCheckoutLine.offerReference, title: "Verified item", variantTitle: "Default", quantity: 3,
      baseUnitPrice: 150, modifierUnitTotal: 0, effectiveUnitPrice: 150, lineTotal: 450, taxTreatment: "INCLUDED",
    } });
    await prisma.marketplaceStoreOrderLineFulfilment.create({ data: {
      publicReference: `review-fulfilment-${tag}`, marketplaceStoreOrderId: deliveredStoreOrder.id, marketplaceOrderLineId: reviewedOrderLine.id,
      orderedQuantity: 3, confirmedAvailableQuantity: 3, resolvedFulfilmentQuantity: 3, handedOffQuantity: 3, status: "HANDED_OFF",
    } });
    const reviewInput = { type: "PRODUCT" as const, orderLineId: reviewedOrderLine.id, rating: 5, body: "Verified delivered product." };
    await expect(submitProductReview(sellerB.id, reviewInput)).rejects.toMatchObject({ status: 403 });
    await expect(submitProductReview(buyer.id, reviewInput)).resolves.toMatchObject({ rating: 5 });
    await expect(submitProductReview(buyer.id, reviewInput)).rejects.toMatchObject({ status: 409 });

    const sellerReview = { type: "STORE" as const, storeOrderId: deliveredStoreOrder.id, rating: 2, body: "Verified seller experience." };
    await expect(listMyStoreReviewOpportunities(buyer.id)).resolves.toContainEqual(expect.objectContaining({ id: deliveredStoreOrder.id }));
    await expect(submitStoreReview(sellerB.id, sellerReview)).rejects.toMatchObject({ status: 403 });
    const createdSellerReview = await submitStoreReview(buyer.id, sellerReview);
    expect(createdSellerReview.rating).toBe(2);
    await expect(submitStoreReview(buyer.id, sellerReview)).rejects.toMatchObject({ status: 409 });
    await expect(listStoreSellerReviews(sellerB.id)).resolves.not.toContainEqual(expect.objectContaining({ id: createdSellerReview.id }));
    await expect(replyStoreReview(sellerB.id, createdSellerReview.id, "Not my store.")).rejects.toMatchObject({ status: 404 });
    await expect(replyStoreReview(sellerA.id, createdSellerReview.id, "Thank you for your feedback.")).resolves.toMatchObject({ saved: true });
    await expect(listStoreSellerReviews(sellerA.id)).resolves.toContainEqual(expect.objectContaining({ id: createdSellerReview.id, response: "Thank you for your feedback." }));
    const sellerAlerts = await prisma.notificationEventIntent.findMany({ where: { sourceAuthority: "ADMIN_ALERT", operationId: { startsWith: "admin-alert:" }, aggregateReference: `store-review:${createdSellerReview.id}` }, select: { eventType: true } });
    expect(sellerAlerts.map(row => row.eventType).sort()).toEqual(["LOW_RATED_REVIEW", "NEW_REVIEW"]);
    // A first-page search must find the older rated store, even with a
    // newer unrated match and page size one.
    const query = { search: tag, status: "ACTIVE" as const, page: 1, pageSize: 1 };
    const rated = { minOrders: 1, maxOrders: 1, maxProducts: 0, rating: "2" as const };
    expect(await listStores({ ...query, metrics: rated })).toMatchObject({ total: 1, data: [{ id: storeA.id }] });
    expect(await listStores({ ...query, metrics: rated, page: 2 })).toEqual({ total: 1, data: [] });
    expect(await listStores({ ...query, metrics: { ...rated, rating: "unrated" } })).toMatchObject({ total: 1, data: [{ id: storeB.id }] });
    for (const metrics of [{ ...rated, rating: "3" as const }, { minProducts: 1 }, { maxOrders: 0, rating: "2" as const }]) {
      expect(await listStores({ ...query, metrics })).toEqual({ total: 0, data: [] });
    }
    const directory = await listStores({ search: storeA.slug, page: 1, pageSize: 25 });
    expect(directory.data).toContainEqual(expect.objectContaining({ id: storeA.id, sellerRatingAverage: 2, sellerRatingCount: 1, marketplaceOrderCount: expect.any(Number) }));

    const snapshot = await getStoreOperationsSnapshot(
      { id: admin.id, email: admin.email, name: "Super Admin", role: "SUPER_ADMIN", status: "ACTIVE" },
      "30_DAYS",
    );
    expect(snapshot.recentSellerReviews).toContainEqual(expect.objectContaining({ id: createdSellerReview.id, rating: 2 }));
    const historicalRanking = await getStoreOperationsSnapshot(
      { id: admin.id, email: admin.email, name: "Super Admin", role: "SUPER_ADMIN", status: "ACTIVE" },
      "30_DAYS", new Date(), { from: "2024-02-12", to: "2024-02-12" },
    );
    expect(historicalRanking.paidTopStores.some((s) => s.id === storeA.id && s.merchandise === "450.00")).toBe(true);
    expect(historicalRanking.paidTopStores.some((s) => s.id === storeB.id)).toBe(false);

    expect(snapshot.topRatedItems).toContainEqual(expect.objectContaining({ reference: reviewedOrderLine.productReference, storeId: storeA.id, rating: "5.00", reviewCount: 1 }));
    expect(historicalRanking.paidTopItems).toContainEqual(expect.objectContaining({ reference: reviewedOrderLine.productReference, storeId: storeA.id, units: 3 }));
    // Organic placement is editable independently; paid advertising still requires its own gate.
    await expect(setStoreRecommendation(admin.id, storeA.id, 1)).resolves.toMatchObject({ recommendedRank: 1 });
    await expect(setStoreRecommendation(admin.id, storeA.id, null)).resolves.toMatchObject({ recommendedRank: null });
    // Gated featured override must fail closed under default advertising lock
    await expect(setStoreFeatured(storeA.id, true)).rejects.toBeInstanceOf(AdvertisingProductionLockedError);
  });

  it("enforces promoter rank definitions, qualification rules, draft immutability triggers, and lock gating in PG", async () => {
    const configService = new PromoterProgrammeConfigService(prisma);
    await expect(
      configService.createVersion({ operationId: `op-lock-${tag}`, rankDefinitions: [{ code: "GOLD", displayName: "Gold", rankOrder: 1, qualificationRuleCodes: ["R1"] }], qualificationRules: [{ code: "R1", type: "DIRECT_REFERRAL_COUNT", configuration: { min: 1 } }] }),
    ).rejects.toMatchObject({ code: "PROMOTER_PRODUCTION_LOCKED" });

    // Real DB persistence of PromoterProgram -> PromoterProgramVersion -> RankDefinition & Rule + non-DRAFT immutability trigger
    const program = await prisma.promoterProgram.create({
      data: { publicReference: `PPR-${tag}`, code: `PPR_${tag}`, name: "Rank Test", targetType: "CUSTOMER" },
    });
    const version = await prisma.promoterProgramVersion.create({
      data: {
        publicReference: `PPV-${tag}`,
        programId: program.id,
        versionNumber: 1,
        status: "ACTIVE",
        attributionWindowDays: 30,
        qualifyingEventType: "CUSTOMER_FIRST_COMPLETED_SETTLED_COURIER_ORDER",
        qualificationHoldDays: 7,
        commissionPlanVersionId: "default",
        geographicPolicyVersion: "za-v1",
        fraudPolicyVersion: "fraud-v1",
        disclosurePolicyVersion: "disc-v1",
        reversalPolicyVersion: "rev-v1",
        legalTermsVersion: "terms-v1",
        startsAt: new Date(),
      },
    });
    await expect(
      prisma.promoterRankDefinition.create({
        data: {
          publicReference: `PRD-${tag}`,
          programVersionId: version.id,
          code: "AMBASSADOR",
          displayName: "Ambassador",
          rankOrder: 1,
          qualificationRuleCodes: ["MIN_ORDERS"],
        },
      }),
    ).rejects.toThrow(/DRAFT|immutable/i);

    const draftVersion = await prisma.promoterProgramVersion.create({
      data: {
        publicReference: `PPV-D-${tag}`,
        programId: program.id,
        versionNumber: 2,
        status: "DRAFT",
        attributionWindowDays: 30,
        qualifyingEventType: "CUSTOMER_FIRST_COMPLETED_SETTLED_COURIER_ORDER",
        qualificationHoldDays: 7,
        commissionPlanVersionId: "default",
        geographicPolicyVersion: "za-v1",
        fraudPolicyVersion: "fraud-v1",
        disclosurePolicyVersion: "disc-v1",
        reversalPolicyVersion: "rev-v1",
        legalTermsVersion: "terms-v1",
        startsAt: new Date(),
      },
    });
    const rule = await prisma.promoterQualificationRule.create({
      data: {
        publicReference: `PQR-${tag}`,
        programVersionId: draftVersion.id,
        code: "MIN_ORDERS",
        type: "DIRECT_REFERRAL_COUNT",
        configuration: { minimum: 3 },
      },
    });
    const rank = await prisma.promoterRankDefinition.create({
      data: {
        publicReference: `PRD-D-${tag}`,
        programVersionId: draftVersion.id,
        code: "AMBASSADOR",
        displayName: "Ambassador",
        rankOrder: 1,
        qualificationRuleCodes: [rule.code],
      },
    });
    expect(rank).toMatchObject({ code: "AMBASSADOR", rankOrder: 1, qualificationRuleCodes: ["MIN_ORDERS"] });
  });
});
