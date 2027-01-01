import { storeEditVersion } from "@/lib/storefront/store-edit-version";
import { describeApprovedSellerWindow } from "@/lib/storefront/store-publication-readiness";
import { readOwnerReviewRequest } from "@/lib/admin/store-application-follow-up";
import { StoreProfileSubmission } from "@/components/store/StoreProfileSubmission";
import { StoreSellingTerritoryEditor } from "@/components/store/StoreSellingTerritoryEditor";
import { readStoreTerritory } from "@/lib/services/store-selling-territory.service";
import { StoreBrandingUploader } from "@/components/store/StoreBrandingUploader";
import { prisma } from "@/lib/db/prisma";
import { ProfileAvatar } from "@/components/forms/ProfileAvatar";
import { requireBusinessPage } from "@/lib/client-platform/business-auth";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { StoreProfileForm } from "@/components/forms/StoreProfileForm";
import { StorePickupAddressManager } from "@/components/store/StorePickupAddressManager";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { getCurrentUser } from "@/lib/auth/current-user";
import { getStoreProfile } from "@/lib/services/profiles.service";
import { getStorePickupAddress } from "@/lib/services/store-addresses.service";
import { StoreSellerIdentityForm } from "@/components/store/StoreSellerIdentityForm";
import { getStoreSellerIdentityState } from "@/lib/services/store-seller-identity.service";
import { StoreOnboardingStatusBanner } from "@/components/store/StoreOnboardingStatusBanner";
import { getStoreOnboardingByStoreId } from "@/lib/services/store-onboarding.service";
import { parseStoreOperatingHours } from "@/lib/qa-acceptance/operating-hours";

export const metadata: Metadata = { title: "Store settings" };

export default async function StoreProfilePage({ searchParams }: { searchParams?: Promise<{ storeId?: string }> } = {}) {
  const { storeId } = (await searchParams) ?? {};
  const access = await requireBusinessPage("/store/profile", storeId);
  const context = access.store.id;
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  const [review, profile, pickupState, onboarding, evidenceDocuments] = await Promise.all([
    access.owner ? readOwnerReviewRequest(context, access.user.id) : null,
    getStoreProfile(user.id, context),
    getStorePickupAddress(user.id, "settings", context),
    access.owner ? getStoreOnboardingByStoreId(access.store.id) : Promise.resolve(null),
    access.owner ? prisma.privateMediaObject.findMany({
      where: { ownerType: "STORE", ownerId: access.store.id, purpose: "STORE_VERIFICATION_DOCUMENT", status: "READY" },
      select: { publicReference: true, createdAt: true }, orderBy: [{ createdAt: "desc" }, { id: "asc" }], take: 100,
    }) : Promise.resolve([]),
  ]);
  const territory = access.owner ? await readStoreTerritory(user.id, context) : null;
  const avatar = await prisma.user.findUnique({
    where: { id: user.id },
    select: { avatarMediaReference: true },
  });
  const sellerIdentity = access.owner ? await getStoreSellerIdentityState(access.store.id, user.id) : null;
  const defaultValues = {
    storeName: profile?.store?.name ?? profile?.storeProfile?.storeName ?? "",
    contactPerson:
      profile?.store ? profile.store.contactName ?? "" : profile?.storeProfile?.contactPerson ?? profile?.user.name ?? "",
    businessPhone: profile?.store ? profile.store.contactPhone ?? "" : profile?.storeProfile?.businessPhone ?? "",
    businessEmail: profile?.store ? profile.store.contactEmail ?? "" : profile?.storeProfile?.businessEmail ?? "",
    addressLine1: profile?.store?.address.addressLine1 ?? "",
    addressLine2: profile?.store?.address.addressLine2 ?? "",
    city: profile?.store?.address.city ?? "",
    province: profile?.store?.address.province ?? "",
    postalCode: profile?.store?.address.postalCode ?? "",
    operatingHours:
      profile?.store?.operatingHours ??
      parseStoreOperatingHours((access.store as { operatingHours?: unknown }).operatingHours),
  };
  const now = new Date();
  const latest = sellerIdentity?.proposals.find(item =>
    item.makerUserId === user.id && item.input.expectedIdentityReference === (sellerIdentity.currentIdentity?.publicReference ?? null) &&
    (item.status !== "PENDING_REVIEW" || !item.input.effectiveUntil || new Date(item.input.effectiveUntil) > now));
  // Copy only details supplied by the signed-in owner for this store.
  const approved = sellerIdentity?.currentIdentity;
  const approvedSubmission = approved && sellerIdentity.proposals.find(item =>
    item.makerUserId === user.id && item.status === "APPROVED" && item.identityReference === approved.publicReference);
  const previous = latest?.input ?? approvedSubmission?.input;
  const sellerForm = sellerIdentity && <StoreSellerIdentityForm key={context + ":" + (latest?.reference ?? approved?.publicReference ?? "first")}
    approvedStart={approved?.effectiveFrom.toISOString()}
    storeId={context} currentReference={sellerIdentity.currentIdentity?.publicReference ?? null}
    storeName={defaultValues.storeName}
    previous={previous ? {
      legalName: previous.legalName, tradingName: previous.tradingName, registrationReference: previous.registrationReference,
      vatRegistrationStatus: previous.vatRegistrationStatus, vatNumber: previous.vatNumber,
      invoiceClassification: previous.invoiceClassification, termsReference: previous.termsReference,
    } : undefined}
    existingEvidence={evidenceDocuments.map(item => ({ publicReference: item.publicReference, uploadedAt: item.createdAt.toISOString() }))} />;
  return (
    <ProtectedPageFrame>
      <ProtectedPageHeader
        eyebrow="Store account"
        title="Store settings"
        description="Update your store information, contact details, photos and collection address."
      />
      {review && <StoreProfileSubmission key={review.expectedEventId ?? context} storeId={context} state={review} />}
      <StoreOnboardingStatusBanner storeId={context} onboarding={onboarding} />
      <OperationalPanel title="Your profile image">
        <ProfileAvatar hasAvatar={!!avatar?.avatarMediaReference} />
      </OperationalPanel>
      <OperationalPanel title="Store photos"><StoreBrandingUploader key={context} storeId={context} /></OperationalPanel>
      {sellerIdentity && <div id="seller-identity" className="scroll-mt-24">
        <OperationalPanel title="Legal seller identity">
          {sellerIdentity.currentIdentity && <p>Latest approved version · {sellerIdentity.currentIdentity.identityVersion} · {describeApprovedSellerWindow(sellerIdentity.currentIdentity)}</p>}
          {latest?.status === "REJECTED" && <p role="status" className="mb-4 font-semibold">Review feedback — {latest.review?.reason ?? "Check your details and submit a correction."}</p>}
          {latest?.status === "PENDING_REVIEW" && <p role="status" className="mb-4">Seller identity submitted for independent review. You can continue setting up your store while you wait.</p>}
          {latest?.status === "PENDING_REVIEW" || (!latest && sellerIdentity.currentIdentity && (!sellerIdentity.currentIdentity.effectiveUntil || sellerIdentity.currentIdentity.effectiveUntil > now))
            ? <details><summary className="cursor-pointer py-3 font-semibold">Submit updated seller details</summary>{sellerForm}</details>
            : sellerForm}
          {!!sellerIdentity.proposals.length && <details className="mt-4">
            <summary className="cursor-pointer py-3 font-semibold">Submission history</summary>
            <ul className="space-y-2">{sellerIdentity.proposals.map(item => <li key={item.reference}>
              {item.input.identityVersion} · {item.status.replaceAll("_", " ")}
              {item.status === "REJECTED" && item.review?.reason && <p>Review feedback — {item.review.reason}</p>}
              {/^PMO-[a-f0-9-]{36}$/.test(item.input.sourceEvidenceReference) && <a className="ml-3 underline" href={`/api/private-media/${encodeURIComponent(item.input.sourceEvidenceReference)}`}>Download submitted document</a>}
            </li>)}</ul>
          </details>}
        </OperationalPanel>
      </div>}
      <div id="business-profile">
      <OperationalPanel
        title="Store identity"
        description="These details identify your business and its main contact. Your login email is shown separately."
        padding="compact"
      >
        <StoreProfileForm
          key={context}
          storeId={context}
          showReviewLink={Boolean(review)}
          version={profile?.store ? storeEditVersion(profile.store, "profile") : undefined}
          defaultValues={defaultValues}
          userEmail={profile?.user.email ?? ""}
        />
      </OperationalPanel>
      </div>
      {territory && <OperationalPanel title="Selling territory"><StoreSellingTerritoryEditor key={context} storeId={context} initial={territory}/></OperationalPanel>}
      <div id="pickup-address">
        <OperationalPanel
          title="Pickup address"
          description="The saved address is used by the existing store delivery request workflow."
          padding="compact"
        >
        <StorePickupAddressManager
          key={context}
          endpoint={`/api/store/pickup-address?storeId=${encodeURIComponent(context)}`}
          pickupAddress={pickupState?.pickupAddress ?? null}
          legacyAddress={{
            storeName: profile?.store?.name,
            contactName: profile?.store?.contactName,
            contactPhone: profile?.store?.contactPhone,
            line1: profile?.store?.address.addressLine1,
            line2: profile?.store?.address.addressLine2,
            city: profile?.store?.address.city,
            province: profile?.store?.address.province,
            postalCode: profile?.store?.address.postalCode,
            country: profile?.store?.address.country,
          }}
        />
        </OperationalPanel>
      </div>
    </ProtectedPageFrame>
  );
}
