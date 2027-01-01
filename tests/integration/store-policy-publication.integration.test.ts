import { randomUUID } from "node:crypto";
import { beforeAll, expect, it } from "vitest";
import { prisma } from "@/lib/db/prisma";
import { requireDisposableAuditDatabase } from "@/scripts/disposable-audit-database-guard";
import { INITIAL_STORE_ORDER_POLICY_PROPOSAL } from "@/lib/store-orders/initial-operational-policy";
import { activateStoreOrderOperationalPolicy as activate, createStoreOrderOperationalPolicy as create,
  submitStoreOrderOperationalPolicy as submit, approveStoreOrderOperationalPolicy as approve } from "@/lib/store-orders/operational-policy.service";

beforeAll(() => requireDisposableAuditDatabase(prisma, "store_policy"));

it("publishes only reviewed, current policy versions and rolls back an invalid replacement", async () => {
  const owner = await prisma.user.create({ data: { role: "SUPER_ADMIN", status: "ACTIVE", email: randomUUID() + "@example.test" } });
  const admin = await prisma.user.create({ data: { role: "ADMIN", status: "ACTIVE", email: randomUUID() + "@example.test" } });
  const draft = { ...INITIAL_STORE_ORDER_POLICY_PROPOSAL, name: "Policy " + randomUUID(), effectiveFrom: new Date(Date.now() - 60_000) };
  const command = { ownerAction: "CREATE_AND_PUBLISH", activatedByUserId: owner.id, draft, expectedActive: null } as const;
  const policies = prisma.storeOrderOperationalPolicy;
  const active = () => policies.findMany({ where: { status: "ACTIVE" } });
  await expect(activate({ ...command, activatedByUserId: admin.id })).rejects.toMatchObject({ code: "STORE_ORDER_POLICY_OWNER_REQUIRED" });
  const first = await activate(command);
  expect(first).toMatchObject({ approvedByUserId: owner.id, status: "ACTIVE" });
  for (const dates of [{ effectiveFrom: new Date(Date.now() + 60_000) }, { effectiveUntil: new Date(Date.now() - 1_000) }]) {
    await expect(activate({ ...command, expectedActive: first.publicReference, draft: { ...draft, versionNumber: 2, ...dates } }))
      .rejects.toMatchObject({ code: "STORE_ORDER_POLICY_INVALID" });
    expect(await active()).toEqual([first]);
    expect(await policies.count({ where: { name: draft.name } })).toBe(1);
  }
  const second = await create({ ...draft, versionNumber: 2 });
  const publish = { ownerAction: "PUBLISH", activatedByUserId: owner.id, publicReference: second.publicReference,
    expectedStatus: "DRAFT", expectedActive: first.publicReference } as const;
  await expect(activate({ ...publish, expectedActive: null })).rejects.toMatchObject({ code: "STORE_ORDER_POLICY_CONFLICT" });
  await submit(second.publicReference);
  await expect(activate(publish)).rejects.toMatchObject({ code: "STORE_ORDER_POLICY_CONFLICT" });
  const replacement = await activate({ ...publish, expectedStatus: "UNDER_REVIEW" as const });
  expect(await active()).toEqual([replacement]);
  expect(await prisma.storeOrderOperationalPolicyHistory.findFirst({ where: { operationalPolicyId: second.id } }))
    .toMatchObject({ actorUserId: owner.id, eventType: "OWNER_APPROVED_AND_ACTIVATED", safeEvidence: { replacedReference: first.publicReference } });
  const third = await create({ ...draft, versionNumber: 3 });
  await submit(third.publicReference);
  await approve({ publicReference: third.publicReference, approvedByUserId: admin.id });
  await expect(activate({ publicReference: third.publicReference, activatedByUserId: admin.id }))
    .rejects.toMatchObject({ code: "STORE_ORDER_POLICY_APPROVAL_SEPARATION" });
  expect(await active()).toEqual([replacement]);
  await expect(activate({ publicReference: third.publicReference, activatedByUserId: owner.id }))
    .resolves.toMatchObject({ status: "ACTIVE", approvedByUserId: admin.id });
});
