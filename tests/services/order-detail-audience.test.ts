import { it, expect } from "vitest";
import { toAdminOrderDetailDto, toOrderDetailDto } from "@/lib/dto/order.dto";

it("restricts internal order details and rescheduling reasons to the admin presentation", () => {
  const order = {
    id: "parcel", status: "CONFIRMED", priceEstimate: null, adminNote: "internal dispatch instructions",
    statusHistory: [{ id: "slot", status: "CONFIRMED", note: "Collection updated", internalNote: "private reason", actorUser: { name: "Operator" } }],
  } as unknown as Parameters<typeof toOrderDetailDto>[0];
  const visible = toOrderDetailDto(order);
  expect(visible).not.toHaveProperty("adminNote");
  expect(visible.statusHistory[0]).toMatchObject({ note: "Collection updated" });
  expect(visible.statusHistory[0]).not.toHaveProperty("internalNote");
  expect(toAdminOrderDetailDto(order)).toMatchObject({
    adminNote: "internal dispatch instructions",
    statusHistory: [{ internalNote: "private reason", actorName: "Operator" }],
  });
});
