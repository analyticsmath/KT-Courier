import { assertStoreOwnerReviewSnapshot, type StoreOwnerReviewSnapshot } from "@/lib/admin/store-owner-review-snapshot";
import { randomUUID } from "node:crypto";
import { prisma } from "@/lib/db/prisma";
import type { Prisma } from "@prisma/client";
import { PlatformError } from "@/lib/client-platform/contracts";
import { catalogRequestHash as digest } from "@/lib/catalog/catalog-normalization";
import { bumpStoreCommerceReadinessRevision } from "@/lib/admin/commerce-readiness-revision";
import { rebuildStorefrontStoreDocument } from "@/lib/services/storefront-store.service";
import {
  StoreSellerIdentityProposalSchema,
  StoreSellerIdentityReviewSchema,
  ExternalSellerEvidenceSchema,
  assertCanonicalSellerEvidenceReference,
  CANONICAL_SELLER_EVIDENCE_MESSAGE,
  suggestSellerIdentityVersion,
  type ResolvedSellerIdentityProposalInput,
  type SellerIdentityProposalInput,
  type SellerIdentityReviewInput,
} from "@/lib/validation/store-seller-identity";

type Proposal = { schemaVersion: 1; reference: string; storeId: string; makerUserId: string; requestHash: string; input: ResolvedSellerIdentityProposalInput; status: "PENDING_REVIEW" | "APPROVED" | "REJECTED"; review?: SellerIdentityReviewInput; reviewerUserId?: string; identityReference?: string };
const prefix = (storeId: string) => `store_seller_identity_proposal:${storeId}:`;
function proposal(value: Prisma.JsonValue): Proposal {
  const record = value as unknown as Proposal;
  if (
    record?.schemaVersion !== 1 ||
    typeof record.reference !== "string" ||
    !/^SLP-[A-F0-9]{32}$/.test(record.reference) ||
    typeof record.storeId !== "string" ||
    typeof record.makerUserId !== "string" ||
    !record.makerUserId ||
    !["PENDING_REVIEW", "APPROVED", "REJECTED"].includes(record.status) ||
    typeof record.input?.identityVersion !== "string" ||
    !record.input.identityVersion.trim() ||
    !StoreSellerIdentityProposalSchema.safeParse(record.input).success ||
    record.requestHash !== digest(record.input)
  ) {
    throw new PlatformError("SELLER_PROPOSAL_INVALID", "Seller identity evidence could not be verified.", 409);
  }
  return record;
}
const jsonValue = (value: Proposal) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
async function lockStore(tx: Prisma.TransactionClient, storeId: string) { await tx.$queryRaw`SELECT "id" FROM "Store" WHERE "id" = ${storeId} FOR UPDATE`; }
async function latestIdentity(tx: Prisma.TransactionClient, storeId: string) { return tx.storeSellerLegalIdentity.findFirst({ where: { storeId, status: "APPROVED" }, orderBy: [{ effectiveFrom: "desc" }, { id: "asc" }] }); }

async function verifyStoreSellerEvidence(
  tx: Prisma.TransactionClient,
  storeId: string,
  storeOwnerUserId: string,
  sourceEvidenceReference: string,
  expectedIdentityReference: string | null,
  stage: "SUBMIT" | "APPROVE",
): Promise<void> {
  assertCanonicalSellerEvidenceReference(sourceEvidenceReference, {
    expectedIdentityReference,
  });
  if (sourceEvidenceReference.startsWith("PMO-")) {
    const evidence = await tx.privateMediaObject.findFirst({
      where: {
        publicReference: sourceEvidenceReference,
        ownerType: "STORE",
        ownerId: storeId,
        purpose: "STORE_VERIFICATION_DOCUMENT",
        status: "READY",
      },
      select: { id: true },
    });
    if (!evidence) {
      throw new PlatformError(
        "SELLER_EVIDENCE_INVALID",
        stage === "APPROVE"
          ? "The uploaded seller evidence is no longer available for approval."
          : "Choose an available verification document uploaded for this store.",
        422,
      );
    }
    return;
  }
  if (sourceEvidenceReference.startsWith("EXT-")) {
    const externalRow = await tx.systemSetting.findUnique({
      where: { key: `store_seller_external_evidence:${storeId}:${sourceEvidenceReference}` },
    });
    const parsed = ExternalSellerEvidenceSchema.safeParse(externalRow?.value);
    if (
      !parsed.success ||
      parsed.data.storeId !== storeId ||
      parsed.data.reference !== sourceEvidenceReference ||
      parsed.data.authorizedByUserId === storeOwnerUserId
    ) {
      throw new PlatformError("SELLER_EVIDENCE_INVALID", CANONICAL_SELLER_EVIDENCE_MESSAGE, 422);
    }
    const authorizer = await tx.user.findUnique({
      where: { id: parsed.data.authorizedByUserId },
      select: { role: true, status: true },
    });
    if (
      !authorizer ||
      authorizer.status !== "ACTIVE" ||
      !["ADMIN", "SUPER_ADMIN"].includes(authorizer.role)
    ) {
      throw new PlatformError("SELLER_EVIDENCE_INVALID", CANONICAL_SELLER_EVIDENCE_MESSAGE, 422);
    }
    return;
  }
  if (sourceEvidenceReference === "EXISTING_REVIEWED_EVIDENCE") {
    if (!expectedIdentityReference) {
      throw new PlatformError("SELLER_EVIDENCE_INVALID", CANONICAL_SELLER_EVIDENCE_MESSAGE, 422);
    }
    const current = await latestIdentity(tx, storeId);
    if (!current || current.publicReference !== expectedIdentityReference) {
      throw new PlatformError("SELLER_EVIDENCE_INVALID", CANONICAL_SELLER_EVIDENCE_MESSAGE, 422);
    }
    const priorApprovedRow = await tx.systemSetting.findFirst({
      where: {
        key: { startsWith: prefix(storeId) },
        AND: [
          { value: { path: ["status"], equals: "APPROVED" } },
          { value: { path: ["identityReference"], equals: expectedIdentityReference } },
        ],
      },
    });
    if (!priorApprovedRow) {
      throw new PlatformError("SELLER_EVIDENCE_INVALID", CANONICAL_SELLER_EVIDENCE_MESSAGE, 422);
    }
    const priorProposal = proposal(priorApprovedRow.value);
    const priorSource = priorProposal.input.sourceEvidenceReference;
    if (
      priorProposal.storeId !== storeId ||
      priorProposal.identityReference !== expectedIdentityReference ||
      (!priorSource.startsWith("PMO-") && !priorSource.startsWith("EXT-"))
    ) {
      throw new PlatformError("SELLER_EVIDENCE_INVALID", CANONICAL_SELLER_EVIDENCE_MESSAGE, 422);
    }
    await verifyStoreSellerEvidence(
      tx,
      storeId,
      storeOwnerUserId,
      priorSource,
      priorProposal.input.expectedIdentityReference,
      stage,
    );
    return;
  }
  throw new PlatformError("SELLER_EVIDENCE_INVALID", CANONICAL_SELLER_EVIDENCE_MESSAGE, 422);
}

export async function getStoreSellerIdentityState(storeId: string, ownerId?: string | null) {
  // An earlier owner's pending submissions must not hide a new owner's first step.
  const ownerFilter = ownerId === undefined ? {} : { AND: [{ value: { path: ["makerUserId"], equals: ownerId ?? "" } }] };
  const [currentIdentity, pending, history] = await Promise.all([
    latestIdentity(prisma, storeId),
    prisma.systemSetting.findMany({ where: { ...ownerFilter, key: { startsWith: prefix(storeId) }, value: { path: ["status"], equals: "PENDING_REVIEW" } }, orderBy: { updatedAt: "desc" }, take: 20 }),
    prisma.systemSetting.findMany({ where: { ...ownerFilter, key: { startsWith: prefix(storeId) }, NOT: { value: { path: ["status"], equals: "PENDING_REVIEW" } } }, orderBy: { updatedAt: "desc" }, take: 20 }),
  ]);
  return { currentIdentity, proposals: [...pending, ...history].map(row => ({ ...proposal(row.value), updatedAt: row.updatedAt.toISOString() })) };
}

async function allocateSellerIdentityVersion(
  tx: Prisma.TransactionClient,
  storeId: string,
  nameSeed: string,
): Promise<string> {
  const [approvedRows, proposalRows] = await Promise.all([
    tx.storeSellerLegalIdentity?.findMany?.({ where: { storeId }, select: { identityVersion: true } }) ?? Promise.resolve([]),
    tx.systemSetting?.findMany?.({ where: { key: { startsWith: prefix(storeId) } }, select: { value: true } }) ?? Promise.resolve([]),
  ]);
  const used = new Set<string>();
  for (const row of approvedRows) {
    if (typeof row.identityVersion === "string" && row.identityVersion) used.add(row.identityVersion);
  }
  for (const row of proposalRows) {
    const val = (row.value as { input?: { identityVersion?: unknown } } | null)?.input?.identityVersion;
    if (typeof val === "string" && val) used.add(val);
  }
  // Normalise first. "Shop V1" and "Shop-V1" also become SHOP_V1.
  // Re-normalising those raw names inside the loop would keep returning V1.
  const stem = suggestSellerIdentityVersion(nameSeed).replace(/_V\d+$/, "") || "SELLER";
  for (let version = 1; version <= used.size + 1; version += 1) {
    const candidate = `${stem}_V${version}`;
    if (!used.has(candidate)) return candidate;
  }
  throw new PlatformError("SELLER_VERSION_UNAVAILABLE", "Choose a new seller identity version.", 409);
}

export async function submitStoreSellerIdentity(storeId: string, actorUserId: string, raw: SellerIdentityProposalInput) {
  const parsedInput = StoreSellerIdentityProposalSchema.parse(raw);
  assertCanonicalSellerEvidenceReference(parsedInput.sourceEvidenceReference, {
    expectedIdentityReference: parsedInput.expectedIdentityReference,
  });
  return prisma.$transaction(async tx => {
    await lockStore(tx, storeId);
    const [store, actor] = await Promise.all([tx.store.findFirst({ where: { id: storeId, ownerUserId: actorUserId } }), tx.user.findUnique({ where: { id: actorUserId }, select: { status: true } })]);
    if (!store || actor?.status !== "ACTIVE" || !["ACTIVE", "PENDING"].includes(store.status)) throw new PlatformError("SELLER_OWNER_REQUIRED", "An active owner of this store is required.", 403);
    const key = `${prefix(storeId)}${actorUserId}:${parsedInput.operationId}`;
    const prior = await tx.systemSetting.findUnique({ where: { key } });
    if (prior) {
      const saved = proposal(prior.value);
      const replayCheck: ResolvedSellerIdentityProposalInput = {
        ...parsedInput,
        identityVersion: parsedInput.identityVersion ?? saved.input.identityVersion,
      };
      if (saved.storeId !== storeId || saved.makerUserId !== actorUserId || saved.requestHash !== digest(replayCheck)) throw new PlatformError("SELLER_OPERATION_CONFLICT", "This operation was used for different seller details.", 409);
      return { ...saved, updatedAt: prior.updatedAt.toISOString(), replayed: true };
    }
    await verifyStoreSellerEvidence(tx, storeId, actorUserId, parsedInput.sourceEvidenceReference, parsedInput.expectedIdentityReference, "SUBMIT");
    const current = await latestIdentity(tx, storeId);
    if (current?.publicReference !== (parsedInput.expectedIdentityReference ?? undefined)) throw new PlatformError("SELLER_IDENTITY_STALE", "Refresh the current seller identity before submitting.", 409);
    const resolvedVersion = parsedInput.identityVersion
      ?? await allocateSellerIdentityVersion(tx, storeId, parsedInput.tradingName || parsedInput.legalName);
    const input: ResolvedSellerIdentityProposalInput = { ...parsedInput, identityVersion: resolvedVersion };
    if (await tx.storeSellerLegalIdentity.findFirst({ where: { storeId, identityVersion: input.identityVersion }, select: { id: true } })) throw new PlatformError("SELLER_VERSION_ALREADY_USED", "Use a new identity version; approved seller facts are preserved.", 409);
    // Check only new requests here. An exact retry must still return its receipt
    // if the evidence window has since closed or a later version was approved.
    if (parsedInput.effectiveUntil && new Date(parsedInput.effectiveUntil) <= new Date()) {
      throw new PlatformError("SELLER_WINDOW_EXPIRED", "Choose a future end date or leave it blank for an ongoing business.", 422);
    }
    if (current && new Date(parsedInput.effectiveFrom) <= current.effectiveFrom) {
      throw new PlatformError("SELLER_START_TOO_EARLY", "Choose a start time after the latest approved version began.", 422);
    }
    if (await tx.systemSetting.count({ where: { key: { startsWith: prefix(storeId) }, value: { path: ["status"], equals: "PENDING_REVIEW" }, AND: [{ value: { path: ["makerUserId"], equals: actorUserId } }] } }) >= 20) throw new PlatformError("SELLER_REVIEW_LIMIT", "Resolve pending seller identity reviews before adding another.", 409);
    const record: Proposal = { schemaVersion: 1, reference: `SLP-${randomUUID().replaceAll("-", "").toUpperCase()}`, storeId, makerUserId: actorUserId, requestHash: digest(input), input, status: "PENDING_REVIEW" };
    const saved = await tx.systemSetting.create({ data: { key, label: "Store seller identity proposal", type: "JSON", value: jsonValue(record) } });
    await tx.adminActivityLog.create({ data: { actorUserId, action: "CREATE", entityType: "StoreSellerIdentityProposal", entityId: record.reference, message: "Owner supplied seller identity for independent review.", metadata: { storeId, requestHash: record.requestHash } } });
    return { ...record, updatedAt: saved.updatedAt.toISOString(), replayed: false };
  }, { timeout: 15_000 });
}

export async function reviewStoreSellerIdentity(storeId: string, actorUserId: string, raw: SellerIdentityReviewInput, ownerSnapshot?: StoreOwnerReviewSnapshot) {
  const command = StoreSellerIdentityReviewSchema.parse(raw);
  return prisma.$transaction(async tx => {
    await lockStore(tx, storeId);
    if (ownerSnapshot) await assertStoreOwnerReviewSnapshot(tx, storeId, actorUserId, ownerSnapshot);
    const [store, actor] = await Promise.all([tx.store.findUnique({ where: { id: storeId } }), tx.user.findUnique({ where: { id: actorUserId }, select: { role: true, status: true } })]);
    if (!store || !["PENDING", "ACTIVE"].includes(store.status) || actor?.status !== "ACTIVE" || !["ADMIN", "SUPER_ADMIN"].includes(actor.role)) throw new PlatformError("SELLER_REVIEW_DENIED", "A pending or active store and active administrator are required.", 403);
    const row = await tx.systemSetting.findFirst({ where: { key: { startsWith: prefix(storeId) }, value: { path: ["reference"], equals: command.proposalReference } } });
    if (!row) throw new PlatformError("SELLER_PROPOSAL_NOT_FOUND", "Seller identity proposal was not found.", 404);
    const saved = proposal(row.value);
    if (saved.storeId !== storeId || saved.makerUserId !== store.ownerUserId) throw new PlatformError("SELLER_PROPOSAL_OWNER_CHANGED", "Seller ownership changed; request a fresh owner submission.", 409);
    if (saved.makerUserId === actorUserId || store.ownerUserId === actorUserId) throw new PlatformError("SELLER_INDEPENDENT_REVIEW_REQUIRED", "A separate administrator must review the owner's submission.", 403);
    const submission = await tx.adminActivityLog.findFirst({ where: { actorUserId: saved.makerUserId, action: "CREATE", entityType: "StoreSellerIdentityProposal", entityId: saved.reference, AND: [{ metadata: { path: ["storeId"], equals: storeId } }, { metadata: { path: ["requestHash"], equals: saved.requestHash } }] } });
    if (!submission) throw new PlatformError("SELLER_SUBMISSION_EVIDENCE_INVALID", "The owner's canonical submission evidence is missing.", 409);
    // Resolve under the store lock. Keep the original command on a legacy
    // replay so its recorded hash and audit trail are still verifiable.
    const source = saved.input.sourceEvidenceReference;
    if (saved.status === "PENDING_REVIEW" && command.evidenceReference && command.evidenceReference !== source) {
      throw new PlatformError("SELLER_REVIEW_EVIDENCE_MISMATCH", "The document reference differs from the seller submission. Refresh the page and check the linked evidence.", 409);
    }
    const input = { ...command, evidenceReference: command.evidenceReference ?? source };
    if (saved.status !== "PENDING_REVIEW") {
      if (!saved.review || saved.reviewerUserId !== actorUserId || digest(saved.review) !== digest(input)) throw new PlatformError("SELLER_REVIEW_CONFLICT", "This proposal already has a different review.", 409);
      const reviewAudit = await tx.adminActivityLog.findFirst({ where: { actorUserId, action: "STATUS_CHANGE", entityType: "StoreSellerIdentityProposal", entityId: saved.reference, AND: [{ metadata: { path: ["ownerRequestHash"], equals: saved.requestHash } }, { metadata: { path: ["reviewRequestHash"], equals: digest(input) } }] } });
      if (!reviewAudit || (saved.status === "APPROVED" && !await tx.storeSellerLegalIdentity.findFirst({ where: { storeId, publicReference: saved.identityReference ?? "" } }))) throw new PlatformError("SELLER_REVIEW_EVIDENCE_INVALID", "Canonical review evidence is missing.", 409);
      return { ...saved, updatedAt: row.updatedAt.toISOString(), replayed: true };
    }
    if (row.updatedAt.toISOString() !== input.expectedUpdatedAt) throw new PlatformError("SELLER_REVIEW_STALE", "Refresh this proposal before reviewing.", 409);
    let identityReference: string | undefined;
    if (input.action === "APPROVE") {
      await verifyStoreSellerEvidence(tx, storeId, store.ownerUserId, saved.input.sourceEvidenceReference, saved.input.expectedIdentityReference, "APPROVE");
      const current = await latestIdentity(tx, storeId);
      if (current?.publicReference !== (saved.input.expectedIdentityReference ?? undefined)) throw new PlatformError("SELLER_IDENTITY_STALE", "The seller identity changed after submission; request a new proposal.", 409);
      const start = new Date(saved.input.effectiveFrom), end = saved.input.effectiveUntil ? new Date(saved.input.effectiveUntil) : null;
      if (end && end <= new Date()) throw new PlatformError("SELLER_EFFECTIVE_WINDOW_INVALID", "These seller details have expired. Ask the owner to submit current details.", 422);
      if (current && start <= current.effectiveFrom) throw new PlatformError("SELLER_EFFECTIVE_WINDOW_INVALID", "Ask the owner to submit a start date after the latest approved version began.", 422);
      const overlap = await tx.storeSellerLegalIdentity.findFirst({ where: { storeId, status: "APPROVED", ...(current ? { id: { not: current.id } } : {}), ...(end ? { effectiveFrom: { lt: end } } : {}), OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: start } }] }, select: { id: true } });
      if (overlap) throw new PlatformError("SELLER_IDENTITY_WINDOW_OVERLAP", "Existing seller identity windows overlap; resolve their reviewed authority before approving.", 409);
      if (current && (!current.effectiveUntil || current.effectiveUntil > start)) await tx.storeSellerLegalIdentity.update({ where: { id: current.id }, data: { effectiveUntil: start } });
      identityReference = `SID-${randomUUID().replaceAll("-", "").toUpperCase()}`;
      const fields = saved.input;
      await tx.storeSellerLegalIdentity.create({ data: { storeId, publicReference: identityReference, identityVersion: fields.identityVersion, legalName: fields.legalName, tradingName: fields.tradingName, registrationReference: fields.registrationReference, vatRegistrationStatus: fields.vatRegistrationStatus, vatNumber: fields.vatNumber, countryCode: fields.countryCode, termsReference: fields.termsReference, invoiceClassification: fields.invoiceClassification, status: "APPROVED", effectiveFrom: start, effectiveUntil: end } });
      await bumpStoreCommerceReadinessRevision(tx, storeId);
      await rebuildStorefrontStoreDocument(storeId, tx);
    }
    const reviewed: Proposal = { ...saved, status: input.action === "APPROVE" ? "APPROVED" : "REJECTED", review: input, reviewerUserId: actorUserId, ...(identityReference ? { identityReference } : {}) };
    const updated = await tx.systemSetting.update({ where: { id: row.id }, data: { value: jsonValue(reviewed) } });
    await tx.adminActivityLog.create({ data: { actorUserId, action: "STATUS_CHANGE", entityType: "StoreSellerIdentityProposal", entityId: saved.reference, message: "Independent seller identity review recorded.", metadata: { storeId, action: input.action, identityReference: identityReference ?? null, ownerRequestHash: saved.requestHash, reviewRequestHash: digest(input) } } });
    return { ...reviewed, updatedAt: updated.updatedAt.toISOString(), replayed: false };
  }, { timeout: 15_000 });
}
