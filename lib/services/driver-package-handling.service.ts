import { prisma } from "@/lib/db/prisma";

/** Never expose contents, declared value, insurance, identity or acceptance history.
 * Recheck active assignment ownership in the same query as the protected read. */
export async function readAssignedPackageHandling(orderId: string, assignmentId: string, driverProfileId: string, database: Pick<typeof prisma, "shipmentPackagePolicyDeclaration"> = prisma) {
  const declaration = await database.shipmentPackagePolicyDeclaration.findFirst({
    where: { orderId, order: { assignments: { some: { id: assignmentId, driverProfileId, OR: [{ status: "ACCEPTED" }, { status: "ASSIGNED", OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] }], driverProfile: { status: "ACTIVE" } } } } },
    select: { fragile: true, highValue: true, packagingConfirmed: true },
  });
  return declaration ? { fragile: declaration.fragile, extraCare: declaration.fragile || declaration.highValue, packagingConfirmed: declaration.packagingConfirmed } : null;
}
