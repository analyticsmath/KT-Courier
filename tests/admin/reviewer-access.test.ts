// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReviewerAccessForm } from "@/components/admin/NotificationReviewerAccessForm";
import { RetentionPoliciesManager, type RetentionPolicyItem } from "@/components/admin/RetentionPoliciesManager";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

describe("Scoped reviewer decisions", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  async function input(el: HTMLTextAreaElement | HTMLInputElement | HTMLSelectElement, value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
      el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    });
  }
  it.each([
    ["retention", ["retention_policies.review"]],
    ["cash", ["cod_operations.manage"]],
    ["notifications", ["notification_template.publish", "notification_route.approve"]],
  ] as const)("merges only the selected %s permissions", async (kind, keys) => {
    const send = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ effectivePermissionKeys: keys }) });
    vi.stubGlobal("fetch", send);
    await act(async () => root.render(React.createElement(ReviewerAccessForm, { kind, employees: [{ id: "target", label: "Reviewer" }] })));
    await input(host.querySelector("select")!, "target");
    await input(host.querySelector("textarea")!, "Authorized role assignment");
    expect(host.querySelector("button")!.disabled).toBe(true);
    await act(async () => host.querySelector("input")!.click());
    await act(async () => host.querySelector("button")!.click());
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBe("/api/admin/employees/target/permissions");
    expect(JSON.parse(send.mock.calls[0][1].body)).toEqual({
      mode: "MERGE", overrides: keys.map(permissionKey => ({ permissionKey, effect: "ALLOW", reason: "Authorized role assignment" })),
    });
  });

  it("clears a duration and prevents reusing an attestation for a different version", async () => {
    const rows = ["PRIVATE_MEDIA", "LOCATION_DATA"].map((dataClass): RetentionPolicyItem => ({
      id: dataClass, publicReference: dataClass, dataClass, version: 1, action: "DELETE",
      retentionDays: 100, effectiveAt: null, status: "DRAFT", draftRationale: null,
      legalReviewStatus: "LEGAL_REVIEW_REQUIRED", legalReviewReference: null, legalReviewReason: null,
      legalReviewedByUserId: null, legalReviewedAt: null, createdByUserId: "author",
      activatedByUserId: null, createdAt: "2026-11-01T00:00:00Z",
    }));
    await act(async () => root.render(React.createElement(RetentionPoliciesManager, {
      initialPolicies: rows, canManage: true, canReview: true, actorUserId: "reviewer",
      evaluatedAt: "2026-12-01T00:00:00Z", initialLoadFailed: false,
    })));
    await input(host.querySelector<HTMLInputElement>("input[type=number]")!, "45");
    await input(host.querySelector("select")!, "LOCATION_DATA");
    expect(host.querySelector<HTMLInputElement>("input[type=number]")!.value).toBe("");
    const [one, two] = host.querySelectorAll("article");
    await act(async () => one.querySelector("button")!.click());
    await input(one.querySelector("textarea")!, "Decision recorded for one draft only");
    await act(async () => one.querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
    expect(one.querySelector<HTMLInputElement>("input[type=checkbox]")!.checked).toBe(true);
    await act(async () => two.querySelector("button")!.click());
    expect(two.querySelector<HTMLInputElement>("input[type=checkbox]")!.checked).toBe(false);
    expect(two.querySelector("textarea")!.value).toBe("");
  });
});
