import type { Capability } from "./contracts";

export type ReadinessResponsibility = "DEVELOPMENT" | "DEPLOYMENT" | "BUSINESS_OPERATIONS";

/** Classification is explanatory only: never modifies commercial admission,
 * independent review, release authorization or per-entity checkout checks. */
export function classifyReadinessResponsibility(entry: Capability): ReadinessResponsibility {
  if (entry.key === "current_ci_certification" || entry.key.endsWith("_workflow_engineering")) return "DEVELOPMENT";
  // The two cash events can already be implemented without a published
  // recipient route. Adding a real template/route is an operator action.
  if (entry.key === "notification_domain_engineering") {
    return entry.reasonCode === "NOTIFICATION_DOMAIN_ROUTES_MISSING" ? "BUSINESS_OPERATIONS" : "DEVELOPMENT";
  }
  if (["database", "redis", "payment_event_processor", "paystack_webhook_processing", "cloudinary_media",
    "email_provider", "google_maps_browser", "google_maps_server", "private_media_storage", "report_artifact_storage",
    "production_deployment_sha_parity", "payment_provider"].includes(entry.key)) return "DEPLOYMENT";
  return "BUSINESS_OPERATIONS";
}

export function summarizeReadinessResponsibility(entries: readonly Capability[]) {
  const result: Record<ReadinessResponsibility, Capability[]> = { DEVELOPMENT: [], DEPLOYMENT: [], BUSINESS_OPERATIONS: [] };
  for (const entry of entries) {
    if (entry.status !== "READY" && entry.status !== "DISABLED_BY_POLICY") result[classifyReadinessResponsibility(entry)].push(entry);
  }
  return result;
}
