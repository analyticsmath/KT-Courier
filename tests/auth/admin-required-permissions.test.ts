import { beforeEach, describe, expect, it, vi } from "vitest";
import { requireAdminApiPermission } from "@/lib/auth/admin-api";
import { PERMISSIONS } from "@/lib/auth/permission-keys";

const mocks = vi.hoisted(() => ({ has: vi.fn(), event: vi.fn() }));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => ({ role: "ADMIN", id: "reviewer" }) }));
vi.mock("@/lib/auth/permissions", () => ({ hasPermission: mocks.has }));
vi.mock("@/lib/services/security-events.service", () => ({
  recordSecurityEvent: mocks.event, SECURITY_EVENT_TYPES: { PERMISSION_DENIED: "PERMISSION_DENIED" },
}));

const keys = [PERMISSIONS.STORES_APPROVE, PERMISSIONS.LEGAL_DOCUMENTS_PUBLISH];
describe("composite admin operations", () => {
  beforeEach(() => { mocks.has.mockReset(); });
  it.each(keys)("requires the complete grant set when only %s is held", async key => {
    mocks.has.mockImplementation(async ({ permissionKey }) => permissionKey === key);
    expect((await requireAdminApiPermission(keys, { requireAll: true })).response?.status).toBe(403);
    expect(mocks.event).toHaveBeenCalledOnce();
    expect((await requireAdminApiPermission(keys)).user?.id).toBe("reviewer");
  });
  it("allows a fully authorised reviewer and rejects an empty list", async () => {
    mocks.has.mockResolvedValue(true);
    expect((await requireAdminApiPermission(keys, { requireAll: true })).user?.id).toBe("reviewer");
    expect((await requireAdminApiPermission([], { requireAll: true })).response?.status).toBe(403);
  });
});
