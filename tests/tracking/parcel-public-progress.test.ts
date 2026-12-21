import { describe, expect, it } from "vitest";
import { buildPublicTrackingMilestones, normalizePublicOrderStatusLabel } from "@/lib/tracking/public-timeline";
import { formatOrderStatusLabel } from "@/lib/shipment-documents/projection";

const createdAt = new Date("2026-01-12T10:00:00Z");
const next = new Date("2026-01-12T11:00:00Z");
function progress(currentStatus: string, prior = "CONFIRMED") {
  return buildPublicTrackingMilestones({
    createdAt, currentStatus, deliveredAt: null,
    history: [{ status: prior, createdAt }, { status: currentStatus, createdAt: next }],
  });
}

describe("parcel progress", () => {
  it("preserves scheduled pickup without inferring custody", () => {
    expect(formatOrderStatusLabel("PICKUP_SCHEDULED")).toBe("Pickup Scheduled");
    expect(progress("PICKUP_SCHEDULED").find(m => m.state === "CURRENT"))
      .toMatchObject({ label: "Pickup scheduled", occurredAtIso: next.toISOString() });
    expect(progress("PICKUP_SCHEDULED").find(m => m.key === "ASSIGNED")?.state).toBe("UPCOMING");
    expect(progress("IN_PROGRESS").find(m => m.state === "CURRENT")?.label).toBe("Delivery in progress");
  });
  it("shows accepted driver before pickup without treating an offer as custody", () => {
    const accepted = buildPublicTrackingMilestones({
      currentStatus: "PICKUP_SCHEDULED", createdAt, deliveredAt: null, driverAcceptedAt: next,
      history: [{ status: "CONFIRMED", createdAt }, { status: "PICKUP_SCHEDULED", createdAt: next }],
    });
    expect(accepted.find(m => m.key === "CONFIRMED")).toMatchObject({ state: "COMPLETED", occurredAtIso: createdAt.toISOString() });
    expect(accepted.find(m => m.key === "ASSIGNED")).toMatchObject({ state: "CURRENT", occurredAtIso: next.toISOString(), description: expect.stringContaining("collection is scheduled") });
    expect(accepted.find(m => m.key === "COLLECTED")?.state).toBe("UPCOMING");
  });
  it("retains only evidenced progress when the delivery fails", () => {
    expect(normalizePublicOrderStatusLabel("FAILED").tone).toBe("danger");
    expect(progress("FAILED").some(m => m.key === "COLLECTED")).toBe(false);
    expect(progress("FAILED", "IN_TRANSIT").at(-1)).toMatchObject({ state: "EXCEPTION", label: "Delivery exception" });
    expect(progress("FAILED", "IN_TRANSIT").find(m => m.key === "COLLECTED")?.state).toBe("COMPLETED");
    expect(progress("DELIVERY_ATTEMPTED").find(m => m.state === "EXCEPTION")?.label).toBe("Delivery attempted");
  });
});
