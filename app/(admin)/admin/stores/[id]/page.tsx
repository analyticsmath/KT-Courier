import { StoreOwnerGoLivePanel } from "@/components/admin/StoreOwnerGoLivePanel";
import { getStoreSellerIdentityState } from "@/lib/services/store-seller-identity.service";
import { storeEditVersion } from "@/lib/storefront/store-edit-version";
import { accountApprovalBlockers, accountRemedies } from "@/lib/admin/store-account-readiness";
import { countIndexedCheckoutOffers } from "@/lib/admin/indexed-checkout-offers";
import { selectEligibleSellableOffersForStore } from "@/lib/admin/store-sellable-offer-proof";
import { hasCompleteStoreBusinessContact } from "@/lib/storefront/store-business-contact";
import Link from "next/link";
import { Prisma } from "@prisma/client";
import { activePublicStoreDocumentSql, projectionOfferRows, readStoreOfferCounts, noStoreOffers } from "@/lib/storefront/sql-store-publication";
import { evaluateLiveCommerceActivation } from "@/lib/runtime/commercial-release-authority.server";
import { isStoreCheckoutCertificationCurrent } from "@/lib/storefront/store-publication-readiness";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/db/prisma";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { hasPermission } from "@/lib/auth/permissions";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { getStoreDetail } from "@/lib/services/admin-stores.service";
import { getStorePickupAddressForStore } from "@/lib/services/store-addresses.service";
import { vendorReviewChecklist } from "@/lib/admin/vendor-review-checklist";
import { getStoreCommissionReadiness } from "@/lib/admin/store-commission-readiness";
import { readStoreApplicationFollowUp } from "@/lib/admin/store-application-follow-up";
import { StoreApplicationFollowUpPanel } from "@/components/admin/StoreApplicationFollowUpPanel";
import { StoreBusinessContactEditor } from "@/components/admin/StoreBusinessContactEditor";
import { StoreOperatingHoursEditor } from "@/components/admin/StoreOperatingHoursEditor";
import { formatStoreOperatingHoursSummary, parseStoreOperatingHours, storefrontHours } from "@/lib/qa-acceptance/operating-hours";
import { StoreAccountApproval } from "@/components/admin/StoreAccountApproval";
import { StoreAccountStatusActions } from "@/components/admin/StoreAccountStatusActions";
import { StoreCheckoutCertificationPanel } from "@/components/admin/StoreCheckoutCertificationPanel";
import { StorePickupAddressManager } from "@/components/store/StorePickupAddressManager";
import { StoreRecommendationEditor } from "@/components/admin/StoreRecommendationEditor";
import { StoreRepairCockpit, type StoreRepairGateItem } from "@/components/admin/StoreRepairCockpit";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
import { getGlobalCommercePolicyRevision } from "@/lib/admin/commerce-readiness-revision";
import { describeStoreCheckoutBlockers, offerReadinessReason } from "@/lib/admin/store-checkout-blockers";
import { classifySellerRegistration } from "@/lib/admin/seller-identity-display";
import { QaSandboxBanner } from "@/components/qa-acceptance/QaSandboxBanner";
import { diagnoseStoreOffersSellability } from "@/lib/admin/store-offer-diagnostics.service";
import { StoreOfferDiagnosticsPanel } from "@/components/admin/StoreOfferDiagnosticsPanel";

export const metadata: Metadata = { title: "Vendor account dossier" };

function fact(label: string, value: string | null | undefined) {
  return <div className="min-w-0 border-b pb-3"><dt className="text-sm text-[var(--kt-text-muted)]">{label}</dt><dd className="mt-1 break-words text-sm font-medium">{value?.trim() || "Not supplied"}</dd></div>;
}
function date(value: Date | null | undefined) {
  return value ? new Intl.DateTimeFormat("en-ZA", { dateStyle: "medium" }).format(value) : "Not recorded";
}

export default async function AdminStoreDossier({ params, searchParams }: { params: Promise<{ id: string }>; searchParams?: Promise<{ offerPage?: string }> }) {
  const admin = await requireAdminPagePermission(PERMISSIONS.STORES_READ);
  const { id } = await params;
  const offerPage = (await searchParams)?.offerPage;
  const [store, canApprove, canReadOrders, canUpdate, canReviewSeller, canManagePricing, canReadCommission, canRecommend, canReadPackages, canManagePackages] = await Promise.all([
    getStoreDetail(id),
    hasPermission({ userId: admin.id, role: admin.role, permissionKey: PERMISSIONS.STORES_APPROVE }),
    hasPermission({ userId: admin.id, role: admin.role, permissionKey: PERMISSIONS.ORDERS_READ }),
    hasPermission({ userId: admin.id, role: admin.role, permissionKey: PERMISSIONS.STORES_UPDATE }),
    hasPermission({ userId: admin.id, role: admin.role, permissionKey: PERMISSIONS.LEGAL_DOCUMENTS_READ }),
    hasPermission({ userId: admin.id, role: admin.role, permissionKey: PERMISSIONS.PRICING_MANAGE }),
    hasPermission({ userId: admin.id, role: admin.role, permissionKey: PERMISSIONS.COMMISSION_PLANS_READ }),
    hasPermission({ userId: admin.id, role: admin.role, permissionKey: PERMISSIONS.STORES_FEATURE }),
    hasPermission({ userId: admin.id, role: admin.role, permissionKey: PERMISSIONS.COMMERCIAL_CONFIGURATION_READ }),
    hasPermission({ userId: admin.id, role: admin.role, permissionKey: PERMISSIONS.COMMERCIAL_CONFIGURATION_MANAGE }),
  ]);
  if (!store) notFound();
  const followUp = await readStoreApplicationFollowUp(id);
  const canOperateCertification = canApprove && canReadOrders;
  const isCertifiableStatus = store.status === "PENDING" || store.status === "ACTIVE";
  const now = new Date();
  const [storefront, countsByStore, catalogOfferCount, legalSeller, negotiatedRateCount, commissionReadiness, certification, pickupState, globalPolicyRevision, activeOperationalPolicy, qaStoreFlag, offerDiagnostics, publicRows, activation, sellerStatus, proofOffers, indexedOffers, pendingSeller] = await Promise.all([
    prisma.storefrontStoreDocument.findUnique({ where: { storeId: id }, select: { publicStatus: true, publishedOfferCount: true, indexedAt: true } }),
    readStoreOfferCounts(prisma, [id]),
    prisma.storeCatalogOffer.count({ where: { storeId: id } }),
    canReviewSeller ? prisma.storeSellerLegalIdentity.findFirst({ where: { storeId: id, status: "APPROVED", effectiveFrom: { lte: now }, OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: now } }] }, orderBy: { effectiveFrom: "desc" }, select: { legalName: true, tradingName: true, registrationReference: true, vatRegistrationStatus: true, identityVersion: true, publicReference: true, vatNumber: true, invoiceClassification: true, termsReference: true, effectiveFrom: true, effectiveUntil: true } }) : Promise.resolve(null),
    canManagePricing ? prisma.personalizedDeliveryRate.count({ where: { ownerType: "STORE", ownerId: id, status: "ACTIVE" } }) : Promise.resolve(0),
    getStoreCommissionReadiness(id, prisma, now),
    prisma.storeCheckoutCertification.findUnique({
      where: { storeId: id }, select: {
        status: true, revision: true, preparedAt: true, approvedAt: true, expiresAt: true,
        preparedByUserId: true, ownerApproved: true, approvedByUserId: true,
        pickupAddressId: true, pickupFingerprint: true, coverageRegionId: true,
        routeEvidenceReference: true, routeEvidenceDigest: true,
        checkoutEvidenceReference: true, checkoutEvidenceDigest: true,
        evidenceType: true, engineProofReference: true, engineProofDigest: true,
        engineProofSuiteSha: true, policyFingerprint: true, stageResults: true,
        sourceCommerceReadinessRevision: true, globalPolicyRevision: true,
        proofOfferReference: true, proofPriceVersionReference: true, proofMetadata: true,
      },
    }),
    getStorePickupAddressForStore(id),
    getGlobalCommercePolicyRevision(),
    prisma.storeOrderOperationalPolicy.findFirst({
      where: {
        status: "ACTIVE",
        effectiveFrom: { lte: now },
        OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: now } }],
      },
      select: { id: true },
    }),
    prisma.store.findUnique({ where: { id }, select: { isQaAcceptance: true } }),
    diagnoseStoreOffersSellability(id, { page: offerPage, now }),
    prisma.$queryRaw<Array<{ present: boolean }>>(Prisma.sql`SELECT EXISTS (SELECT 1 FROM "StorefrontStoreDocument" WHERE "storeId" = ${id} AND "publicStatus" = 'ACTIVE' AND ${activePublicStoreDocumentSql}) AS present`).catch(() => null),
    evaluateLiveCommerceActivation(process.env).catch(() => null),
    prisma.storeSellerLegalIdentity.findFirst({ where: { storeId: id, status: "APPROVED", effectiveFrom: { lte: now }, OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: now } }] }, select: { id: true } }),
    selectEligibleSellableOffersForStore(prisma, id, now),
    prisma.$queryRaw<Array<{ offerId: string; priceVersionId: string; stocked: boolean | null }>>(projectionOfferRows(id)),
    canReviewSeller && store.ownerUser ? prisma.systemSetting.findFirst({
      where: {
        key: { startsWith: `store_seller_identity_proposal:${id}:` },
        value: { path: ["status"], equals: "PENDING_REVIEW" },
        AND: [{ value: { path: ["makerUserId"], equals: store.ownerUser.id } }],
      },
      select: { id: true },
    }) : null,
  ]);
  const indexedCheckoutOffers = countIndexedCheckoutOffers(proofOffers, indexedOffers);
  const offerCounts = countsByStore.get(id) ?? noStoreOffers;
  const publishedOfferCount = offerCounts.published;
  const owner = store.ownerUser;
  const pickupCandidate = pickupState?.pickupAddress ?? null;
  const hasActiveOperationalPolicy = Boolean(activeOperationalPolicy);
  const hasActiveCommissionPlan = commissionReadiness?.status === "READY";
  const hasApprovedSellerIdentity = Boolean(sellerStatus);

  const checkoutFacts = {
    status: store.status,
    name: store.name,
    publishedOfferCount, offerCounts, indexedCheckoutOffers,
    pickup: pickupCandidate,
    certification,
    operatingHoursConfigured: Boolean(parseStoreOperatingHours(store.operatingHours)),
    businessContactReady: hasCompleteStoreBusinessContact(store),
    hasApprovedSellerIdentity,
    hasActiveOperationalPolicy,
    hasActiveCommissionPlan,
    storeCommerceReadinessRevision: store.commerceReadinessRevision ?? 1,
    currentGlobalPolicyRevision: globalPolicyRevision,
    isQaAcceptanceStore: Boolean(qaStoreFlag?.isQaAcceptance),
    now,
  };
  const blockers = describeStoreCheckoutBlockers(checkoutFacts);

  const projectedVisible = publicRows ? publicRows[0]?.present === true : null;
  const isPubliclyVisible = projectedVisible === true;
  const eligible = !qaStoreFlag?.isQaAcceptance && blockers.length === 0;
  const payableScope = activation ? Boolean(activation.publicCheckoutExposed && activation.storeCardAllowed) : null;
  const certificationReady = isStoreCheckoutCertificationCurrent(checkoutFacts);
  if (eligible && projectedVisible === false) blockers.push("Eligible records are not currently discoverable in the public storefront projection. Reconcile the projection before opening checkout.");
  if (projectedVisible === null) blockers.push("Public storefront query unavailable; discoverability could not be checked.");
  const sellerRegistrationSummary = classifySellerRegistration(legalSeller);

  const ownerApprovalAvailable = admin.role === "SUPER_ADMIN" && canOperateCertification && canReviewSeller &&
    !qaStoreFlag?.isQaAcceptance && isCertifiableStatus;
  const sellerReviewState = ownerApprovalAvailable ? await getStoreSellerIdentityState(id, owner?.id ?? null) : null;
  const sellerProposal = sellerReviewState?.proposals.find(item => item.status === "PENDING_REVIEW") ?? null;
  const sellerProposalEligible = Boolean(sellerProposal && sellerProposal.makerUserId !== admin.id &&
    sellerProposal.input.expectedIdentityReference === (sellerReviewState?.currentIdentity?.publicReference ?? null) &&
    new Date(sellerProposal.input.effectiveFrom) <= now &&
    (!sellerProposal.input.effectiveUntil || new Date(sellerProposal.input.effectiveUntil) > now) &&
    (!sellerReviewState?.currentIdentity || new Date(sellerProposal.input.effectiveFrom) > sellerReviewState.currentIdentity.effectiveFrom));
  const approvedEvidence = sellerReviewState?.proposals.find(item => item.identityReference === legalSeller?.publicReference && item.status === "APPROVED");
  const savedHours = storefrontHours(parseStoreOperatingHours(store.operatingHours));
  const coverage = ownerApprovalAvailable && certificationReady && certification?.coverageRegionId
    ? await prisma.deliveryRegion.findUnique({ where: { id: certification.coverageRegionId }, select: { name: true } })
    : null;
  function evidenceLink(reference: string | undefined) {
    if (!reference) return <span>Review recorded seller evidence separately if needed.</span>;
    return /^PMO-[a-f0-9-]{36}$/i.test(reference)
      ? <a className="font-medium underline underline-offset-4" href={`/api/private-media/${encodeURIComponent(reference)}`}>Open supplied verification document</a>
      : <span className="break-all">{reference}</span>;
  }
  const accountIssues = accountApprovalBlockers(store);
  const contactReady = hasCompleteStoreBusinessContact(store);
  const gates: StoreRepairGateItem[] = [
    {
      key: "contact", category: "IDENTITY", title: "Business contacts",
      ready: contactReady,
      explanation: contactReady ? "Business contact details are on file." : "Confirm the business contact name, email and phone with the store owner.",
      actionHref: canUpdate ? "#business-contacts" : "#business-registration",
      actionLabel: canUpdate ? "Edit contacts" : "View contacts",
    },
    {
      key: "account", category: "IDENTITY", title: "Business account",
      ready: store.status === "ACTIVE",
      explanation: store.status === "ACTIVE" ? "The vendor has access to the store workspace."
        : store.status !== "PENDING" ? "Review the account status before opening the store."
        : !owner || owner.status !== "ACTIVE" || !owner.emailVerifiedAt ? "The owner needs an active account and verified email."
        : !contactReady ? "Check that the owner has a reachable business email or phone. Complete the remaining contact fields for checkout."
        : "Check the owner and contact details. You can approve this account before products are ready.",
      actionHref: "#business-account",
      actionLabel: canApprove && store.status === "PENDING" ? "Review account" : "View account",
    },
    {
      key: "identity",
      category: "IDENTITY",
      title: "Seller Legal Identity",
      ready: hasApprovedSellerIdentity,
      explanation: pendingSeller ? "The seller submitted details for review. Check the linked document and record your decision."
        : hasApprovedSellerIdentity ? (canReviewSeller ? sellerRegistrationSummary.explanation : "Approved seller details on file.")
        : "No current approval. Ask the owner to open Store settings → Legal seller identity to check their submission.",
      actionHref: ownerApprovalAvailable ? "#seller-review" : canReviewSeller ? `/admin/stores/${encodeURIComponent(id)}/seller-identity` : undefined,
      actionLabel: pendingSeller ? "Review submission" : "View seller identity",
    },
    {
      key: "collection",
      category: "COLLECTION",
      title: "Courier pickup address",
      ready: Boolean(pickupCandidate && store.pickupReadiness.checkoutPickupConfigured && store.pickupReadiness.missing.length === 0),
      explanation: store.pickupReadiness.checkoutPickupConfigured && store.pickupReadiness.missing.length === 0
        ? "Complete address with street, suburb, province, postal code, and geocoded coordinates."
        : store.pickupReadiness.missing.join("; ") || "Incomplete pickup collection address.",
      actionHref: canUpdate && pickupState ? "#manage-pickup-address" : "#business-registration",
      actionLabel: canUpdate && pickupState ? "Edit pickup address" : "View pickup details",
    },
    {
      key: "hours",
      category: "COLLECTION",
      title: "Trading and collection hours",
      ready: Boolean(parseStoreOperatingHours(store.operatingHours)),
      explanation: formatStoreOperatingHoursSummary(store.operatingHours).summary ?? "Confirm trading and pickup times with the owner and save the actual schedule.",
      actionHref: "#trading-hours",
      actionLabel: "Review hours",
    },
    {
      key: "settlement",
      category: "SETTLEMENT",
      title: "Store commission",
      ready: hasActiveCommissionPlan,
      explanation: hasActiveCommissionPlan
        ? `Active approved commission policy (${canReadCommission ? commissionReadiness?.planReference ?? "standard" : "details restricted"})`
        : commissionReadiness?.status === "APPROVED_NOT_ACTIVE" ? "The agreement is approved. Activate it to use it for new orders."
        : commissionReadiness?.status === "NOT_APPROVED" ? "Check the agreed rate and approve the draft."
        : commissionReadiness?.status === "OUTSIDE_EFFECTIVE_PERIOD" ? "Check the start and end dates. Replace an expired agreement before opening checkout."
        : "The store needs an active commission agreement.",
      actionHref: !canReadCommission ? undefined : commissionReadiness?.planId
        ? `/admin/commission-plans/${encodeURIComponent(commissionReadiness.planId)}`
        : `/admin/commission-plans?storeId=${encodeURIComponent(id)}`,
      actionLabel: "Configure Commission",
    },
    {
      key: "catalog",
      category: "CATALOG",
      title: "Products, stock and delivery packaging",
      ready: indexedCheckoutOffers > 0,
      explanation: indexedCheckoutOffers > 0
        ? `${indexedCheckoutOffers} searchable offer(s) match checkout checks for price, stock and any required packaging.`
        : offerReadinessReason(offerCounts, indexedCheckoutOffers),
      actionHref: offerDiagnostics ? "#offer-diagnostics" : `/admin/stores/${encodeURIComponent(id)}/readiness`,
      actionLabel: "Review products",
    },
    {
      key: "policy",
      category: "POLICY",
      title: "Operational Policy",
      ready: hasActiveOperationalPolicy,
      explanation: hasActiveOperationalPolicy
        ? "Active platform operational policy recorded and in effect."
        : "Set an active order policy for marketplace stores.",
      actionHref: "/admin/store-order-policies",
      actionLabel: "Operational Policies",
    },
    {
      key: "certification",
      category: "CERTIFICATION",
      title: "Checkout approval",
      ready: certificationReady,
      explanation: !isCertifiableStatus
        ? `Unavailable while store status is ${store.status}.`
        : certificationReady
          ? "Checkout approval matches the current pickup, offer and policies."
          : "Run the checkout check and approve the result once the store details are correct.",
      actionHref: ownerApprovalAvailable ? "#owner-approval" : "#checkout-certification",
      actionLabel: ownerApprovalAvailable ? "Review and go live" : !canOperateCertification || !isCertifiableStatus ? "Inspect Certification" : "Certify Checkout",
    },
  ];

  const summary = vendorReviewChecklist({
    hasOwner: Boolean(owner),
    ownerActive: owner?.status === "ACTIVE",
    ownerEmailVerified: Boolean(owner?.emailVerifiedAt),
    hasBusinessContact: hasCompleteStoreBusinessContact(store),
    hasPickupAddress: store.pickupReadiness.checkoutPickupConfigured && store.pickupReadiness.missing.length === 0,
    hasApprovedSellerIdentity,
    publishedOfferCount,
    indexedCheckoutOffers,
    storefrontActive: isPubliclyVisible,
  });
  return <ProtectedPageFrame>
    <ProtectedPageHeader title={store.name} description={`Store account · ${store.status.toLowerCase()} · joined ${date(store.createdAt)}`} />
    {qaStoreFlag?.isQaAcceptance ? (
      <QaSandboxBanner
        persona="QA Acceptance Store"
        ctaHref="/admin/qa-acceptance"
        ctaLabel="QA Control Center"
        description="This vendor store is enrolled in the isolated QA acceptance lane. Normal account, seller-identity, catalog, and sandbox certification reviews validate workflow mechanics for private /shop/qa testing only and never grant commercial /shop eligibility."
        nonWithdrawable
      />
    ) : null}
    <Link href="/admin/stores" className="inline-flex min-h-11 items-center text-sm font-semibold underline underline-offset-4">Back to stores</Link>
    <StoreRepairCockpit storeId={store.id} storeName={store.name} isPubliclyVisible={isPubliclyVisible} eligibility={eligible} payableScope={payableScope} ownerReviewHref={ownerApprovalAvailable ? "#owner-approval" : undefined} projectionStatus={projectedVisible === null ? "Unknown" : storefront?.publicStatus ?? "Not projected"} projectionIndexedAt={storefront?.indexedAt?.toISOString()} blockers={blockers} gates={gates} />
    {ownerApprovalAvailable && <div id="owner-approval" className="scroll-mt-24">
      <OperationalPanel title="Review store for launch" description="Review the business facts once, then approve and open checkout. The system runs the technical checks for you.">
        <div className="space-y-6">
          {store.status === "PENDING" && <p className="text-sm">Still setting up the shop? <Link href="#business-account" className="font-medium underline underline-offset-4">Approve account access only</Link> so the vendor can complete onboarding without opening checkout.</p>}
          <section aria-labelledby="owner-business-review">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 id="owner-business-review" className="font-semibold">Business and owner</h3>
              <Link href="#business-contacts" className="text-sm font-medium underline">Edit business contacts</Link>
            </div>
            <dl className="mt-3 grid gap-3 sm:grid-cols-2">
              {fact("Store", store.name)}
              {fact("Owner", owner?.name)}
              {fact("Owner email", owner?.email)}
              {fact("Email verification", owner?.emailVerifiedAt ? "Verified" : "Not verified")}
              {fact("Contact person", store.contactName)}
              {fact("Business email", store.contactEmail)}
              {fact("Business phone", store.contactPhone)}
              {fact("Account status", store.status === "ACTIVE" ? "Active" : "Awaiting approval")}
            </dl>
          </section>
          <section id="seller-review" className="scroll-mt-24" aria-labelledby="owner-seller-review">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 id="owner-seller-review" className="font-semibold">Seller identity and evidence</h3>
              <Link href={`/admin/stores/${encodeURIComponent(id)}/seller-identity`} className="text-sm font-medium underline">All submissions and decisions</Link>
            </div>
            {legalSeller && <div className="mt-3 space-y-3">
              <p className="text-sm font-medium">Current approved identity · {legalSeller.identityVersion}</p>
              <dl className="grid gap-3 sm:grid-cols-2">
                {fact("Legal seller", legalSeller.legalName)}
                {fact("Trading name", legalSeller.tradingName)}
                {fact("Registration", legalSeller.registrationReference ?? "Not supplied")}
                {fact("VAT status", legalSeller.vatRegistrationStatus)}
                {fact("VAT reference", legalSeller.vatNumber)}
                {fact("Receipt classification", legalSeller.invoiceClassification)}
                {fact("Effective from", date(legalSeller.effectiveFrom))}
                {fact("Effective until", legalSeller.effectiveUntil ? date(legalSeller.effectiveUntil) : "Open ended")}
              </dl>
              <p className="text-sm">{evidenceLink(approvedEvidence?.input.sourceEvidenceReference)}</p>
            </div>}
            {sellerProposal ? <div className="mt-4 space-y-3">
              <p className="text-sm font-medium">Latest pending submission · {sellerProposal.input.identityVersion}</p>
              <dl className="grid gap-3 sm:grid-cols-2">
                {fact("Legal seller", sellerProposal.input.legalName)}
                {fact("Trading name", sellerProposal.input.tradingName)}
                {fact("Registration reference", sellerProposal.input.registrationReference ?? "Not supplied")}
                {fact("VAT status", sellerProposal.input.vatRegistrationStatus)}
                {fact("VAT reference", sellerProposal.input.vatNumber)}
                {fact("Receipt classification", sellerProposal.input.invoiceClassification)}
                {fact("Terms reference", sellerProposal.input.termsReference)}
                {fact("Effective from", sellerProposal.input.effectiveFrom)}
                {fact("Effective until", sellerProposal.input.effectiveUntil ?? "Open ended")}
              </dl>
              <p className="text-sm">{evidenceLink(sellerProposal.input.sourceEvidenceReference)}</p>
              {!sellerProposalEligible && <p className="text-sm">This submission is not eligible for immediate approval. Review the submission history or request corrected details.</p>}
            </div> : !legalSeller && <p className="mt-2 text-sm">Ask the store owner to submit their seller details and a verification document from Store settings.</p>}
          </section>
          <section aria-labelledby="owner-collection-review">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 id="owner-collection-review" className="font-semibold">Collection and delivery</h3>
              <div className="flex flex-wrap gap-4 text-sm font-medium">
                <Link href="#manage-pickup-address" className="underline">Edit collection address</Link>
                <Link href="#trading-hours" className="underline">Edit hours</Link>
              </div>
            </div>
            <dl className="mt-3 grid gap-3 sm:grid-cols-2">
              {fact("Saved collection address", pickupCandidate ? [pickupCandidate.line1, pickupCandidate.line2, pickupCandidate.city, pickupCandidate.province, pickupCandidate.postalCode, pickupCandidate.country].filter(Boolean).join(", ") : null)}
              {fact("Map confirmation", store.pickupReadiness.checkoutPickupConfigured && !store.pickupReadiness.missing.length ? "Recorded" : store.pickupReadiness.missing.join("; ") || "Not confirmed")}
              <div className="min-w-0 border-b pb-3">
                <dt className="text-sm text-[var(--kt-text-muted)]">Trading and collection hours</dt>
                <dd className="mt-1 text-sm font-medium">{savedHours ? <>
                  {savedHours.rows.map(row => <div key={row.days} className="flex flex-wrap justify-between gap-x-4"><span>{row.days}</span><span>{row.time}</span></div>)}
                  <p className="mt-1 text-xs">South African time</p>
                  {store.operatingHours?.collectionWindowNote && <p className="mt-2 font-normal">{store.operatingHours.collectionWindowNote}</p>}
                </> : "Not supplied"}</dd>
              </div>
              {fact("Delivery coverage", coverage?.name ?? "Automatically checked against the saved location when approving")}
              {fact("Commission", commissionReadiness?.ready ? "Current approved agreement" : "Requires review — see settlement readiness below")}
              {fact("Products", `${proofOffers.length} eligible offer(s); ${publishedOfferCount} published`)}
            </dl>
          </section>
          <StoreOwnerGoLivePanel storeId={id}
            expected={{ ownerId: owner?.id ?? null, status: store.status === "PENDING" ? "PENDING" : "ACTIVE", updatedAt: store.updatedAt.toISOString(), storeRevision: store.commerceReadinessRevision, globalRevision: globalPolicyRevision }}
            proposal={sellerProposal ? { reference: sellerProposal.reference, updatedAt: sellerProposal.updatedAt, version: sellerProposal.input.identityVersion, eligible: sellerProposalEligible } : null}
            hasCurrentSeller={hasApprovedSellerIdentity} alreadyLive={eligible && isPubliclyVisible && payableScope === true} />
        </div>
      </OperationalPanel>
    </div>}
    {pendingSeller && hasApprovedSellerIdentity && <Link className="underline" href={`/admin/stores/${encodeURIComponent(id)}/seller-identity`}>Review updated seller details</Link>}
    {canRecommend && !qaStoreFlag?.isQaAcceptance && <OperationalPanel title="Recommended store" description="Set organic placement order. This does not activate checkout or purchase advertising. Only stores with a current checkout approval appear publicly.">
      <StoreRecommendationEditor storeId={store.id} initialRank={store.recommendedRank} active={store.status === "ACTIVE"} />
    </OperationalPanel>}

    {canUpdate && <div id="business-contacts" className="scroll-mt-24"><OperationalPanel title="Business contacts" description="Save the owner-confirmed contact name, email and phone for marketplace readiness."><StoreBusinessContactEditor key={id} version={storeEditVersion(store, "contacts")} storeId={id} initial={{ contactName: store.contactName, contactEmail: store.contactEmail, contactPhone: store.contactPhone }} /></OperationalPanel></div>}
    <OperationalPanel title="Application follow-up" description="Assign an administrator and privately record owner contact and next steps.">
      <StoreApplicationFollowUpPanel key={followUp.lastEventId ?? "initial"} storeId={id} current={followUp} canRequest={isCertifiableStatus && Boolean(owner)} canUpdate={canUpdate} actorId={admin.id} isSuperAdmin={admin.role === "SUPER_ADMIN"} />
    </OperationalPanel>
    <div id="business-account" className="scroll-mt-24"><OperationalPanel title="Review before business account approval" description="Business account approval verifies owner registration, verified email, and reachable business contact so the vendor can prepare onboarding. Public shop listing stays closed until seller identity, collection readiness, catalog moderation, and real-source checkout capability certification pass.">
      <div className="grid gap-3 sm:grid-cols-2">
        {summary.map(item => <div key={item.key} className="rounded-lg border p-4">
          <p className="text-sm font-semibold">{item.title} — {item.ready ? "Recorded" : "Needs review"}</p>
          <p className="mt-2 text-sm">{item.explanation}</p>
        </div>)}
      </div>
      {canApprove && store.status === "PENDING" ? <div className="mt-5 border-t pt-5">{accountIssues.length ? <div className="space-y-2">
          <h3 className="font-semibold">Before approving this account</h3>
          <ul className="list-disc pl-5">{accountIssues.map(code => <li key={code}>{accountRemedies[code]}</li>)}</ul>
          {accountIssues.includes("BUSINESS_CONTACT_MISSING") && canUpdate && <a className="inline-block underline" href="#business-contacts">Edit business contacts</a>}
        </div> : <StoreAccountApproval key={store.updatedAt.toISOString()} storeId={store.id} expectedUpdatedAt={store.updatedAt.toISOString()} />}</div> : null}
      {canApprove && store.status !== "PENDING" ? <div className="mt-5 border-t pt-5"><StoreAccountStatusActions key={store.updatedAt.toISOString()} expectedUpdatedAt={store.updatedAt.toISOString()} storeId={store.id} status={store.status} /></div> : null}
    </OperationalPanel></div>
    <div id="settlement-readiness" className="scroll-mt-24"><OperationalPanel title="Marketplace settlement readiness" description="Check the store’s commission before opening checkout. Catalog publication and vendor account approval do not authorise seller deductions.">
      {!canReadCommission ? <p className="text-sm">Finance permission is required to review marketplace commission plans.</p> :
        <div className="space-y-3">
          <p role="status" className="text-sm font-semibold">
            {commissionReadiness?.status === "READY" ? "The approved commission plan is active."
              : commissionReadiness?.status === "MISSING" ? "Prepare a new commission plan for this store"
              : commissionReadiness?.status === "APPROVED_NOT_ACTIVE" ? "Commission plan approved but not activated"
              : commissionReadiness?.status === "OUTSIDE_EFFECTIVE_PERIOD" ? "Check the commission dates. A future plan starts on its effective date. An expired agreement needs a new plan."
              : commissionReadiness?.status === "ENTITLEMENT_MISMATCH" ? "Subscription entitlement does not match an effective approved plan"
              : commissionReadiness?.status === "AMBIGUOUS" ? "Multiple active plans overlap. Finance must resolve the competing agreements."
              : commissionReadiness?.status === "AGREEMENT_INVALID" ? "The active agreement does not meet the approved 8–10% subtotal policy."
              : "Open the commission plan to approve or activate it"}
          </p>
          {commissionReadiness?.planReference ? <p className="text-sm">Policy reference: {commissionReadiness.planReference}</p> : null}
          {!commissionReadiness?.ready && publishedOfferCount > 0
            ? <p className="text-sm">This store has {publishedOfferCount} published offer(s), but checkout settlement is blocked until the policy is ready.</p>
            : null}
          <div className="flex flex-wrap gap-4 text-sm font-semibold">
            {commissionReadiness?.planId
              ? <Link className="underline underline-offset-4" href={`/admin/commission-plans/${encodeURIComponent(commissionReadiness.planId)}`}>Review this commission plan</Link>
              : <Link className="underline underline-offset-4" href={`/admin/commission-plans?storeId=${encodeURIComponent(id)}`}>Prepare commission plan for this store</Link>}
            {commissionReadiness?.status === "OUTSIDE_EFFECTIVE_PERIOD" && (
              <Link className="underline underline-offset-4" href={`/admin/commission-plans?storeId=${encodeURIComponent(id)}`}>Prepare a replacement plan for this store</Link>
            )}
            <Link className="underline underline-offset-4" href="/admin/commission-plans">View commission policies</Link>
          </div>
          <p className="text-xs text-[var(--kt-text-muted)]">Check the agreed rate and dates before activating the plan.</p>
        </div>}
    </OperationalPanel></div>
    <div id="collection-coverage" className="scroll-mt-24"><OperationalPanel title="Collection and courier preflight" description="Check this store's saved courier pickup against active operating coverage. This does not certify an end-to-end destination route or marketplace payment.">
      <p className="text-sm">The preflight identifies missing pickup configuration, mapping, covered pickup regions and active courier-service support.</p>
      <Link className="mt-3 inline-flex min-h-11 items-center text-sm font-semibold underline underline-offset-4" href={`/admin/stores/${encodeURIComponent(id)}/readiness`}>Run operational pickup preflight</Link>
    </OperationalPanel></div>
    {canUpdate && pickupState ? (
      <div id="manage-pickup-address" className="scroll-mt-24">
      <OperationalPanel title="Manage collection address" description="Enter the store's confirmed collection address. Changing a live collection point requires fresh route and checkout review.">
          <StorePickupAddressManager pickupAddress={pickupState.pickupAddress}
            endpoint={`/api/admin/stores/${encodeURIComponent(id)}/pickup-address`}
            legacyAddress={{ storeName: store.name, contactName: store.contactName, contactPhone: store.contactPhone,
              line1: store.addressLine1, line2: store.addressLine2, city: store.city, province: store.province,
              postalCode: store.postalCode, country: store.country }} />
        </OperationalPanel>
      </div>
    ) : null}
    <div id="trading-hours" className="scroll-mt-24">
    <OperationalPanel title="Trading and collection hours" description="Record the store owner's actual trading and collection schedule. Saving hours does not authorize checkout.">
      {canUpdate ? <StoreOperatingHoursEditor key={id} version={storeEditVersion(store, "hours")} storeId={store.id} initialHours={store.operatingHours} /> : (
        <p className="text-sm">{formatStoreOperatingHoursSummary(store.operatingHours).summary ?? "Trading hours have not been supplied."}</p>
      )}
    </OperationalPanel>
    </div>
    <div id="checkout-certification" className="scroll-mt-24">
      <OperationalPanel title="Checkout and delivery"
        description="Check the current pickup, route and a published product before opening checkout.">
        {!isCertifiableStatus ? (
          <div className="space-y-2 text-sm">
            <p className="font-semibold text-amber-800">
              Checkout certification is unavailable while the store account status is {store.status}.
            </p>
            <p className="text-[var(--kt-text-soft)]">
              Current certification record: {certification?.status ?? "NOT_SUBMITTED"}
              {certification?.revision != null ? ` · revision ${certification.revision}` : ""}.
            </p>
          </div>
        ) : !canOperateCertification ? (
          <div className="space-y-2 text-sm">
            <p className="font-semibold text-amber-800">
              Read-only view: preparing or approving checkout certification requires both{" "}
              <code className="font-mono">stores.approve</code> and{" "}
              <code className="font-mono">orders.read</code> permissions (missing:{" "}
              {[
                !canApprove ? "stores.approve" : null,
                !canReadOrders ? "orders.read" : null,
              ]
                .filter(Boolean)
                .join(", ")}
              ).
            </p>
            <p className="text-[var(--kt-text-soft)]">
              Current certification status: <span className="font-semibold">{certification?.status ?? "NOT_SUBMITTED"}</span>
              {certification?.evidenceType ? ` · ${certification.evidenceType}` : ""}
              {certification?.proofOfferReference ? ` · Proof offer: ${certification.proofOfferReference}` : ""}
            </p>
          </div>
        ) : (
          <StoreCheckoutCertificationPanel
            key={`${store.id}:${certification?.revision ?? "new"}:${certification?.status ?? "none"}:${store.commerceReadinessRevision}:${globalPolicyRevision}:${certificationReady}`}
            storeId={store.id}
            initial={certification}
            currentAdminUserId={admin.id}
            isSuperAdmin={admin.role === "SUPER_ADMIN"}
            initialNeedsRenewal={certification?.status === "APPROVED" && !certificationReady}
          />
        )}
      </OperationalPanel>
    </div>
    <div id="business-registration" className="scroll-mt-24"><OperationalPanel title="Business registration" description="Business, contact and collection details as currently recorded in the store account.">
      <dl className="grid gap-4 sm:grid-cols-2">
        {fact("Registered store name", store.name)}
        {fact("Store profile name", owner?.storeProfile?.storeName)}
        {fact("Contact person", store.contactName || owner?.storeProfile?.contactPerson)}
        {fact("Business email", store.contactEmail || owner?.storeProfile?.businessEmail)}
        {fact("Business phone", store.contactPhone || owner?.storeProfile?.businessPhone)}
        {fact("Address", [store.addressLine1, store.addressLine2, store.city, store.province, store.postalCode, store.country].filter(Boolean).join(", "))}
        {fact("Default pickup reference", store.defaultPickupAddressId ? "Recorded — inspect checkout pickup selection" : "Not configured")}
        {fact("Usable saved pickup", store.pickupReadiness.checkoutPickupConfigured ? "Courier pickup recorded" : "Missing or incomplete pickup record")}
        {fact("Collection evidence gaps", store.pickupReadiness.missing.join("; ") || "No postal/map evidence gaps detected; route and business readiness still require verification")}
        {fact("Store slug", store.slug)}
      </dl>
    </OperationalPanel></div>
    <div id="catalog-readiness" className="space-y-4 scroll-mt-24">
    {offerDiagnostics ? (
      <div id="offer-diagnostics" className="scroll-mt-24">
        <StoreOfferDiagnosticsPanel report={offerDiagnostics}
          canSignPackages={admin.role === "SUPER_ADMIN" && canReadPackages && canManagePackages && !offerDiagnostics.isQaAcceptance} canRefresh={canOperateCertification && store.status === "ACTIVE"} />
      </div>
    ) : null}
    <OperationalPanel title="Account owner" description="Account identity and access facts. A seller's legal approval remains separately governed.">
      <dl className="grid gap-4 sm:grid-cols-2">
        {fact("Account owner", owner?.name)}
        {fact("Owner email", owner?.email)}
        {fact("Owner phone", owner?.phone)}
        {fact("User status", owner?.status)}
        {fact("Email verification", owner?.emailVerifiedAt ? date(owner.emailVerifiedAt) : "Not verified")}
        {fact("Account created", date(owner?.createdAt))}
      </dl>
    </OperationalPanel>
    <OperationalPanel title="Seller compliance and catalog" description="Review account access, seller identity and product publication records.">
      <dl className="grid gap-4 sm:grid-cols-2">
        {fact("Legal seller", !canReviewSeller ? "Requires legal-document access" : legalSeller?.legalName ?? "Not approved")}
        {fact("Trading name", !canReviewSeller ? "Restricted" : legalSeller?.tradingName)}
        {fact("Registration reference", !canReviewSeller ? "Restricted" : sellerRegistrationSummary.shortStatusLabel)}
        {fact("VAT registration", !canReviewSeller ? "Restricted" : legalSeller?.vatRegistrationStatus)}
        {fact("Catalog offers", String(catalogOfferCount))}
        {fact("Published offers", String(publishedOfferCount))}
        {fact("Searchable documents", String(offerCounts.searchable))}
        {fact("Current searchable offers", String(offerCounts.current))}
        {fact("Offers with sufficient stock", String(offerCounts.sellable))}
        {fact("Indexed offers eligible for checkout proof", String(indexedCheckoutOffers))}
        {fact("Public storefront status", storefront?.publicStatus ?? "Not projected")}
        {fact("Delivery orders recorded", String(store.orderCount))}
      </dl>
      <div className="mt-4 flex flex-wrap gap-5 text-sm font-semibold">
        {canReviewSeller ? <Link href={`/admin/stores/${encodeURIComponent(id)}/seller-identity`} className="underline underline-offset-4">Review seller evidence</Link> : null}
        <Link href={`/admin/stores/${encodeURIComponent(id)}/readiness`} className="underline underline-offset-4">Operational readiness &amp; preflight</Link>
        {canManagePricing ? <Link href={`/admin/pricing?storeId=${encodeURIComponent(id)}`} className="underline underline-offset-4">Store-specific delivery pricing ({negotiatedRateCount} active)</Link> : null}
        {admin.role === "SUPER_ADMIN" ? <Link href={`/admin/business-support/${encodeURIComponent(id)}`} className="underline underline-offset-4">Business support</Link> : null}
      </div>
    </OperationalPanel>
    </div>
  </ProtectedPageFrame>;
}
