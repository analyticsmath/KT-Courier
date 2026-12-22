import { describe, expect, it } from "vitest";
import { activePublicProductDocumentSql, activePublicStoreDocumentSql, activeQaProductDocumentSql, activeQaStoreDocumentSql } from "@/lib/storefront/sql-store-publication";

function sqlString(fragment: { sql: string }) {
  return fragment.sql.replace(/\\s+/g, " ");
}

describe("public catalogue reflects current reviewed store checkout authority", () => {
  it.each([
    ["store", activePublicStoreDocumentSql],
    ["product", activePublicProductDocumentSql],
  ])("requires independent, non-expired evidence on %s reads", (_, fragment) => {
    const sql = sqlString(fragment);
    expect(sql).toContain('"StoreCheckoutCertification"');
    expect(sql).toContain('cert."expiresAt" > CURRENT_TIMESTAMP');
    expect(sql).toContain('cert."approvedByUserId" <> cert."preparedByUserId"');
    expect(sql).toContain('cert."routeEvidenceDigest"');
    expect(sql).toContain('cert."checkoutEvidenceDigest"');
    expect(sql).toContain('pickup."storeId" = store."id"');
    expect(sql).not.toContain('pickup."id" = COALESCE(store."defaultPickupAddressId"');
    expect(sql).toContain("pickup.\"type\" = 'PICKUP'");
    expect(sql).toContain('cert."pickupFingerprint"');
    expect(sql).toContain('"StoreSellerLegalIdentity"');
    expect(sql).toContain("identity.\"status\" = 'APPROVED'");
    expect(sql).toContain('"StoreOrderOperationalPolicy"');
    expect(sql).toContain("policy.\"status\" = 'ACTIVE'");
    expect(sql).toContain('cert."evidenceType" = \'REAL_STORE_CATALOG_CHECKOUT_CAPABILITY_PROOF\'');
    expect(sql).toContain('cert."engineProofDigest"');
    expect(sql).toContain("COALESCE(cert.\"proofOfferReference\", '') ~ '[^[:space:]]'");
    expect(sql).toContain("COALESCE(cert.\"proofPriceVersionReference\", '') ~ '[^[:space:]]'");
    expect(sql).toContain('cert."sourceCommerceReadinessRevision" = store."commerceReadinessRevision"');
    expect(sql).toContain('cert."globalPolicyRevision"');
    expect(sql).toContain('"CommissionPlan"');
    expect(sql).toContain('"StorefrontProductDocument"');
    expect(sql).toContain('"StoreCatalogOffer"');
    expect(sql).toContain('store."status" = \'ACTIVE\'');
  });
  it("ties catalogue product offers to the correct exact store, not just the same slug", () => {
    expect(sqlString(activePublicProductDocumentSql)).toContain('store."id" = "StorefrontProductDocument"."storeId"');
  });
  it("does not reuse a historical projection as live certification", () => {
    expect(sqlString(activePublicStoreDocumentSql)).toContain('store."id" = "StorefrontStoreDocument"."storeId"');
  });
  it("enforces exact pickup fingerprint canonical JSON key parity with pickupCertificationFingerprint", () => {
    const sql = sqlString(activePublicStoreDocumentSql);
    expect(sql).toContain('"storeId":');
    expect(sql).toContain('"addressId":');
    expect(sql).toContain('"street":');
    expect(sql).toContain('"suburb":');
    expect(sql).toContain('pickup."suburb"');
    expect(sql).toContain('"city":');
    expect(sql).toContain('"province":');
    expect(sql).toContain('"postcode":');
    expect(sql).toContain('"country":');
    expect(sql).toContain('"lat":');
    expect(sql).toContain('"lng":');
    expect(sql).toContain('"placeId":');
    expect(sql).toContain("FM990.0000000");
  });
});

it("rejects ambiguous, future-dated, self-approved or unrelated commission authority on public queries", () => {
  for (const fragment of [activePublicStoreDocumentSql, activePublicProductDocumentSql]) {
    const sql = fragment.sql;
    expect(sql).toContain("AND 1 = (");
    expect(sql).toContain("SELECT COUNT(*)");
    expect(sql).toContain('plan."scopeKey" = \'STORE:\' || store."id"');
    expect(sql).toContain('plan."basisType" = \'ORDER_SUBTOTAL\'');
    expect(sql).toContain('plan."approvedAt" <= CURRENT_TIMESTAMP');
    expect(sql).toContain('plan."approvedByUserId" <> plan."createdByUserId"');
  }
});

it("excludes QA-only certificates from both public SQL reads without suppressing the isolated QA lane", () => {
  for (const fragment of [activePublicStoreDocumentSql, activePublicProductDocumentSql]) {
    expect(fragment.sql).toContain(`cert."proofMetadata"->'qaAcceptanceOnly'`);
    expect(fragment.sql).toContain('cert."approvedAt" <= CURRENT_TIMESTAMP');
    expect(fragment.sql).toContain('FROM "CommissionPolicyRule" rule');
  }
  for (const fragment of [activeQaStoreDocumentSql, activeQaProductDocumentSql]) {
    expect(fragment.sql).not.toContain("qaAcceptanceOnly");
    expect(fragment.sql).toContain('store."isQaAcceptance" = true');
  }
});
