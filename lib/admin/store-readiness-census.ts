import { hasCompleteStoreBusinessContact } from "@/lib/storefront/store-business-contact";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { getStoreCommissionReadinessBatch, type StoreCommissionReadiness } from "./store-commission-readiness";
import { getGlobalCommercePolicyRevision } from "./commerce-readiness-revision";
import { readStoreApplicationFollowUpSummaries } from "./store-application-follow-up";
import { describeStoreCheckoutBlockers } from "./store-checkout-blockers";
import { describeStoreCollectionEvidence } from "./store-pickup-readiness";
import { selectStorePickupCandidate } from "@/lib/marketplace-checkout/store-pickup-selection";
import { parseStoreOperatingHours } from "@/lib/qa-acceptance/operating-hours";
import { activePublicStoreDocumentSql, readStoreOfferCounts, noStoreOffers, type StoreOfferCounts } from "@/lib/storefront/sql-store-publication";

const storeSelect = {
  id: true, slug: true, name: true, status: true, isQaAcceptance: true,
  contactName: true, contactEmail: true, contactPhone: true, addressLine1: true, operatingHours: true,
  defaultPickupAddress: true,
  savedAddresses: { where: { type: "PICKUP" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
  ownerUser: { select: { status: true, emailVerifiedAt: true } },
  commerceReadinessRevision: true, checkoutCertification: true,
  storefrontDocument: { select: { storePublicReference: true, publicStatus: true, indexedAt: true, publishedOfferCount: true } },
} satisfies Prisma.StoreSelect;

type CensusStore = Prisma.StoreGetPayload<{ select: typeof storeSelect }>;
export type CensusFilter = "ALL" | "EXCEPTIONS" | "PUBLIC" | "QA" | "DISABLED" | "FOLLOW_UP_DUE";
export type CensusRow = {
  storeId: string; reference: string; slug: string; status: string; isQa: boolean;
  offers: StoreOfferCounts; publicDiscoverable: boolean; certificationAt: string | null; projectionAt: string | null;
  nextContactDate: string | null; followUpDue: boolean;
  contactStatus: string; outreachStatus: string; followUpAssigned: boolean; blockers: string[]; repairHref: string;
};
type Facts = { identity: boolean; operationalPolicy: boolean; commission: boolean; commissionStatus?: StoreCommissionReadiness["status"]; globalRevision: number; offers: StoreOfferCounts; discoverable: boolean; now: Date; followUp?: { assigned: boolean; contactStatus: string; nextContactDate?: string } };

/** Same collection selection and readiness reasons used by the operator cockpit.
 * Public discoverability is separately read from the exact SQL authority, not
 * inferred from a zero-blocker count or a stale ACTIVE projection.
 */
export function classifyCensusStore(store: CensusStore, facts: Facts): CensusRow {
  const pickup = selectStorePickupCandidate(store.id, store.defaultPickupAddress, store.savedAddresses);
  const collection = describeStoreCollectionEvidence(pickup);
  const contactReady = hasCompleteStoreBusinessContact(store);
  const blockers = describeStoreCheckoutBlockers({
    status: store.status, name: store.name, publishedOfferCount: facts.offers.published, offerCounts: facts.offers,
    pickup, certification: store.checkoutCertification,
    operatingHoursConfigured: Boolean(parseStoreOperatingHours(store.operatingHours)),
    businessContactReady: contactReady, hasApprovedSellerIdentity: facts.identity,
    hasActiveOperationalPolicy: facts.operationalPolicy, hasActiveCommissionPlan: facts.commission,
    storeCommerceReadinessRevision: store.commerceReadinessRevision, currentGlobalPolicyRevision: facts.globalRevision,
    isQaAcceptanceStore: store.isQaAcceptance, now: facts.now,
  });
  if (facts.commissionStatus && facts.commissionStatus !== "READY") {
    const reasons: Record<Exclude<StoreCommissionReadiness["status"], "READY">, string> = {
      MISSING: "No seller commission agreement",
      NOT_APPROVED: "Seller commission agreement has not been independently approved",
      APPROVED_NOT_ACTIVE: "Approved seller commission agreement is not activated",
      OUTSIDE_EFFECTIVE_PERIOD: "Seller commission agreement is outside its effective period",
      ENTITLEMENT_MISMATCH: "Paid subscription requires a different commission agreement",
      AGREEMENT_INVALID: "Seller commission terms require review (8–10% merchandise subtotal)",
      AMBIGUOUS: "Multiple eligible seller commission agreements; resolve competing versions",
    };
    blockers.push(reasons[facts.commissionStatus]);
  }
  if (!pickup && store.addressLine1?.trim()) blockers.push("Legacy business address only; select and confirm a collection address");
  if (collection.checkoutPickupConfigured && pickup?.id !== store.defaultPickupAddress?.id) blockers.push("Complete alternative pickup exists; confirm the intended default");
  if (!store.storefrontDocument) blockers.push("Public storefront projection missing");
  else if (store.storefrontDocument.publicStatus !== "ACTIVE") blockers.push("Public storefront projection inactive");
  else if (store.storefrontDocument.publishedOfferCount <= 0) blockers.push("Public storefront projection has no published offers");
  if (store.status === "ACTIVE" && !store.isQaAcceptance && !facts.discoverable && blockers.length === 0) {
    blockers.push("Authoritative public query excludes this store; recheck offer, price, stock and certification");
  }
  if (facts.discoverable && blockers.length) blockers.push("Public query and operator readiness differ; reconcile before declaring readiness");
  return {
    storeId: store.id, reference: store.storefrontDocument?.storePublicReference ?? store.id, slug: store.slug, status: store.status,
    isQa: store.isQaAcceptance, offers: facts.offers, publicDiscoverable: facts.discoverable,
    certificationAt: store.checkoutCertification?.approvedAt?.toISOString() ?? store.checkoutCertification?.preparedAt.toISOString() ?? null,
    projectionAt: store.storefrontDocument?.indexedAt.toISOString() ?? null,
    contactStatus: !contactReady ? "BUSINESS_CONTACT_MISSING" : !store.ownerUser ? "OWNER_NOT_LINKED" : store.ownerUser.emailVerifiedAt ? "OWNER_EMAIL_VERIFIED" : "OWNER_EMAIL_NOT_VERIFIED",
    nextContactDate: facts.followUp?.nextContactDate ?? null,
    followUpDue: Boolean(facts.followUp?.nextContactDate &&
      Date.parse(facts.followUp.nextContactDate + "T00:00:00+02:00") <= facts.now.getTime()),
    outreachStatus: facts.followUp?.contactStatus ?? "NOT_CONTACTED", followUpAssigned: facts.followUp?.assigned ?? false,
    blockers: [...new Set(blockers)], repairHref: `/admin/stores/${encodeURIComponent(store.id)}`,
  };
}

export const CENSUS_FILTERS = ["ALL", "EXCEPTIONS", "PUBLIC", "QA", "DISABLED", "FOLLOW_UP_DUE"] as const;
export function parseCensusFilter(raw: string | null | undefined): CensusFilter {
  return CENSUS_FILTERS.includes(raw as CensusFilter) ? raw as CensusFilter : "EXCEPTIONS";
}
export function matchesCensusFilter(row: CensusRow, filter: CensusFilter): boolean {
  if (filter === "ALL") return true;
  if (filter === "QA") return row.isQa;
  if (filter === "DISABLED") return !row.isQa && row.status === "DISABLED";
  if (filter === "FOLLOW_UP_DUE") return !row.isQa && row.status !== "DISABLED" && row.followUpDue;
  if (filter === "PUBLIC") return !row.isQa && row.publicDiscoverable;
  return !row.isQa && row.status !== "DISABLED" && (!row.publicDiscoverable || row.blockers.length > 0);
}

/** Read-only bounded keyset scan of every store in one consistent DB snapshot.
 * The retained result is one page plus aggregate counts, never contact fields.
 * A timeout fails the entire read rather than returning misleading partial totals.
 */
export async function readStoreReadinessCensus(input: { filter: CensusFilter; page: number; pageSize: number }) {
  const pageSize = Math.max(1, Math.min(250, Math.trunc(input.pageSize) || 25));
  const page = Math.max(1, Math.min(1000000, Math.trunc(input.page) || 1));
  return prisma.$transaction(async (tx) => {
    const now = new Date();
    const [globalRevision, operationalPolicy] = await Promise.all([
      getGlobalCommercePolicyRevision(tx),
      tx.storeOrderOperationalPolicy.findFirst({ where: { status: "ACTIVE", effectiveFrom: { lte: now }, OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: now } }] }, select: { id: true } }),
    ]);
    const counts = { total: 0, qa: 0, disabled: 0, pending: 0, active: 0, suspended: 0, public: 0, exceptions: 0, due: 0 };
    const reasonCounts = new Map<string, number>();
    const rows: CensusRow[] = [];
    let matched = 0;
    let cursor: string | undefined;
    while (true) {
      const stores: CensusStore[] = await tx.store.findMany({ where: cursor ? { id: { gt: cursor } } : {}, orderBy: { id: "asc" }, take: 100, select: storeSelect });
      if (!stores.length) break;
      cursor = stores.at(-1)!.id;
      const ids = stores.map(store => store.id);
      const [identities, commissionPlans, products, publicRows, followUps] = await Promise.all([
        tx.storeSellerLegalIdentity.findMany({ where: { storeId: { in: ids }, status: "APPROVED", effectiveFrom: { lte: now }, OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: now } }] }, select: { storeId: true } }),
        getStoreCommissionReadinessBatch(ids, tx, now),
        readStoreOfferCounts(tx, ids),
        tx.$queryRaw<{ storeId: string }[]>(Prisma.sql`SELECT "storeId" FROM "StorefrontStoreDocument" WHERE "storeId" IN (${Prisma.join(ids)}) AND "publicStatus" = 'ACTIVE' AND "publishedOfferCount" > 0 AND ${activePublicStoreDocumentSql}`),
        readStoreApplicationFollowUpSummaries(ids, tx),
      ]);
      const identityIds = new Set(identities.map(row => row.storeId));
      const publicIds = new Set(publicRows.map(row => row.storeId));
      for (const store of stores) {
        const row = classifyCensusStore(store, { identity: identityIds.has(store.id), operationalPolicy: Boolean(operationalPolicy), commission: commissionPlans.get(store.id)?.ready === true, commissionStatus: commissionPlans.get(store.id)?.status ?? "MISSING", globalRevision, offers: products.get(store.id) ?? noStoreOffers, discoverable: publicIds.has(store.id), now, followUp: followUps.get(store.id) });
        counts.total++;
        if (row.isQa) counts.qa++;
        else if (row.status === "DISABLED") counts.disabled++;
        else {
          if (row.status === "PENDING") counts.pending++;
          else if (row.status === "ACTIVE") counts.active++;
          else if (row.status === "SUSPENDED") counts.suspended++;
          if (matchesCensusFilter(row, "FOLLOW_UP_DUE")) counts.due++;
          if (row.publicDiscoverable) counts.public++;
          if (matchesCensusFilter(row, "EXCEPTIONS")) {
            counts.exceptions++;
            for (const reason of row.blockers) reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
          }
        }
        if (matchesCensusFilter(row, input.filter)) {
          if (matched >= (page - 1) * pageSize && rows.length < pageSize) rows.push(row);
          matched++;
        }
      }
      if (stores.length < 100) break;
    }
    return { asOf: now.toISOString(), counts, reasons: [...reasonCounts].sort((a,b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([reason,count]) => ({ reason, count })), rows, total: matched, page, pageSize };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 45000 });
}

/** Formula-safe CSV for the same authorized, bounded census page. */
export function storeReadinessCensusCsv(rows: readonly CensusRow[], asOf: string): string {
  const cell = (value: unknown) => {
    const raw = String(value ?? "");
    return '"' + (/^[\s]*[=+@-]/.test(raw) || /^[\t\r\n]/.test(raw) ? "'" + raw : raw).replaceAll('"','""') + '"';
  };
  const header = ["checked_at","store_reference","store_id","slug","account_status","qa","public_discoverable","contact_status","outreach_status","follow_up_assigned","last_certification","last_projection","blockers","repair_path","next_contact_sast","follow_up_due","published_offers","searchable_documents","current_offers","stock_ready_offers"];
  const values = rows.map(row => [asOf,row.reference,row.storeId,row.slug,row.status,row.isQa,row.publicDiscoverable,row.contactStatus,row.outreachStatus,row.followUpAssigned,row.certificationAt,row.projectionAt,row.blockers.join("; "),row.repairHref,row.nextContactDate,row.followUpDue,row.offers.published,row.offers.searchable,row.offers.current,row.offers.sellable]);
  return [header,...values].map(row => row.map(cell).join(",")).join("\r\n") + "\r\n";
}
