import { describe, expect, it, vi, beforeEach } from "vitest";
import { createHmac } from "node:crypto";
import { DEVELOPER_API_ACTIVATION_SETTING_KEY, resolveDeveloperApiActivationState } from "@/lib/developer-api/activation";
import { assertDeveloperApiProductionReady } from "@/lib/developer-api/production-readiness";
import { DEVELOPER_API_PRODUCTION_LOCK_REASON } from "@/lib/developer-api/contracts";

const validEnv = {
  DEVELOPER_API_CREDENTIAL_HMAC_KEY: "credential-hmac-key-at-least-32-chars",
  DEVELOPER_WEBHOOK_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64"),
  DEVELOPER_API_CURSOR_HMAC_KEY: "cursor-hmac-signing-key-at-least-32-c",
};

const validApprovedSetting = {
  status: "APPROVED",
  requestedByUserId: "maker-user-1",
  requestedAt: "2026-11-24T08:00:00.000Z",
  reason: "Consolidated Developer API validation signoff",
  approvedByUserId: "checker-user-2",
  approvedAt: "2026-11-24T09:00:00.000Z",
  approvalNote: "Verified keys, scopes, rate limits, and webhook SSRF controls",
  revokedByUserId: null,
  revokedAt: null,
  version: 2,
};

describe("Phase 28 Developer API governed activation", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("blocks with DEVELOPER_API_CONSOLIDATED_VALIDATION_NOT_APPROVED when approval record is missing or revoked", async () => {
    const stateMissing = await resolveDeveloperApiActivationState({
      db: { systemSetting: { findUnique: async () => null } },
      env: validEnv,
    });
    expect(stateMissing.approved).toBe(false);
    expect(stateMissing.active).toBe(false);
    expect(stateMissing.blockerCode).toBe(DEVELOPER_API_PRODUCTION_LOCK_REASON);

    await expect(
      assertDeveloperApiProductionReady({
        db: { systemSetting: { findUnique: async () => null } },
        env: validEnv,
      }),
    ).rejects.toMatchObject({
      code: DEVELOPER_API_PRODUCTION_LOCK_REASON,
      status: 423,
    });

    const stateRevoked = await resolveDeveloperApiActivationState({
      db: {
        systemSetting: {
          findUnique: async () => ({
            value: {
              ...validApprovedSetting,
              status: "REVOKED",
              revokedByUserId: "admin-3",
              revokedAt: "2026-11-24T10:00:00.000Z",
              version: 3,
            },
          }),
        },
      },
      env: validEnv,
      now: new Date("2026-11-24T11:00:00.000Z"),
    });
    expect(stateRevoked.approved).toBe(false);
    expect(stateRevoked.active).toBe(false);
  });

  it("blocks with DEVELOPER_API_SECRETS_UNCONFIGURED if approved in DB while cryptographic secrets are missing", async () => {
    const db = {
      systemSetting: {
        findUnique: async ({ where }: { where: { key: string } }) =>
          where.key === DEVELOPER_API_ACTIVATION_SETTING_KEY ? { value: validApprovedSetting } : null,
      },
    };
    const state = await resolveDeveloperApiActivationState({
      db,
      env: { DEVELOPER_API_CREDENTIAL_HMAC_KEY: "short" },
      now: new Date("2026-11-24T10:00:00.000Z"),
    });
    expect(state.approved).toBe(true);
    expect(state.runtimeConfigured).toBe(false);
    expect(state.active).toBe(false);
    expect(state.blockerCode).toBe("DEVELOPER_API_SECRETS_UNCONFIGURED");

    await expect(
      assertDeveloperApiProductionReady({
        db,
        env: {},
        now: new Date("2026-11-24T10:00:00.000Z"),
      }),
    ).rejects.toMatchObject({
      code: "DEVELOPER_API_SECRETS_UNCONFIGURED",
      status: 503,
    });
  });

  it("activates cleanly when dual-control approved and cryptographic keys are configured", async () => {
    const db = {
      systemSetting: {
        findUnique: async ({ where }: { where: { key: string } }) =>
          where.key === DEVELOPER_API_ACTIVATION_SETTING_KEY ? { value: validApprovedSetting } : null,
      },
    };
    const state = await resolveDeveloperApiActivationState({
      db,
      env: validEnv,
      now: new Date("2026-11-24T10:00:00.000Z"),
    });
    expect(state.approved).toBe(true);
    expect(state.runtimeConfigured).toBe(true);
    expect(state.active).toBe(true);
    expect(state.blockerCode).toBeNull();

    await expect(
      assertDeveloperApiProductionReady({
        db,
        env: validEnv,
        now: new Date("2026-11-24T10:00:00.000Z"),
      }),
    ).resolves.toBeUndefined();

    // Verify deterministic HMAC & webhook signing primitives can actually operate with these secrets
    const digest = createHmac("sha256", validEnv.DEVELOPER_API_CREDENTIAL_HMAC_KEY).update("kt_live_sample").digest("hex");
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe("Live application registration and credential issuance", () => {
  const application = {
    id: "owned", ownerUserId: "owner", storeId: "shop", environment: "LIVE" as const,
    name: "Parcel status", businessPurpose: "Allow a store to check its own parcel statuses.",
    status: "APPROVED", approvedByUserId: "reviewer", approvedEnvironment: "LIVE",
    approvedOwnerSnapshot: { ownerUserId: "owner", storeId: "shop" },
  };
  const grant = { id: "grant", status: "ACTIVE", environment: "LIVE", applicationId: "owned" };
  const args = { application, scopeGrant: grant, actorUserId: "owner" };

  it("checks the live setting again on issuance and respects revocation and owner binding", async () => {
    const { DeveloperApplicationService, CredentialService, DeveloperTermsService } = await import("@/lib/developer-api/services");
    const db = {
      systemSetting: { findUnique: vi.fn().mockResolvedValue(null) },
      developerApplication: { create: vi.fn().mockResolvedValue(application) },
      developerApiCredential: { create: vi.fn().mockResolvedValue({ id: "key" }) },
    };
    const terms = new DeveloperTermsService(db);
    const accepted = vi.spyOn(terms, "assertAccepted").mockResolvedValue(undefined);
    const apps = new DeveloperApplicationService(db);
    const credentials = new CredentialService(db, terms);
    try {
      for (const [key, value] of Object.entries(validEnv)) vi.stubEnv(key, value);
      await expect(apps.create(application)).rejects.toMatchObject({ code: DEVELOPER_API_PRODUCTION_LOCK_REASON });
      expect(db.developerApplication.create).not.toHaveBeenCalled();
      db.systemSetting.findUnique.mockResolvedValue({ value: validApprovedSetting });
      await expect(apps.create(application)).resolves.toBe(application);
      await expect(credentials.create({ ...args, application: { ...application, storeId: "other" } })).rejects.toMatchObject({ code: "DEVELOPER_CREDENTIAL_ISSUANCE_DENIED" });
      await expect(credentials.create({ ...args, scopeGrant: { ...grant, environment: "TEST" } })).rejects.toMatchObject({ code: "API_SCOPE_GRANT_MISMATCH" });
      await expect(credentials.create(args)).resolves.toMatchObject({ record: { id: "key" } });
      expect(accepted).toHaveBeenCalledWith("owned");
      db.systemSetting.findUnique.mockResolvedValue({ value: { ...validApprovedSetting, status: "REVOKED" } });
      await expect(credentials.create(args)).rejects.toMatchObject({ code: DEVELOPER_API_PRODUCTION_LOCK_REASON });
      expect(db.developerApiCredential.create).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
