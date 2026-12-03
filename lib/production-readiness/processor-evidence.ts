export type ProcessorHeartbeat = {
  observedAt?: string;
  healthy?: boolean;
  readinessBlockers?: string[];
  processors?: { name: string; status: string; itemsRetried?: number }[];
};

const PROCESSOR_SCOPED_BLOCKER_PATTERN = /^(?:PROCESSOR_FAILED_|PROCESSOR_RETRY_BACKLOG_)([A-Z0-9_]+)$/;

function normalizeProcessorBlockerToken(job: string): string {
  return job.replaceAll("-", "_").toUpperCase();
}

/** Keep shared/structural blockers and blockers targeting `requiredJobs`; exclude failures scoped to unrelated processors. */
export function evaluateHeartbeatScopeHealth(
  heartbeat: ProcessorHeartbeat | null | undefined,
  requiredJobs: readonly string[],
  now: Date,
): { fresh: boolean; processorsHealthy: boolean; relevantBlockers: string[]; workerBlocked: boolean; healthy: boolean } {
  const age = heartbeat?.observedAt ? now.getTime() - new Date(heartbeat.observedAt).getTime() : Infinity;
  const fresh = Number.isFinite(age) && age >= 0 && age < 420_000;
  const byName = new Map((heartbeat?.processors ?? []).map((item) => [item.name, item]));
  const processorsHealthy = requiredJobs.every((job) => {
    const entry = byName.get(job);
    return !!entry && ["COMPLETED", "IDLE", "PEER_LEASE"].includes(entry.status) && (entry.itemsRetried ?? 0) === 0;
  });
  const requiredTokens = new Set(requiredJobs.map(normalizeProcessorBlockerToken));
  const allBlockers = heartbeat?.readinessBlockers ?? [];
  const relevantBlockers = allBlockers.filter((blocker) => {
    const match = PROCESSOR_SCOPED_BLOCKER_PATTERN.exec(blocker);
    return !match || requiredTokens.has(match[1]);
  });
  const unrelatedOnlyFailure = heartbeat?.healthy === false && allBlockers.length > 0 && relevantBlockers.length === 0;
  const workerBlocked = relevantBlockers.length > 0 || (heartbeat?.healthy !== true && !unrelatedOnlyFailure);
  const healthy = fresh && processorsHealthy && !workerBlocked;
  return { fresh, processorsHealthy, relevantBlockers, workerBlocked, healthy };
}

/** Preserve shared-dependency safety gates while decoupling unrelated subsystem processor failures. */
export function evaluateProcessorEvidence(heartbeat: ProcessorHeartbeat | undefined, job: string, now: Date) {
  const result = heartbeat?.processors?.find((item) => item.name === job);
  const scoped = evaluateHeartbeatScopeHealth(heartbeat, [job], now);
  const reason = !scoped.fresh
    ? "PROCESSOR_HEARTBEAT_STALE"
    : !scoped.processorsHealthy
      ? "PROCESSOR_FAILED_OR_RETRYING"
      : !scoped.healthy
        ? "PROCESSOR_WORKER_BLOCKED"
        : "PROCESSOR_HEALTHY";
  return {
    healthy: scoped.healthy,
    fresh: scoped.fresh,
    reason,
    cycleStatus: result?.status ?? "NO_CYCLE_RESULT",
    blockers: scoped.relevantBlockers,
  };
}
