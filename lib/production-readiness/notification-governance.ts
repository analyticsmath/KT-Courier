type NotificationDomain = Readonly<{
  sourceAuthority: string;
  eventType: string;
  templateKey: string;
  recipientPolicyKey: string;
}>;

type NotificationTemplateRoot = Readonly<{ id: string; key: string }>;
type NotificationTemplateVersion = Readonly<{
  id: string;
  templateId: string;
  versionNumber: number;
  status: string;
  approvedAt: Date | string | null;
}>;
type NotificationRecipientPolicyVersion = Readonly<{
  id: string;
  key: string;
  versionNumber: number;
  status: string;
  approvedAt: Date | string | null;
}>;
type NotificationRoute = Readonly<{
  id: string;
  sourceAuthority: string;
  sourceEventType: string;
}>;
type NotificationRouteVersion = Readonly<{
  routeId: string;
  status: string;
  approvedAt: Date | string | null;
  activatedAt: Date | string | null;
  templateKey: string;
  templateVersionId: string;
  recipientPolicyVersionId: string;
}>;

type NotificationGovernanceInput = Readonly<{
  required: readonly NotificationDomain[];
  templateRoots: readonly NotificationTemplateRoot[];
  templateVersions: readonly NotificationTemplateVersion[];
  recipientPolicyVersions: readonly NotificationRecipientPolicyVersion[];
  routes: readonly NotificationRoute[];
  routeVersions: readonly NotificationRouteVersion[];
}>;

function isApproved(status: string, approvedAt: Date | string | null): boolean {
  return status === "APPROVED" && approvedAt !== null;
}

function latestByVersion<T extends { versionNumber: number }>(versions: readonly T[]): T | null {
  let latest: T | null = null;
  for (const version of versions) {
    if (!latest || version.versionNumber > latest.versionNumber) latest = version;
  }
  return latest;
}

/** Evaluate each notification governance gate against its own current authority. */
export function evaluateRequiredNotificationGovernance(input: NotificationGovernanceInput) {
  const templateRootsByKey = new Map<string, NotificationTemplateRoot[]>();
  for (const template of input.templateRoots) {
    const roots = templateRootsByKey.get(template.key) ?? [];
    roots.push(template);
    templateRootsByKey.set(template.key, roots);
  }

  const policyVersionsByKey = new Map<string, NotificationRecipientPolicyVersion[]>();
  for (const policy of input.recipientPolicyVersions) {
    const versions = policyVersionsByKey.get(policy.key) ?? [];
    versions.push(policy);
    policyVersionsByKey.set(policy.key, versions);
  }

  const isCurrentTemplatePublished = (domain: NotificationDomain): boolean => {
    const roots = templateRootsByKey.get(domain.templateKey) ?? [];
    if (roots.length !== 1) return false;
    const versions = input.templateVersions.filter((version) => version.templateId === roots[0]!.id);
    const latest = latestByVersion(versions);
    return !!latest && latest.status === "PUBLISHED" && latest.approvedAt !== null;
  };

  const currentPolicy = (domain: NotificationDomain): NotificationRecipientPolicyVersion | null =>
    latestByVersion(policyVersionsByKey.get(domain.recipientPolicyKey) ?? []);

  const isCurrentRecipientPolicyApproved = (domain: NotificationDomain): boolean => {
    const latest = currentPolicy(domain);
    return !!latest && isApproved(latest.status, latest.approvedAt);
  };

  const routeBlocker = (domain: NotificationDomain): string | null => {
    const matchingRoutes = input.routes.filter(
      (route) => route.sourceAuthority === domain.sourceAuthority && route.sourceEventType === domain.eventType,
    );
    if (matchingRoutes.length === 0) return "No event route";
    if (matchingRoutes.length > 1) return "Duplicate event routes";
    const matchingVersions = input.routeVersions.filter(
      (version) => version.routeId === matchingRoutes[0]!.id && version.status === "ACTIVE",
    );
    if (matchingVersions.length === 0) return "No active route version";
    if (matchingVersions.length > 1) return "Duplicate active route versions";
    const version = matchingVersions[0]!;
    if (!version.approvedAt || !version.activatedAt) return "Route approval or activation missing";
    if (version.templateKey !== domain.templateKey) return "Incorrect template key";

    const roots = templateRootsByKey.get(domain.templateKey) ?? [];
    const latestTemplate = roots.length === 1
      ? latestByVersion(input.templateVersions.filter((candidate) => candidate.templateId === roots[0]!.id))
      : null;
    const policy = currentPolicy(domain);
    if (!latestTemplate || latestTemplate.status !== "PUBLISHED" || latestTemplate.approvedAt === null) return "Current template not published";
    if (version.templateVersionId !== latestTemplate.id) return "Stale template version";
    if (!policy || !isApproved(policy.status, policy.approvedAt)) return "Current recipient policy not approved";
    if (version.recipientPolicyVersionId !== policy.id) return "Stale recipient policy version";
    return null;
  };
  const isCurrentRouteActive = (domain: NotificationDomain) => routeBlocker(domain) === null;

  // Safe, read-only per-event repair evidence; no recipient addresses or template bodies.
  const templateDifferences = input.required.filter((domain) => !isCurrentTemplatePublished(domain)).map((domain) => {
    const roots = templateRootsByKey.get(domain.templateKey) ?? [];
    const latest = roots.length === 1 ? latestByVersion(input.templateVersions.filter((v) => v.templateId === roots[0]!.id)) : null;
    const state = roots.length > 1 ? "duplicate template roots" : latest ? `v${latest.versionNumber} ${latest.status}${latest.approvedAt ? "" : " (approval missing)"}` : "missing";
    return `${domain.sourceAuthority}:${domain.eventType} — ${domain.templateKey}: ${state}`;
  });
  const recipientPolicyDifferences = input.required.filter((domain) => !isCurrentRecipientPolicyApproved(domain)).map((domain) => {
    const latest = currentPolicy(domain);
    return `${domain.sourceAuthority}:${domain.eventType} — ${domain.recipientPolicyKey}: ${latest ? `v${latest.versionNumber} ${latest.status}${latest.approvedAt ? "" : " (approval missing)"}` : "missing"}`;
  });
  const routeDifferences = input.required.flatMap((domain) => {
    const reason = routeBlocker(domain);
    return reason ? [`${domain.sourceAuthority}:${domain.eventType} — ${reason}`] : [];
  });

  const missingTemplates = input.required
    .filter((domain) => !isCurrentTemplatePublished(domain))
    .map((domain) => `${domain.sourceAuthority}:${domain.eventType}`);
  const missingRecipientPolicies = input.required
    .filter((domain) => !isCurrentRecipientPolicyApproved(domain))
    .map((domain) => `${domain.sourceAuthority}:${domain.eventType}`);
  const missingRoutes = input.required
    .filter((domain) => !isCurrentRouteActive(domain))
    .map((domain) => `${domain.sourceAuthority}:${domain.eventType}`);
  const missingDomains = input.required
    .filter((domain) =>
      !isCurrentTemplatePublished(domain) ||
      !isCurrentRecipientPolicyApproved(domain) ||
      !isCurrentRouteActive(domain),
    )
    .map((domain) => `${domain.sourceAuthority}:${domain.eventType}`);

  return { missingTemplates, missingRecipientPolicies, missingRoutes, missingDomains, templateDifferences, recipientPolicyDifferences, routeDifferences } as const;
}

/** Only a matching, independently approved digital profile may defer routes.
 * Exact event names keep payment, dispatch, delivery and refund alerts mandatory. */
export function partitionLaunchNotifications<T extends NotificationDomain>(
  definitions: readonly T[],
  matchedProfile: string | null,
) {
  const parcelOnly = matchedProfile === "PARCEL_DIGITAL_V1";
  const digital = parcelOnly || matchedProfile === "MARKETPLACE_DIGITAL_V1";
  const required: T[] = [];
  const deferred: T[] = [];
  for (const domain of definitions) {
    const cash = domain.sourceAuthority === "COURIER_ORDER"
      && ["COURIER_CASH_COLLECTED", "COURIER_CASH_COLLECTION_FAILED"].includes(domain.eventType);
    const marketplace = ["MARKETPLACE", "STORE_ORDERS", "STORE_READINESS"].includes(domain.sourceAuthority);
    if ((digital && cash) || (parcelOnly && marketplace)) deferred.push(domain);
    else required.push(domain);
  }
  return { required, deferred };
}
