// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AssignmentCashCollection } from "@/components/driver/AssignmentCashCollection";
import type { ParcelCashHandover } from "@/lib/services/parcel-cash-handover";

it("shows only the cash balance, confirms once, and reuses the same receipt on a network retry", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const refresh = vi.fn();
  const send = vi.fn().mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValue({ ok: true, json: async () => ({ orderId: "order/2", status: "COLLECTED" }) });
  vi.stubGlobal("fetch", send);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = (cash: ParcelCashHandover) => root.render(createElement(AssignmentCashCollection, {
    cash, orderId: "order/2", refresh,
  }));
  try {
    await act(async () => render({ state: "REVIEW" }));
    expect(host.querySelector("button")).toBeNull();
    await act(async () => render({ state: "DUE", amount: "72.31", depositPaid: "72.32" }));
    expect(host.textContent).toContain("Deposit paid · R 72.32");
    await act(async () => host.querySelector("button")!.click());
    expect(send).not.toHaveBeenCalled();
    const confirm = host.querySelector("button")!;
    expect(confirm.textContent).toContain("R 72.31");
    await act(async () => { confirm.click(); confirm.click(); });
    expect(send).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("Do not collect the money again");
    await act(async () => confirm.click());
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
    expect(send.mock.calls[0][0]).toBe("/api/driver/orders/order%2F2/cod/collection");
    expect(JSON.parse(send.mock.calls[0][1].body)).toEqual({ amount: "72.31", operationId: expect.any(String) });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(host.querySelector("button")).toBeNull();
    expect(host.textContent).toContain("Cash recorded");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
