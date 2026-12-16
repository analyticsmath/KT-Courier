import type { Capability } from "./contracts";

export type ReadinessResponsibility = "DEVELOPMENT" | "DEPLOYMENT" | "BUSINESS_OPERATIONS";

/** Classification is explanatory only: never modifies commercial admission,
 * independent review, release authorization or per-entity checkout checks. */
export function classifyReadinessResponsibility(entry: Capability): ReadinessResponsibility {
  // A failed read is never evidence that an operator has omitted a record.
  if (entry.reasonCode === "READINESS_PROBE_FAILED") return "DEVELOPMENT";
  if (entry.reasonCode === "RELEASE_AUTHORIZATION_SCOPE_MISMATCH") return "DEPLOYMENT";
  if (entry.key === "payment_integration_acceptance") {
    // The sandbox transaction and release-bound evidence can be prepared by
    // engineering/release operators; actual independent approval is separate.
    if (["EVIDENCE_RELEASE_SHA_MISMATCH", "RELEASE_BOUND_EVIDENCE_REQUIRED", "EVIDENCE_EXPIRED"].includes(entry.reasonCode)) return "DEPLOYMENT";
    return "BUSINESS_OPERATIONS";
  }
  if (entry.key === "current_ci_certification" || entry.key.endsWith("_workflow_engineering")) return "DEVELOPMENT";
  // The two cash events can already be implemented without a published
  // recipient route. Adding a real template/route is an operator action.
  if (entry.key === "notification_domain_engineering") {
    return entry.reasonCode === "NOTIFICATION_DOMAIN_ROUTES_MISSING" ? "BUSINESS_OPERATIONS" : "DEVELOPMENT";
  }
  if (["database", "redis", "payment_event_processor", "paystack_webhook_processing", "cloudinary_media",
    "email_provider", "google_maps_browser", "google_maps_server", "private_media_storage", "report_artifact_storage",
    "production_deployment_sha_parity", "payment_provider"].includes(entry.key)) return "DEPLOYMENT";
  // Unknown engineering-owned diagnostics must remain in the technical
  // queue rather than disappearing into operator paperwork.
  return entry.owner === "ENGINEERING" ? "DEVELOPMENT" : "BUSINESS_OPERATIONS";
}

export function summarizeReadinessResponsibility(entries: readonly Capability[]) {
  const result: Record<ReadinessResponsibility, Capability[]> = { DEVELOPMENT: [], DEPLOYMENT: [], BUSINESS_OPERATIONS: [] };
  for (const entry of entries) {
    if (entry.status !== "READY" && entry.status !== "DISABLED_BY_POLICY") result[classifyReadinessResponsibility(entry)].push(entry);
  }
  return result;
}
