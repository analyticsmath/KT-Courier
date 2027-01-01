import { describeApprovedSellerWindow } from "@/lib/storefront/store-publication-readiness";
import Link from "next/link";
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
  const { id } = await params; const store = await prisma.store.findUnique({ where: { id }, select: { name: true, isQaAcceptance: true, ownerUserId: true, status: true } }); if (!store) notFound();
  const state = await getStoreSellerIdentityState(id);
  const [canApprove, canPublish, canReadEvidence] = await Promise.all([
    PERMISSIONS.STORES_APPROVE, PERMISSIONS.LEGAL_DOCUMENTS_PUBLISH, PERMISSIONS.PRIVATE_MEDIA_READ,
  ].map(permissionKey => hasPermission({ userId: user.id, role: user.role, permissionKey })));
  const allowed = canApprove && canPublish;
  const missing = [!canApprove && PERMISSIONS.STORES_APPROVE, !canPublish && PERMISSIONS.LEGAL_DOCUMENTS_PUBLISH].filter(Boolean);
  const reviewIssue = (item: (typeof state.proposals)[number]) => {
    if (store.ownerUserId !== item.makerUserId) return "The store owner changed. Ask the current owner to submit their seller details.";
    if (item.makerUserId === user.id) return "Another authorised administrator must review your submission.";
    if (!["ACTIVE", "PENDING"].includes(store.status)) return "The store must be pending or active before a seller review.";
    return null;
  };
  const approvalIssue = (item: (typeof state.proposals)[number]) => {
    if (item.input.expectedIdentityReference !== (state.currentIdentity?.publicReference ?? null))
      return "A newer seller version was approved. Ask the owner to submit updated details if necessary.";
    if (item.input.effectiveUntil && new Date(item.input.effectiveUntil) <= new Date())
      return "This submission has expired. Ask the owner to submit current details.";
    if (state.currentIdentity && new Date(item.input.effectiveFrom) <= state.currentIdentity.effectiveFrom)
      return "The new version must start after the latest approved version began. Ask the owner to correct the start date.";
    return null;
  };
  const pending = state.proposals.filter(item => item.status === "PENDING_REVIEW" && item.makerUserId === store.ownerUserId);
  const history = state.proposals.filter(item => !pending.includes(item));
  const setupHref = `/admin/stores/${encodeURIComponent(id)}#store-setup`;
  const panel = (item: (typeof state.proposals)[number]) => <OperationalPanel key={item.reference} title={`${item.input.identityVersion} · ${item.status.replaceAll("_", " ")}`}>
      {item.status === "PENDING_REVIEW" && <p className="mb-3 text-sm">
        Submitted {new Date(item.updatedAt).toLocaleString("en-ZA", { timeZone: "Africa/Johannesburg" })} SAST
        {pending.length > 1 && item === pending[0] && " · Most recent submission"}
      </p>}
      <dl className="grid gap-2 break-words sm:grid-cols-2">
        <dt>Legal seller name</dt><dd>{item.input.legalName}</dd>
        <dt>Trading name</dt><dd>{item.input.tradingName ?? "Not supplied"}</dd>
        <dt>Registration reference</dt><dd>{item.input.registrationReference ?? "Not supplied"}</dd>
        <dt>VAT status</dt><dd>{item.input.vatRegistrationStatus === "REGISTERED" ? "Registered" : "Not registered"}</dd>
        <dt>VAT reference</dt><dd>{item.input.vatNumber ?? "Not supplied"}</dd>
        <dt>Receipt classification</dt><dd>{item.input.invoiceClassification === "RECEIPT" ? "Receipt" : "Tax invoice"}</dd>
        <dt>Terms reference</dt><dd>{item.input.termsReference ?? "Not supplied"}</dd>
        <dt>Effective from</dt><dd>{item.input.effectiveFrom}</dd>
        <dt>Effective until</dt><dd>{item.input.effectiveUntil ?? "Open ended"}</dd>
        <dt>Supplied evidence</dt><dd className="min-w-0 break-all">{/^PMO-[a-f0-9-]{36}$/i.test(item.input.sourceEvidenceReference) ? canReadEvidence ? <a className="mt-2 block underline" href={`/api/private-media/${encodeURIComponent(item.input.sourceEvidenceReference)}`}>Download supplied verification document</a> : <p>Document access requires private_media.read. Refer this case to an authorised reviewer.</p> : item.input.sourceEvidenceReference}</dd>
      </dl>
      {item.status === "REJECTED" && item.review?.reason && <p className="mt-3 text-sm">Sent to seller — {item.review.reason}</p>}
      {item.status === "PENDING_REVIEW" && allowed && (reviewIssue(item)
        ? <p>{reviewIssue(item)}</p>
        : <StoreSellerIdentityReview key={item.updatedAt} storeId={id} proposalReference={item.reference}
            updatedAt={item.updatedAt} approvalIssue={approvalIssue(item)} />)}
    </OperationalPanel>;

  return <ProtectedPageFrame><ProtectedPageHeader title="Seller identity review" eyebrow="Store governance" description={store.name} />
    <Link href={setupHref} className="underline underline-offset-4">Back to store setup</Link>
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
    {!pending.length && <p>No submissions from the current owner are waiting for review.{" "}
      <Link className="underline" href={setupHref}>Check remaining store requirements</Link>
    </p>}
    {pending.length > 1 && <p role="status">{pending.length} submissions are awaiting review. Check the latest details before approving a version. Earlier submissions may be outdated.</p>}
    {pending.map(panel)}
    {history.length > 0 && <details>
      <summary className="cursor-pointer py-3 font-semibold">Past decisions and former owner submissions ({history.length})</summary>
      <div className="space-y-4">{history.map(panel)}</div>
    </details>}
  </ProtectedPageFrame>;
}
