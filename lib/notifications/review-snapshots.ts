import type { Prisma } from "@prisma/client";
import { requiredDomainNotificationDefinitions } from "./required-domain-definitions";

/** Use the same latest-version selection for display and for the locked write.
 * A browser which reviewed one version must never approve its replacement. */
export async function readNotificationReviews(db: Prisma.TransactionClient, eventType?: string) {
  const definitions = requiredDomainNotificationDefinitions.filter(d => !eventType || d.eventType === eventType);
  if (!definitions.length) return [];
  const [policies, templates, routes] = await Promise.all([
    db.notificationRecipientPolicyVersion.findMany({
      where: { key: { in: [...new Set(definitions.map(d => d.recipientPolicyKey))] } },
      orderBy: { versionNumber: "desc" }, distinct: ["key"],
      select: { key: true, id: true, approvedAt: true, status: true, versionNumber: true },
    }),
    db.notificationTemplate.findMany({
      where: { key: { in: definitions.map(d => d.templateKey) } },
      select: { id: true, key: true, publicReference: true, categoryKey: true },
    }),
    db.notificationEventRoute.findMany({
      where: { key: { in: definitions.map(d => d.routeKey) } },
      select: { id: true, key: true, publicReference: true, sourceEventType: true, sourceAuthority: true },
    }),
  ]);
  const [versions, routeVersions] = await Promise.all([
    db.notificationTemplateVersion.findMany({
      where: { templateId: { in: templates.map(t => t.id) } },
      orderBy: { versionNumber: "desc" }, distinct: ["templateId"],
      select: { id: true, templateId: true, status: true, approvedAt: true, approvedByUserId: true,
        subjectTemplate: true, plainTextTemplate: true, versionNumber: true },
    }),
    db.notificationEventRouteVersion.findMany({
      where: { routeId: { in: routes.map(r => r.id) } },
      orderBy: { versionNumber: "desc" }, distinct: ["routeId"],
      select: { id: true, routeId: true, status: true, approvedByUserId: true, templateVersionId: true,
        recipientPolicyVersionId: true, activatedAt: true, versionNumber: true },
    }),
  ]);
  const policyByKey = new Map(policies.map(p => [p.key, p]));
  const templateByKey = new Map(templates.map(t => [t.key, t]));
  const routeByKey = new Map(routes.map(r => [r.key, r]));
  const byTemplate = new Map(versions.map(v => [v.templateId, v]));
  const byRoute = new Map(routeVersions.map(v => [v.routeId, v]));
  return definitions.map(definition => {
    const policy = policyByKey.get(definition.recipientPolicyKey);
    const template = templateByKey.get(definition.templateKey);
    const version = byTemplate.get(template?.id ?? "");
    const route = routeByKey.get(definition.routeKey);
    const routeVersion = byRoute.get(route?.id ?? "");
    const revision = [policy, version, routeVersion]
      .map(row => row ? row.id + ":" + row.versionNumber + ":" + row.status : "-").join("/");
    return { definition, policy, template, version, route, routeVersion, revision };
  });
}
