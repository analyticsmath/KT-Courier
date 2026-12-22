import { ProcessorOperationsManager } from "@/components/admin/ProcessorOperationsManager";
import { OperationalPanel, ProtectedPageFrame, ProtectedPageHeader } from "@/components/protected-v2";
import { requireAdminPagePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permission-keys";
import { getProcessorInventory } from "@/lib/processors/processor-service";
import { getOperationsBacklogSnapshot } from "@/lib/services/operations-backlog.service";
import { getPaymentObservabilitySnapshot } from "@/lib/services/payment-observability.service";

export const dynamic = "force-dynamic";

export default async function ProcessorsPage() {
  await requireAdminPagePermission(PERMISSIONS.PROCESSORS_READ);
  const [inventory, paymentMetrics, backlog] = await Promise.all([
    getProcessorInventory().catch(() => null),
    getPaymentObservabilitySnapshot().catch(() => null),
    getOperationsBacklogSnapshot().catch(() => null),
  ]);

  return (
    <ProtectedPageFrame>
      <ProtectedPageHeader
        eyebrow="Operations"
        title="Processor operations"
        description="Review processor health, lease ownership and run history. Configure controlled dry-runs and authorized executions."
      />

      {paymentMetrics ? (
        <OperationalPanel
          title="Payment, webhook & 24h expiry backlog"
          description="Live source-backed counters for Paystack webhooks, unresolved attempts, open reconciliation cases, and overdue unpaid bookings."
        >
          <dl className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6 text-sm">
            <div><dt className="text-xs text-[var(--kt-text-muted)]">Pending webhooks</dt><dd className="text-lg font-bold">{paymentMetrics.pendingPaystackWebhooks}</dd></div>
            <div><dt className="text-xs text-[var(--kt-text-muted)]">Failed webhooks</dt><dd className="text-lg font-bold">{paymentMetrics.failedPaystackWebhooks}</dd></div>
            <div><dt className="text-xs text-[var(--kt-text-muted)]">Oldest webhook age</dt><dd className="text-lg font-bold">{paymentMetrics.oldestPendingWebhookAgeSeconds === null ? "—" : `${paymentMetrics.oldestPendingWebhookAgeSeconds}s`}</dd></div>
            <div><dt className="text-xs text-[var(--kt-text-muted)]">Unresolved attempts</dt><dd className="text-lg font-bold">{paymentMetrics.unresolvedPaystackAttempts}</dd></div>
            <div><dt className="text-xs text-[var(--kt-text-muted)]">Open recon cases</dt><dd className="text-lg font-bold">{paymentMetrics.openPaymentReconciliationCases}</dd></div>
            <div><dt className="text-xs text-[var(--kt-text-muted)]">Overdue unpaid / open</dt><dd className="text-lg font-bold">{paymentMetrics.pendingParcelOrdersOverdue} / {paymentMetrics.pendingParcelOrdersWithinWindow}</dd></div>
          </dl>
        </OperationalPanel>
      ) : <OperationalPanel title="Payment backlog unavailable"><p role="alert" className="text-sm">Payment and expiry counters could not be read. Do not interpret this as zero outstanding work.</p></OperationalPanel>}
      <OperationalPanel title="Cross-domain operations backlog" description="Read-only source counters and age signals. Attention indicates an operational investigation, not a failed payment or authorization decision. Reload for current evidence.">
        {backlog ? <>
          <p className="text-sm text-[var(--kt-text-muted)]">Observed {new Intl.DateTimeFormat("en-ZA", { dateStyle: "medium", timeStyle: "medium", timeZone: "Africa/Johannesburg" }).format(new Date(backlog.observedAt))} SAST</p>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {backlog.rows.map(row => <article key={row.id} className="rounded-lg border border-[var(--kt-border)] p-3">
              <h3 className="font-semibold text-sm">{row.label}</h3>
              <p className="text-lg font-bold">{row.count === null ? "Unavailable" : row.count}</p>
              <p className="text-sm font-medium">{row.state === "ATTENTION" ? "Needs attention" : row.state === "CLEAR" ? "No matching records" : row.state === "PENDING" ? "Pending work" : "Evidence unavailable"}</p>
              <p className="text-xs text-[var(--kt-text-muted)]">Oldest age: {row.oldestAgeSeconds === null ? "Not available" : row.oldestAgeSeconds < 3600 ? `${Math.floor(row.oldestAgeSeconds / 60)} min` : `${Math.floor(row.oldestAgeSeconds / 3600)} hr`}</p>
              <p className="mt-2 text-xs text-[var(--kt-text-muted)]">{row.description}</p>
            </article>)}
          </div>
        </> : <p role="alert" className="text-sm">The source backlog could not be read. No clearance indication is available.</p>}
      </OperationalPanel>

      {inventory ? <ProcessorOperationsManager processors={inventory} /> : <OperationalPanel title="Processor inventory unavailable"><p role="alert" className="text-sm">Run and lease evidence could not be loaded. Reload before making an operational decision.</p></OperationalPanel>}
    </ProtectedPageFrame>
  );
}
