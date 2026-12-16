/** An active, approved or draft route can be reused only for the same current
 * publication authorities. Retired or stale versions must be replaced, not
 * silently returned to the operator as a successful repair. */
export function isCurrentNotificationRouteVersion(
  route: { status: string; templateVersionId: string; recipientPolicyVersionId: string } | null | undefined,
  template: { id: string; status: string; approvedAt: Date | null } | null | undefined,
  policy: { id: string; status: string; approvedAt: Date | null } | null | undefined,
): boolean {
  return !!route && !!template && !!policy &&
    ["DRAFT", "APPROVED", "ACTIVE"].includes(route.status) &&
    template.status === "PUBLISHED" && !!template.approvedAt &&
    policy.status === "APPROVED" && !!policy.approvedAt &&
    route.templateVersionId === template.id && route.recipientPolicyVersionId === policy.id;
}
