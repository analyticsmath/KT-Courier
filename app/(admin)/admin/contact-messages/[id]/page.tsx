import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ProtectedPageHeader } from "@/components/protected-v2/surfaces/ProtectedPageHeader";
import { AdministrationPanel } from "@/components/protected-v2/admin/AdministrationRoutePrimitives";
import { Badge } from "@/components/ui/Badge";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { getContactMessage } from "@/lib/services/admin-contact.service";
import { hasPermission } from "@/lib/auth/permissions";
import { SpecialistDeliveryReview } from "@/components/admin/SpecialistDeliveryReview";
import { SPECIALIST_DELIVERY_TYPES, SPECIALIST_DECISIONS } from "@/lib/validation/contact";
import { ContactMessageStatusUpdate } from "@/components/admin/ContactMessageStatusUpdate";
import { formatDateTime } from "@/lib/utils/formatters";
import { ContactMessageStatus } from "@/types/db";

export const metadata: Metadata = { title: "Contact Message" };

const STATUS_VARIANT: Record<ContactMessageStatus, "blue" | "green" | "amber" | "slate"> = {
  [ContactMessageStatus.NEW]: "blue",
  [ContactMessageStatus.READ]: "amber",
  [ContactMessageStatus.RESPONDED]: "green",
  [ContactMessageStatus.ARCHIVED]: "slate",
};

export default async function AdminContactMessageDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const user = await requireAdminPagePermission(PERMISSIONS.CONTACTS_READ);
  const canUpdate = await hasPermission({ userId: user.id, role: user.role, permissionKey: PERMISSIONS.CONTACTS_UPDATE });

  const { id } = await params;
  const message = await getContactMessage(id);
  if (!message) notFound();

  return (
    <div className="space-y-6 max-w-2xl">
      <div className="flex items-center gap-2 text-sm text-[var(--kt-text-muted)]">
        <Link href="/admin/contact-messages" className=" transition-colors">
          Contact Messages
        </Link>
        <span>/</span>
        <span className="text-[var(--kt-ink-navy)] font-semibold">{message.name}</span>
      </div>

      <ProtectedPageHeader
        eyebrow="Message"
        title={message.name}
        description={`${message.email}${message.phone ? " · " + message.phone : ""}`}
      />

      {/* Message details */}
      <AdministrationPanel>
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-2">
            <Badge variant={STATUS_VARIANT[message.status]}>
              {message.status.charAt(0) + message.status.slice(1).toLowerCase()}
            </Badge>
            <span className="text-xs text-[var(--kt-text-muted)]">
              {formatDateTime(message.createdAt instanceof Date ? message.createdAt.toISOString() : String(message.createdAt))}
            </span>
          </div>
          <span className="text-xs text-[var(--kt-text-muted)] capitalize">
            {message.enquiryType.replace(/_/g, " ")}
          </span>
        </div>

        <div className="bg-[var(--kt-cool-gray)] rounded-xl px-4 py-4">
          <p className="text-sm text-[var(--kt-ink-navy)] whitespace-pre-wrap leading-relaxed">
            {message.message}
          </p>
        </div>

        {message.phone && (
          <p className="text-xs text-[var(--kt-text-muted)] mt-3">
            Phone: <span className="text-[var(--kt-ink-navy)] font-medium">{message.phone}</span>
          </p>
        )}
      </AdministrationPanel>

      {message.specialistDelivery && <AdministrationPanel>
        <h2 className="font-extrabold mb-4">Specialist delivery review</h2>
        <dl className="grid gap-3 text-sm sm:grid-cols-2">
          {[
            ["Service", SPECIALIST_DELIVERY_TYPES[message.specialistDelivery.kind]],
            ["Collection locality", message.specialistDelivery.collectionLocality],
            ["Destination locality", message.specialistDelivery.destinationLocality],
            ["Preferred SAST date", message.specialistDelivery.collectionDate ?? "Not specified"],
            ["Load units", message.specialistDelivery.pieceCount],
            ["Estimated weight (kg)", message.specialistDelivery.totalWeightKg],
            ["Dimensions / volume", message.specialistDelivery.dimensions],
            ["Frequency", message.specialistDelivery.frequency ?? "One-off / not specified"],
            ["Decision", message.specialistDecision ? SPECIALIST_DECISIONS[message.specialistDecision] : "Pending individual review"],
          ].map(([label, value]) => <div key={label}><dt className="font-semibold">{label}</dt><dd className="break-words">{value}</dd></div>)}
        </dl>
        {message.specialistReviewNote && <div className="my-4"><p className="font-semibold text-sm">Latest review · {message.specialistReviewedAt ? formatDateTime(message.specialistReviewedAt.toISOString()) : ""}</p><p className="whitespace-pre-wrap text-sm">{message.specialistReviewNote}</p></div>}
        {canUpdate && message.status !== ContactMessageStatus.ARCHIVED && <SpecialistDeliveryReview key={message.specialistReviewVersion} id={message.id} version={message.specialistReviewVersion} current={message.specialistDecision} />}
      </AdministrationPanel>}
      {/* Status update */}
      {canUpdate && <AdministrationPanel>
        <h2 className="text-sm font-extrabold text-[var(--kt-ink-navy)] mb-4">Update status</h2>
        <ContactMessageStatusUpdate
          messageId={message.id}
          currentStatus={message.status}
        />
      </AdministrationPanel>}
    </div>
  );
}
