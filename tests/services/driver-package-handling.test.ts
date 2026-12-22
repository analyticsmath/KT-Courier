import { describe, expect, it, vi } from "vitest";
import { readAssignedPackageHandling } from "@/lib/services/driver-package-handling.service";

function database(result: unknown) {
  const findFirst = vi.fn().mockResolvedValue(result);
  return { findFirst, db: { shipmentPackagePolicyDeclaration: { findFirst } } as unknown as Parameters<typeof readAssignedPackageHandling>[3] };
}
describe("owned driver package handling", () => {
  it("binds minimal read to the active driver, order and exact assignment", async () => {
    const { db, findFirst } = database({ fragile: false, highValue: true, packagingConfirmed: true, declaredValue: "9999", classification: "private" });
    expect(await readAssignedPackageHandling("order", "assignment", "driver", db)).toEqual({ fragile: false, extraCare: true, packagingConfirmed: true });
    expect(findFirst).toHaveBeenCalledWith({ where: { orderId: "order", order: { assignments: { some: { id: "assignment", driverProfileId: "driver", OR: [{ status: "ACCEPTED" }, { status: "ASSIGNED", OR: [{ expiresAt: null }, { expiresAt: { gt: expect.any(Date) } }] }], driverProfile: { status: "ACTIVE" } } } } }, select: { fragile: true, highValue: true, packagingConfirmed: true } });
  });
  it("discloses no declaration for missing, foreign, expired or inactive assignment", async () => {
    const { db } = database(null);
    expect(await readAssignedPackageHandling("order", "foreign", "driver", db)).toBeNull();
  });
  it("reports a fragile parcel without disclosing value or contents", async () => {
    const { db } = database({ fragile: true, highValue: false, packagingConfirmed: false });
    expect(await readAssignedPackageHandling("order", "assignment", "driver", db)).toEqual({ fragile: true, extraCare: true, packagingConfirmed: false });
  });
});
