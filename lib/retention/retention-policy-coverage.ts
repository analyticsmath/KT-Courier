/** Shared, non-destructive policy inventory for operator screens and release evidence.
 * RETAIN records a reviewed preservation period and subsequent manual review;
 * it never grants a purge or an indefinite blanket exemption from privacy rights.
 */
export const RETENTION_POLICY_OPTIONS = [
  { dataClass: "ACCOUNT_PROFILE", action: "ANONYMIZE", label: "Account profile — verified case anonymization", minimumDays: 0, automated: false },
  { dataClass: "CUSTOMER_ADDRESS", action: "RETAIN", label: "Customer addresses — preserve for reviewed case decision", minimumDays: 0, automated: false },
  { dataClass: "MARKETING_PREFERENCE_HISTORY", action: "RETAIN", label: "Marketing preference history — reviewed preservation", minimumDays: 0, automated: false },
  { dataClass: "COOKIE_PREFERENCE_HISTORY", action: "RETAIN", label: "Cookie preference history — reviewed preservation", minimumDays: 0, automated: false },
  { dataClass: "LEGAL_ACCEPTANCE_EVIDENCE", action: "RETAIN", label: "Legal acceptance evidence — reviewed preservation", minimumDays: 0, automated: false },
  { dataClass: "LOCATION_DATA", action: "DELETE", label: "Eligible pre-custody GPS — delete (minimum 90 days)", minimumDays: 90, automated: true },
  { dataClass: "PRIVATE_MEDIA", action: "DELETE", label: "Unattached account media — delete", minimumDays: 0, automated: true },
  { dataClass: "CLAIM_EVIDENCE", action: "RETAIN", label: "Claim evidence — reviewed preservation", minimumDays: 0, automated: false },
  { dataClass: "POD_EVIDENCE", action: "RETAIN", label: "Proof of delivery evidence — reviewed preservation", minimumDays: 0, automated: false },
  { dataClass: "PAYMENT_METADATA", action: "RETAIN", label: "Payment metadata — reviewed preservation", minimumDays: 0, automated: false },
  { dataClass: "FINANCIAL_LEDGER", action: "RETAIN", label: "Financial ledger — reviewed preservation, no automated deletion", minimumDays: 0, automated: false },
  { dataClass: "SECURITY_AUDIT", action: "RETAIN", label: "Security audit — reviewed preservation", minimumDays: 0, automated: false },
  { dataClass: "DSAR_EXPORT", action: "RETAIN", label: "Privacy export evidence — reviewed preservation; access still expires", minimumDays: 0, automated: false },
] as const;
export function retentionPolicyOption(dataClass: string) {
  return RETENTION_POLICY_OPTIONS.find(option => option.dataClass === dataClass);
}
type PolicyRow = {
  dataClass: string; action: string; status: string; legalReviewStatus: string; retentionDays: number | null;
  effectiveAt: Date | string | null; version: number; createdByUserId: string | null; legalReviewedByUserId: string | null;
  activatedByUserId: string | null; legalReviewReference: string | null; legalReviewReason: string | null;
  legalReviewedAt: Date | string | null; publicReference: string;
};
function time(value: unknown) {
  return value instanceof Date ? value.getTime() : typeof value === "string" ? new Date(value).getTime() : NaN;
}
function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}
/** Validate the selected current version; never fall back to an earlier approved version if it is invalid. */
export function isReviewedEffectiveRetentionPolicy(value: unknown, dataClass: string, now: Date): boolean {
  if (!value || typeof value !== "object") return false;
  const current = value as Partial<PolicyRow>;
  const option = retentionPolicyOption(dataClass);
  return Boolean(option && current.dataClass === dataClass && current.status === "ACTIVE" &&
    time(current.effectiveAt) <= now.getTime() && current.action === option.action && current.legalReviewStatus === "APPROVED" &&
    Number.isInteger(current.retentionDays) && Number(current.retentionDays) >= option.minimumDays && Number(current.retentionDays) <= 36500 &&
    nonBlank(current.publicReference) && nonBlank(current.createdByUserId) && nonBlank(current.legalReviewedByUserId) && nonBlank(current.activatedByUserId) &&
    current.createdByUserId !== current.legalReviewedByUserId && current.activatedByUserId !== current.legalReviewedByUserId &&
    nonBlank(current.legalReviewReference) && nonBlank(current.legalReviewReason) &&
    time(current.legalReviewedAt) <= now.getTime());
}
export function evaluateRetentionPolicyCoverage(rows: readonly PolicyRow[], now: Date) {
  const coverage = RETENTION_POLICY_OPTIONS.map(option => {
    const current = rows.filter(row => row.dataClass === option.dataClass && row.status === "ACTIVE" && time(row.effectiveAt) <= now.getTime())
      .sort((a,b) => time(b.effectiveAt)-time(a.effectiveAt) || b.version-a.version)[0];
    const valid = isReviewedEffectiveRetentionPolicy(current, option.dataClass, now);
    return { ...option, effective: valid, policyReference: valid ? current!.publicReference : null };
  });
  return { coverage, effectiveClasses: coverage.filter(row => row.effective).map(row => row.dataClass), missingClasses: coverage.filter(row => !row.effective).map(row => row.dataClass) };
}
