import { expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { requireDisposableStoreSettlementDatabase } from "@/scripts/disposable-store-settlement-guard";
import { createUser, uniqueTag } from "./phase7-5-fixtures";
import {
  GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY, OPTIONAL_MODULE_SPECS,
  requestCommercialLaunchScope, requestOptionalModuleActivation,
} from "@/lib/governance/commercial-scope";
import { GOVERNED_MODULES, requestModuleActivation } from "@/lib/governance/module-activation";

it("commits both owner events together and rolls back a denied or unconfigured activation", async () => {
  requireDisposableStoreSettlementDatabase();
  const tag = uniqueTag("activation");
  const owner = await createUser(tag + "-owner", "SUPER_ADMIN");
  const admin = await createUser(tag + "-admin", "ADMIN");
  const keys = [
    GOVERNED_COMMERCIAL_LAUNCH_SCOPE_KEY, OPTIONAL_MODULE_SPECS.ADVERTISING.settingKey,
    GOVERNED_MODULES.REPORTING.settingKey,
  ];
  const where = { key: { in: keys } };
  const original = await prisma.systemSetting.findMany({ where });
  const input = { approve: true, expectedVersion: 0, reason: "Reviewed disposable configuration" };
  const scope = { ...input, mode: "FULL_COMMERCIAL_SCOPE" } as const;
  const optional = { ...input, moduleKey: "ADVERTISING" } as const;
  const env = { AD_SECRET: "disposable-advertising-test-run-signing-key" };
  const reporting = { ...input, moduleKey: "REPORTING" };
  const runtime = { runtimeCheck: () => ({ configured: true, blockerCode: "", summary: "Ready" }) };
  try {
    await prisma.systemSetting.deleteMany({ where });
    await expect(requestCommercialLaunchScope(admin.id, scope)).rejects.toMatchObject({ status: 403 });
    await expect(requestOptionalModuleActivation(admin.id, optional, { env })).rejects.toMatchObject({ status: 403 });
    await expect(requestModuleActivation(admin.id, reporting, runtime)).rejects.toMatchObject({ status: 403 });
    await expect(requestOptionalModuleActivation(owner.id, optional, { env: {} })).rejects.toMatchObject({ status: 422 });
    expect(await prisma.systemSetting.count({ where })).toBe(0);
    const draft = await requestCommercialLaunchScope(admin.id, { ...scope, approve: false });
    expect(draft).toMatchObject({ approved: false, version: 1, mode: "CORE_LAUNCH_V1", proposal: { mode: scope.mode, excludedCapabilities: [] } });
    await expect(requestCommercialLaunchScope(owner.id, scope)).rejects.toMatchObject({ status: 409 });
    expect(await requestCommercialLaunchScope(owner.id, { ...scope, expectedVersion: 1 }))
      .toMatchObject({ approved: true, version: 3, mode: scope.mode, approvedByUserId: owner.id });
    expect(await requestOptionalModuleActivation(owner.id, optional, { env })).toMatchObject({ active: true, version: 2 });
    expect(await requestModuleActivation(owner.id, reporting, runtime)).toMatchObject({ active: true, version: 2 });
    for (const key of keys) {
      const saved = await prisma.systemSetting.findUniqueOrThrow({ where: { key } });
      expect(saved.value).toMatchObject({ status: "APPROVED", ownerApproved: true, approvedByUserId: owner.id });
      expect(await prisma.adminActivityLog.count({ where: { actorUserId: owner.id, entityId: key } })).toBe(2);
    }
  } finally {
    await prisma.systemSetting.deleteMany({ where });
    for (const setting of original) await prisma.systemSetting.create({ data: { ...setting, value: setting.value ?? Prisma.JsonNull } });
  }
});
