import { describe, expect, it, vi } from "vitest";
const { findMany, auth } = vi.hoisted(() => ({ findMany: vi.fn(), auth: vi.fn() }));
vi.mock("@/lib/db/prisma", () => ({ prisma: { promoterMarketingAsset: { findMany } } }));
vi.mock("@/lib/auth/permissions", () => ({ hasPermission: vi.fn() }));
vi.mock("@/lib/promoters/api-policy", () => ({
  requirePromoterRead: auth,
  promoterJson: (body: unknown) => Response.json(body, { headers: { "Cache-Control": "no-store" } }),
}));
import { getPromoterAssets } from "@/lib/promoter-presentation/promoter-data";
import { GET } from "@/app/api/promoter/assets/route";
import type { NextRequest } from "next/server";

const now = new Date("2026-12-17T08:00:00.000Z");
const asset = { id: "private-id", publicReference: "PMA-PUBLIC", title: "Approved guide", status: "APPROVED", description: null, requiredDisclosure: "Ad", approvedAt: now, trustedAssetReference: "private-storage-key" };

describe("promoter marketing asset access", () => {
  it("restricts programme-specific assets to current active enrolment and uses an allow-listed projection", async () => {
    findMany.mockResolvedValue([asset]);
    const result = await getPromoterAssets("promoter-a", now);
    const query = findMany.mock.calls[0][0];
    expect(query.where).toMatchObject({
      status: "APPROVED",
      approvedAt: { not: null, lte: now },
      OR: [
        { programVersionId: null },
        { programVersion: { status: "ACTIVE", startsAt: { lte: now }, OR: [{ endsAt: null }, { endsAt: { gt: now } }], enrollments: { some: { promoterAccountId: "promoter-a", status: "ACTIVE" } } } },
      ],
    });
    expect(query.select).not.toHaveProperty("trustedAssetReference");
    expect(result).toEqual([{ id: "PMA-PUBLIC", publicReference: "PMA-PUBLIC", title: "Approved guide", status: "APPROVED", description: null, requiredDisclosure: "Ad", approvedAt: now }]);
  });
  it("uses the authenticated account and never returns a raw storage reference", async () => {
    auth.mockResolvedValue({ account: { id: "promoter-b" } });
    findMany.mockResolvedValue([asset]);
    const response = await GET(new Request("https://ktcouriers.com/api/promoter/assets?accountId=promoter-a") as NextRequest);
    expect(findMany.mock.calls[0][0].where.OR[1].programVersion.enrollments.some.promoterAccountId).toBe("promoter-b");
    if (!response) throw new Error("Expected a response");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(JSON.stringify(await response.json())).not.toContain("private-storage-key");
  });
  it("does not query assets after the permission guard rejects access", async () => {
    auth.mockResolvedValue({ response: new Response(null, { status: 403 }) });
    const response = await GET(new Request("https://ktcouriers.com/api/promoter/assets") as NextRequest);
    if (!response) throw new Error("Expected a response");
    expect(response.status).toBe(403);
    expect(findMany).not.toHaveBeenCalled();
  });
});
