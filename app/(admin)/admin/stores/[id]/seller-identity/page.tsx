import { describeApprovedSellerWindow } from "@/lib/storefront/store-publication-readiness";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/db/prisma";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { hasPermission } from "@/lib/auth/permissions";
import { getStoreSellerIdentityState } from "@/lib/services/store-seller-identity.service";
import { StoreSellerIdentityReview } from "@/components/admin/StoreSellerIdentityReview";
import { QaSandboxBanner } from "@/components/qa-acceptance/QaSandboxBanner";
import { ProtectedPageFrame } from "@/components/protected-v2/surfaces/ProtectedPageFrame";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
export default async function StoreSellerIdentityPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireAdminPagePermission(PERMISSIONS.STORES_READ); await requireAdminPagePermission(PERMISSIONS.LEGAL_DOCUMENTS_READ);
  const { id } = await params; const store = await prisma.store.findUnique({ where: { id }, select: { name: true, isQaAcceptance: true } }); if (!store) notFound();
  const state = await getStoreSellerIdentityState(id);
  const [canApprove, canPublish, canReadEvidence] = await Promise.all([
    PERMISSIONS.STORES_APPROVE, PERMISSIONS.LEGAL_DOCUMENTS_PUBLISH, PERMISSIONS.PRIVATE_MEDIA_READ,
  ].map(permissionKey => hasPermission({ userId: user.id, role: user.role, permissionKey })));
  const allowed = canApprove && canPublish;
  const missing = [!canApprove && PERMISSIONS.STORES_APPROVE, !canPublish && PERMISSIONS.LEGAL_DOCUMENTS_PUBLISH].filter(Boolean);
  const hasPending = state.proposals.some(item => item.status === "PENDING_REVIEW");
  return <ProtectedPageFrame><ProtectedPageHeader title="Seller identity review" eyebrow="Store governance" description={store.name} />
    {store.isQaAcceptance ? (
      <QaSandboxBanner
        persona="QA Acceptance Seller"
        ctaHref="/admin/qa-acceptance"
        ctaLabel="QA Control Center"
        description="This seller identity review tests standard workflow mechanics for an isolated QA acceptance store. Approving this record unlocks QA sandbox testing at /shop/qa only and does not satisfy genuine commercial seller eligibility."
        nonWithdrawable
      />
    ) : null}
    <OperationalPanel title="Latest approved version"><p>{state.currentIdentity ? `${state.currentIdentity.identityVersion} · ${state.currentIdentity.legalName} · ${describeApprovedSellerWindow(state.currentIdentity)}` : "No approved seller identity."}</p><p>Approval applies to the recorded effective window. Commercial policy approval remains a separate checkout requirement.</p></OperationalPanel>
    {!allowed && <p>Read-only review. Missing permissions for a seller decision: {missing.join(", ")}.</p>}
    {!hasPending && <p>No owner submissions are awaiting review. The owner can submit a new declaration under Store settings → Legal seller identity.</p>}
    {state.proposals.map(item => <OperationalPanel key={item.reference} title={`${item.input.identityVersion} · ${item.status.replaceAll("_", " ")}`}>
      <dl className="grid gap-2 break-words sm:grid-cols-2"><dt>Legal seller name</dt><dd>{item.input.legalName}</dd><dt>Trading name</dt><dd>{item.input.tradingName ?? "Not supplied"}</dd><dt>Registration reference</dt><dd>{item.input.registrationReference ?? "Not supplied"}</dd><dt>VAT status</dt><dd>{item.input.vatRegistrationStatus}</dd><dt>VAT reference</dt><dd>{item.input.vatNumber ?? "Not supplied"}</dd><dt>Receipt classification</dt><dd>{item.input.invoiceClassification}</dd><dt>Terms reference</dt><dd>{item.input.termsReference ?? "Not supplied"}</dd><dt>Effective from</dt><dd>{item.input.effectiveFrom}</dd><dt>Effective until</dt><dd>{item.input.effectiveUntil ?? "Open ended"}</dd><dt>Supplied evidence</dt><dd>{item.input.sourceEvidenceReference}{/^PMO-[a-f0-9-]{36}$/.test(item.input.sourceEvidenceReference) ? canReadEvidence ? <a className="mt-2 block underline" href={`/api/private-media/${encodeURIComponent(item.input.sourceEvidenceReference)}`}>Download supplied verification document</a> : <p>Document access requires private_media.read. Refer this case to an authorised reviewer.</p> : null}</dd></dl>
      {item.status === "PENDING_REVIEW" && allowed ? <StoreSellerIdentityReview storeId={id} proposalReference={item.reference} updatedAt={item.updatedAt} /> : null}
    </OperationalPanel>)}
  </ProtectedPageFrame>;
}
