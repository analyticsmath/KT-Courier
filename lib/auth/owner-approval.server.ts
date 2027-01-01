import type { Prisma } from "@prisma/client";

/** Only call with the authenticated actor. Never accept an approval flag from a form. */
export async function isActiveSuperAdmin(tx: Pick<Prisma.TransactionClient, "user">, actorId: string) {
  if (!actorId || !tx.user?.findUnique) return false;
  const user = await tx.user.findUnique({ where: { id: actorId }, select: { role: true, status: true } });
  return user?.role === "SUPER_ADMIN" && user.status === "ACTIVE";
}
