import { describe, expect, it, vi } from "vitest";
import { DriverLocationSampleSchema } from "@/lib/validation/driver-location";

const db = vi.hoisted(() => ({ $queryRaw: vi.fn() }));
vi.mock("@/lib/db/prisma", () => ({ prisma: db }));
import { getLatestSafeDriverLocationProjection } from "@/lib/services/driver-location-evidence.service";

const valid = {
  operationId: "123e4567-e89b-12d3-a456-426614174000",
  assignmentVersion: 1,
  latitude: -33.9249,
  longitude: 18.4241,
  clientCapturedAt: "2026-08-04T10:00:00.000Z",
  source: "DEVICE_GPS",
};

describe("driver location evidence contract", () => {
  it("uses capture time rather than upload time for live tracking freshness", async () => {
    const point = { latitude: -26.1, longitude: 28.1, source: "DEVICE_GPS", validationStatus: "ACCEPTED" };
    db.$queryRaw.mockResolvedValueOnce([{ ...point, observedAt: new Date(Date.now() - 8 * 60_000), receivedAt: new Date() }]);
    await expect(getLatestSafeDriverLocationProjection("assignment", "driver")).resolves.toBeNull();
    expect(db.$queryRaw.mock.calls[0][0].strings.join(" ")).toContain('"clientCapturedAt" AS "observedAt"');
    db.$queryRaw.mockResolvedValueOnce([{ ...point, observedAt: new Date() }]);
    await expect(getLatestSafeDriverLocationProjection("assignment", "driver")).resolves.toMatchObject({ latitude: -26.1, longitude: 28.1 });
  });
  it("requires bounded, timestamped coordinates and rejects extra authority fields", () => {
    expect(DriverLocationSampleSchema.safeParse(valid).success).toBe(true);
    expect(DriverLocationSampleSchema.safeParse({ ...valid, orderId: "client-controlled" }).success).toBe(false);
    expect(DriverLocationSampleSchema.safeParse({ ...valid, latitude: 91 }).success).toBe(false);
  });
});
