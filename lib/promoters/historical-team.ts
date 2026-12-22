import type { Prisma } from "@prisma/client";

/** Resolve one unambiguous effective ancestry chain at the actual source event. */
export async function historicalAncestors(tx: Prisma.TransactionClient, versionId: string, childId: string, at: Date, maxDepth: number) {
  const result: { accountId: string; depth: number; edgeIds: string[] }[] = [];
  const seen = new Set([childId]);
  const ids: string[] = [];
  let child = childId;
  for (let depth = 1; depth <= Math.min(12, maxDepth); depth++) {
    const matches = await tx.promoterTeamEdge.findMany({ where: { programVersionId: versionId, childPromoterAccountId: child, effectiveFrom: { lte: at }, OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: at } }] }, take: 2 });
    if (matches.length !== 1 || seen.has(matches[0].parentPromoterAccountId)) break;
    child = matches[0].parentPromoterAccountId;
    seen.add(child);
    ids.push(matches[0].id);
    result.push({ accountId: child, depth, edgeIds: [...ids] });
  }
  return result;
}

/** The union of overlapping descendants is only a coarse search filter.
 * Every individual funding sale must also pass historicalAncestors at its own
 * effective timestamp, preventing a newly joined team from funding old sales. */
export async function potentialMonthlyTeamMembers(tx: Prisma.TransactionClient, versionId: string, rootId: string, start: Date, end: Date, maxDepth: number) {
  const seen = new Set([rootId]);
  let frontier = [rootId];
  for (let depth = 0; depth < Math.min(12, maxDepth) && frontier.length; depth++) {
    const edges = await tx.promoterTeamEdge.findMany({ where: { programVersionId: versionId, parentPromoterAccountId: { in: frontier }, effectiveFrom: { lt: end }, OR: [{ effectiveUntil: null }, { effectiveUntil: { gt: start } }] }, select: { childPromoterAccountId: true } });
    frontier = [...new Set(edges.map(row => row.childPromoterAccountId))].filter(id => !seen.has(id));
    for (const id of frontier) seen.add(id);
  }
  return [...seen];
}
