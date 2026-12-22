import { describe, expect, it, vi } from "vitest";
import { DEFAULT_STORE_OPERATING_HOURS } from "@/lib/qa-acceptance/operating-hours";

const f = vi.hoisted(() => ({ store: { update: vi.fn() } }));
vi.mock("@/lib/db/prisma", () => ({ prisma: f }));
import { adminUpdateStore } from "@/lib/services/admin-stores.service";

describe("administrator trading hours persistence", () => {
  it("writes the validated schedule and invalidates prior checkout evidence without modifying financial state", async () => {
    const result = { id: "store-1", operatingHours: DEFAULT_STORE_OPERATING_HOURS };
    f.store.update.mockResolvedValueOnce(result);
    expect(await adminUpdateStore("store-1", { operatingHours: DEFAULT_STORE_OPERATING_HOURS })).toEqual(result);
    expect(f.store.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: "store-1" }, data: { operatingHours: DEFAULT_STORE_OPERATING_HOURS, commerceReadinessRevision: { increment: 1 } },
    });
  });
});
