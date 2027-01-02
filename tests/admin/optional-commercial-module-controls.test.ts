// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { CommercialLaunchScopeControls } from "@/components/admin/CommercialLaunchScopeControls";
import { OptionalCommercialModuleControls } from "@/components/admin/OptionalCommercialModuleControls";
import type { GovernedModuleActivationState } from "@/lib/governance/module-activation";
import { PRODUCTION_READINESS_CAPABILITY_ROUTES } from "@/lib/production-readiness/contracts";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

const initial: GovernedModuleActivationState = {
  moduleKey: "SUBSCRIPTIONS" as unknown as GovernedModuleActivationState["moduleKey"],
  settingKey: "module_activation.subscriptions", status: "UNREQUESTED", version: 0,
  approved: false, runtimeConfigured: true, active: false, recordExists: false,
  requestedByUserId: null, requestedAt: null, approvedByUserId: null, approvedAt: null,
  reason: null, blockerCode: "SUBSCRIPTIONS_CONSOLIDATED_VALIDATION_NOT_APPROVED", summary: "Approval required",
};
const pending: GovernedModuleActivationState = {
  ...initial, status: "DRAFT_REQUESTED", version: 1, recordExists: true,
  requestedByUserId: "requester", reason: "Reviewed subscription business terms",
};

async function withControl(state: GovernedModuleActivationState, actorUserId: string, canManage: boolean, verify: (host: HTMLDivElement) => Promise<void> | void) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(React.createElement(OptionalCommercialModuleControls, {
      moduleKey: "SUBSCRIPTIONS", title: "Merchant Subscriptions", initialState: state, actorUserId, canManage,
    })));
    await verify(host);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
}
function button(host: HTMLElement, label: string) {
  return [...host.querySelectorAll("button")].find(item => item.textContent === label);
}
async function enterReason(host: HTMLElement) {
  const input = host.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, "Reviewed the required evidence");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("Growth module activation controls", () => {
  it("creates a version-bound request using the existing scope API", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ module: pending }) });
    vi.stubGlobal("fetch", fetchMock);
    await withControl(initial, "requester", true, async host => {
      expect(button(host, "Request activation")?.disabled).toBe(true);
      await enterReason(host);
      await act(async () => button(host, "Request activation")!.click());
      expect(fetchMock).toHaveBeenCalledWith("/api/admin/production-readiness/scope", expect.objectContaining({
        body: JSON.stringify({ action: "REQUEST_MODULE", moduleKey: "SUBSCRIPTIONS", expectedVersion: 0, reason: "Reviewed the required evidence" }),
      }));
      expect(host.textContent).toContain("different authorised administrator must approve");
      expect(button(host, "Approve reviewed activation")).toBeUndefined();
    });
  });

  it("allows independent approval with the correct module/version but never self approval", async () => {
    await withControl(pending, "requester", true, host => {
      expect(button(host, "Approve reviewed activation")).toBeUndefined();
      expect(host.textContent).toContain(pending.reason);
    });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ module: { ...pending, status: "APPROVED", active: true, approved: true, version: 2 } }) });
    vi.stubGlobal("fetch", fetchMock);
    await withControl(pending, "reviewer", true, async host => {
      await enterReason(host);
      await act(async () => button(host, "Approve reviewed activation")!.click());
      expect(fetchMock).toHaveBeenCalledWith("/api/admin/production-readiness/scope", expect.objectContaining({
        body: JSON.stringify({ action: "REVIEW_MODULE", decision: "APPROVE", moduleKey: "SUBSCRIPTIONS", expectedVersion: 1, reason: "Reviewed the required evidence" }),
      }));
      expect(host.textContent).toContain("Module approval recorded");
      expect(button(host, "Revoke activation")).toBeDefined();
    });
  });

  it("keeps read-only and missing-runtime controls fail-closed while permitting revocation", async () => {
    await withControl(pending, "reviewer", false, host => expect(host.querySelectorAll("button")).toHaveLength(0));
    await withControl({ ...pending, runtimeConfigured: false }, "reviewer", true, host => {
      expect(button(host, "Approve reviewed activation")).toBeUndefined();
      expect(button(host, "Revoke activation")).toBeDefined();
    });
    await withControl({ ...initial, runtimeConfigured: false }, "requester", true, host => {
      expect(button(host, "Request activation")).toBeUndefined();
      expect(host.textContent).toContain("release operator");
    });
  });

  it("links missing notification domains to their actual preparation and review workspace", () => {
    expect(PRODUCTION_READINESS_CAPABILITY_ROUTES.notification_domain_engineering.href).toBe("/admin/notifications/customer-orders");
  });
});

it("shows the saved full scope separately and cannot approve a mismatched selection", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const post = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ scope: { mode: "PARCEL_DIGITAL_V1", approved: true } }) });
  vi.stubGlobal("fetch", post);
  try {
    await act(async () => root.render(React.createElement(CommercialLaunchScopeControls, {
      canManage: true, isSuperAdmin: true, actorUserId: "owner",
      scope: {
        settingKey: "platform.commercial_launch_scope", version: 3, mode: "CORE_LAUNCH_V1", approved: false,
        proposal: { mode: "FULL_COMMERCIAL_SCOPE", excludedCapabilities: [] }, status: "DRAFT_REQUESTED",
        governed: true, scopeLabel: "APPROVED_CORE_SCOPE_ONLY", excludedCapabilities: ["SUBSCRIPTIONS"],
        requestedByUserId: "owner", requestedAt: null, approvedByUserId: null, approvedAt: null, reason: "Add growth programmes",
      },
    })));
    const select = host.querySelector("select")!;
    expect(select.value).toBe("FULL_COMMERCIAL_SCOPE");
    await enterReason(host);
    expect(button(host, "Approve reviewed scope")?.disabled).toBe(false);
    await act(async () => {
      select.value = "PARCEL_DIGITAL_V1";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(button(host, "Approve reviewed scope")?.disabled).toBe(true);
    expect(button(host, "Revoke scope")?.disabled).toBe(true);
    await act(async () => button(host, "Save and approve scope")!.click());
    expect(JSON.parse(post.mock.calls[0][1].body)).toMatchObject({
      action: "REQUEST_SCOPE", approve: true, mode: "PARCEL_DIGITAL_V1", expectedVersion: 3,
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
