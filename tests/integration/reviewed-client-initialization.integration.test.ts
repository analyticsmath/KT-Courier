import { requiredDomainNotificationDefinitions } from "@/lib/notifications/required-domain-definitions";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { prisma } from "@/lib/db/prisma";
import { loadPublishedPolicy, publicPolicyDefinitions, type PublicPolicyId } from "@/lib/public-legal/published-policy";

const databaseUrl = new URL(process.env.DATABASE_URL ?? "postgres://localhost/absent");
const enabled = process.env.NODE_ENV !== "production" &&
  process.env.KT_ALLOW_ISOLATED_POSTGRES_TESTS === "1" &&
  ["localhost", "127.0.0.1", "::1"].includes(databaseUrl.hostname) &&
  databaseUrl.pathname === "/kt_launch_client_initialization_test" &&
  databaseUrl.username === "kt_closure_test";
describe.skipIf(!enabled)("reviewed client initialization on isolated PostgreSQL", () => {
  it("publishes the actual canonical policies and confirmed tariff once, leaving parcel examples as drafts", async () => {
    await prisma.user.create({ data: { email: "reviewed-admin@example.test", role: "SUPER_ADMIN", status: "ACTIVE" } });
    const execute = (script: string) => execFileSync(process.execPath, ["--import", "tsx", script], { env: process.env, timeout: 60_000, stdio: "pipe" });
    execute("scripts/initialize-client-delivery.ts");
    execute("scripts/initialize-reviewed-client-launch.ts");
    const company = await prisma.companyProfileVersion.findMany();
    expect(company).toHaveLength(1);
    expect(company[0].registrationNumber).toBe("2024/475266/07");
    const profiles = await prisma.parcelProfileVersion.findMany();
    expect(profiles).toHaveLength(3);
    expect(profiles.every((p) => p.status === "DRAFT")).toBe(true);
    const express = await prisma.deliveryServiceDefinition.findMany({ where: { stableKey: "CLIENT_EXPRESS" }, orderBy: { versionNumber: "asc" } });
    expect(express).toHaveLength(2);
    expect(express[1].status).toBe("ACTIVE");
    expect(express[1].pricingPolicy).toMatchObject({ tariffs: { SMALL: { baseFee: "5.50", perKmRate: "5.50" }, MEDIUM: { baseFee: "8.50", perKmRate: "5.50" }, LARGE: { baseFee: "13.00", perKmRate: "5.50" } } });
    const before = await prisma.legalDocumentVersion.findMany({ orderBy: { id: "asc" } });
    expect(before).toHaveLength(4);
    for (const id of Object.keys(publicPolicyDefinitions) as PublicPolicyId[]) {
      const policy = await loadPublishedPolicy(id);
      expect(policy?.version).toBe("2026-10-06-client-v1");
      expect(policy?.content.length).toBeGreaterThan(1000);
    }
    const notificationState = async () => ({
      templates: await prisma.notificationTemplate.findMany({ orderBy: { key: "asc" }, select: { id: true, key: true } }),
      versions: await prisma.notificationTemplateVersion.findMany({ orderBy: { id: "asc" }, select: { id: true, templateId: true, status: true, approvedAt: true } }),
      policies: await prisma.notificationRecipientPolicyVersion.findMany({ orderBy: { key: "asc" }, select: { id: true, key: true, status: true } }),
      routes: await prisma.notificationEventRoute.findMany({ orderBy: { key: "asc" }, select: { id: true, key: true } }),
      routeVersions: await prisma.notificationEventRouteVersion.count(),
      deliveries: await prisma.notificationDelivery.count(),
    });
    const prepared = await notificationState();
    const definitions = requiredDomainNotificationDefinitions;
    expect(prepared.templates.map(t => t.key).sort()).toEqual(definitions.map(d => d.templateKey).sort());
    expect(prepared.routes.map(r => r.key).sort()).toEqual(definitions.map(d => d.routeKey).sort());
    expect(prepared.policies.map(p => p.key).sort()).toEqual([...new Set(definitions.map(d => d.recipientPolicyKey))].sort());
    expect(prepared.policies.every(p => p.status === "DRAFT")).toBe(true);
    expect(prepared.versions.map(v => v.templateId).sort()).toEqual(prepared.templates.map(t => t.id).sort());
    expect(prepared.versions.every(v => v.status === "UNDER_REVIEW" && !v.approvedAt)).toBe(true);
    expect(prepared.routeVersions).toBe(0);
    expect(prepared.deliveries).toBe(0);
    execute("scripts/initialize-reviewed-client-launch.ts");
    expect(await notificationState()).toEqual(prepared);
    expect(await prisma.legalDocumentVersion.findMany({ orderBy: { id: "asc" } })).toEqual(before);
    expect(await prisma.companyProfileVersion.count()).toBe(1);
    expect(await prisma.parcelProfileVersion.count()).toBe(3);
    expect(await prisma.deliveryServiceDefinition.count({ where: { stableKey: "CLIENT_EXPRESS" } })).toBe(2);
  }, 120_000);
});
