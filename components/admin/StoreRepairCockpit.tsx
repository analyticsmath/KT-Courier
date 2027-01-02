import Link from "next/link";
import { OperationalPanel } from "@/components/protected-v2/surfaces/OperationalPanel";
import { ProtectedStatus } from "@/components/protected-v2/feedback/ProtectedStatus";

export type StoreRepairGateItem = {
  key: string;
  category: "IDENTITY" | "COLLECTION" | "SETTLEMENT" | "CATALOG" | "POLICY" | "CERTIFICATION";
  title: string;
  ready: boolean;
  explanation: string;
  actionHref?: string;
  actionLabel?: string;
};

export type StoreRepairCockpitProps = {
  storeId: string;
  storeName: string;
  isPubliclyVisible: boolean;
  blockers: string[];
  eligibility?: boolean;
  payableScope?: boolean | null;
  ownerReviewHref?: string;
  projectionStatus?: string;
  projectionIndexedAt?: string;
  gates: StoreRepairGateItem[];
};

export function StoreRepairCockpit({
  storeName,
  isPubliclyVisible,
  blockers,
  gates,
  eligibility,
  payableScope,
  ownerReviewHref,
  projectionStatus,
  projectionIndexedAt,
}: StoreRepairCockpitProps) {
  const readyCount = gates.filter((g) => g.ready).length;
  const totalCount = gates.length;
  const ready = isPubliclyVisible && eligibility !== false && blockers.length === 0
    && readyCount === totalCount && payableScope === true;
  const remaining = gates.filter(gate => !gate.ready);
  const complete = gates.filter(gate => gate.ready);
  const status = ready ? "PUBLICLY READY" : remaining.length ? "SETUP IN PROGRESS"
    : payableScope === false ? "MARKETPLACE PAYMENTS PAUSED" : "REVIEW CHECKOUT";

  function checklist(items: StoreRepairGateItem[]) {
    return <ul className="divide-y divide-[var(--kt-border)]">
      {items.map(item => <li key={item.key} className="flex flex-col gap-2 py-4 sm:flex-row sm:items-center sm:justify-between sm:gap-8">
        <div className="min-w-0">
          <h3 className="font-semibold">{item.title}</h3>
          <p className="mt-1 break-words text-sm text-[var(--kt-text-muted)]">{item.explanation}</p>
        </div>
        {item.actionHref && item.actionLabel && <Link href={item.actionHref}
          className="inline-flex min-h-11 shrink-0 items-center text-sm font-semibold text-[var(--kt-brand-blue)] underline underline-offset-4">
          {item.actionLabel}
        </Link>}
      </li>)}
    </ul>;
  }

  return <div id="store-setup" className="scroll-mt-24"><OperationalPanel
    title="Store setup"
    description={ready ? storeName + " is listed. Delivery and payment options depend on the customer’s order and address."
      : projectionStatus === "Unknown" ? "The public listing could not be checked. Refresh to try again."
      : isPubliclyVisible ? storeName + " is listed. Check payment availability and the remaining items below."
      : storeName + " is not listed in the public shop."}
    action={<ProtectedStatus label={status} tone={ready ? "success" : "warning"} />}>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="text-sm font-semibold">{readyCount} of {totalCount} checks complete</p>
      {ownerReviewHref && <Link href={ownerReviewHref} className="min-h-11 inline-flex items-center text-sm font-semibold underline underline-offset-4">Review store for launch</Link>}
    </div>
    {remaining.length > 0 && checklist(remaining)}
    {complete.length > 0 && <details className="mt-3">
      <summary className="cursor-pointer py-3 font-semibold">Completed checks ({complete.length})</summary>
      {checklist(complete)}
    </details>}
    {payableScope === false && <p className="py-3 text-sm">Marketplace payments are paused for the platform. Check payment settings before taking orders.</p>}
    {payableScope == null && <p className="py-3 text-sm">Payment availability could not be confirmed.</p>}
    <details className="mt-2" open={!remaining.length && blockers.length > 0}>
      <summary className="cursor-pointer py-3 font-semibold">Publication details</summary>
      {blockers.length > 0 && <ul className="list-disc space-y-1 pl-5 text-sm">
        {blockers.map((blocker, index) => <li key={index}>{blocker}</li>)}
      </ul>}
      <p className="mt-3 text-sm">Directory status · {projectionStatus === "Unknown" ? "Unknown" : isPubliclyVisible ? "Listed" : "Not listed"}</p>
      {projectionIndexedAt && <p className="text-sm">Last listing update · {projectionIndexedAt}</p>}
    </details>
  </OperationalPanel></div>;
}
