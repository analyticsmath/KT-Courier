import { expect, it } from "vitest";
import { capability } from "@/lib/production-readiness/contracts";
import { summarizeReadinessResponsibility } from "@/lib/production-readiness/responsibility";

it("does not treat seller paperwork, notification publication and business policy approvals as developer defects", () => {
  const rows = [
    capability("current_ci_certification", "BLOCKED_LIVE_ACCEPTANCE", "CI_PENDING", "Pending", "ENGINEERING"),
    capability("vendor_onboarding_workflow_engineering", "READY", "TESTS_PASSED", "Passed", "ENGINEERING"),
    capability("marketplace_commission_plan_coverage", "BLOCKED_HUMAN_APPROVAL", "STORE_COMMISSION_PLAN_COVERAGE_INCOMPLETE", "Review", "FINANCE"),
    capability("notification_domain_engineering", "BLOCKED_CONFIGURATION", "NOTIFICATION_DOMAIN_ROUTES_MISSING", "Publish", "ENGINEERING"),
    capability("database", "BLOCKED_CONFIGURATION", "CONFIGURATION_MISSING", "Unavailable", "ENGINEERING"),
    capability("store_subscription_configuration", "DISABLED_BY_POLICY", "NOT_IN_SCOPE", "Deferred", "CLIENT"),
  ];
  const summary = summarizeReadinessResponsibility(rows);
  expect(summary.DEVELOPMENT.map(r => r.key)).toEqual(["current_ci_certification"]);
  expect(summary.DEPLOYMENT.map(r => r.key)).toEqual(["database"]);
  expect(summary.BUSINESS_OPERATIONS.map(r => r.key)).toEqual(["marketplace_commission_plan_coverage", "notification_domain_engineering"]);
  expect(rows[2].status).toBe("BLOCKED_HUMAN_APPROVAL");
});
