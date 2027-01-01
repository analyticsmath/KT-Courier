// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CustomerOrderNotificationReview, type CustomerOrderReviewRow } from "@/components/protected-v2/notification-admin/CustomerOrderNotificationReview";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

const rows: CustomerOrderReviewRow[] = ["first", "second", "third"].map(eventType => ({
  eventType, label: eventType, revision: eventType + "-1", recipientPolicyKey: "shared",
  recipientSummary: "Store owner", title: "Order", body: "Received", templateStatus: "PUBLISHED",
  recipientPolicyStatus: "APPROVED", routeStatus: "NOT_PREPARED", activatedAt: null,
  actions: [{ action: "PREPARE_ROUTE", label: "Prepare delivery route" }],
  publisherMustDiffer: false, activatorMustDiffer: false,
}));
const send = vi.fn();
const success = () => Response.json({ data: { status: "DRAFT" } });
let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
const batch = () => host.querySelector<HTMLButtonElement>('section[aria-label="Bulk notification review"] button')!;

beforeEach(async () => {
  send.mockReset();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", send);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(CustomerOrderNotificationReview, { rows, locked: false })));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it.each([429, 409, 500, 200])("stops on an unconfirmed review (%i) and refreshes once", async status => {
  send.mockResolvedValueOnce(success()).mockResolvedValueOnce(Response.json(
    status === 409 ? { error: "NOTIFICATION_REVIEW_CONFLICT" } : { data: { status: "ACTIVE" } }, { status },
  ));
  await act(async () => { batch().click(); batch().click(); });
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenLastCalledWith("/api/admin/notifications/customer-orders/second", expect.objectContaining({
    body: JSON.stringify({ action: "PREPARE_ROUTE", revision: "second-1" }),
  }));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("second");
  if (status === 429) expect(host.textContent).toContain("Wait a minute");
  expect(host.textContent).toContain("1 of 3 eligible events saved. Review stopped.");
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("finishes only the current request when an administrator stops the batch", async () => {
  let finish!: (response: Response) => void;
  send.mockImplementationOnce(() => new Promise<Response>(resolve => { finish = resolve; }));
  await act(async () => batch().click());
  expect(host.querySelector("select")!.disabled).toBe(true);
  await act(async () => {
    [...host.querySelectorAll("button")].find(button => button.textContent === "Stop after this review")!.click();
    finish(success());
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("1 of 3 eligible events saved. Review stopped.");
});

it("keeps publication locked while allowing a permitted draft preparation", async () => {
  await act(async () => root.render(createElement(CustomerOrderNotificationReview, { rows, locked: true, canPrepareDrafts: true })));
  expect(batch()).toBeNull();
  expect(host.querySelector<HTMLButtonElement>('section button')!.disabled).toBe(true);
  send.mockResolvedValueOnce(Response.json({ data: { status: "DRAFTS_PREPARED" } }));
  await act(async () => host.querySelector("button")!.click());
  expect(host.textContent).toContain("No messages were sent.");
  expect(send).toHaveBeenCalledTimes(1);
});
