import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { expect, it } from "vitest";

it("adds independent seller reviews without changing historical orders or delivery reviews", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE "MarketplaceStoreOrder" (id text primary key, amount integer);
      CREATE TABLE "DeliveryReview" (id text primary key, rating integer);
      INSERT INTO "MarketplaceStoreOrder" VALUES ('a', 450), ('b', 999);
      INSERT INTO "DeliveryReview" VALUES ('delivery-a', 5);
    `);
    await db.exec(readFileSync(new URL("../../prisma/migrations/20261220010000_marketplace_store_reviews/migration.sql", import.meta.url), "utf8"));
    expect((await db.query('SELECT * FROM "MarketplaceStoreOrder" ORDER BY id')).rows).toEqual([{ id: "a", amount: 450 }, { id: "b", amount: 999 }]);
    expect((await db.query('SELECT * FROM "DeliveryReview"')).rows).toEqual([{ id: "delivery-a", rating: 5 }]);
    expect((await db.query('SELECT * FROM "MarketplaceStoreReview"')).rows).toEqual([]);
    await db.exec(`INSERT INTO "MarketplaceStoreReview" (id, "marketplaceStoreOrderId", rating, body) VALUES ('r1','a',2,'Verified seller review')`);
    await expect(db.exec(`INSERT INTO "MarketplaceStoreReview" (id, "marketplaceStoreOrderId", rating, body) VALUES ('r2','a',3,'Duplicate review')`)).rejects.toThrow();
    await expect(db.exec(`INSERT INTO "MarketplaceStoreReview" (id, "marketplaceStoreOrderId", rating, body) VALUES ('r3','b',6,'Invalid rating')`)).rejects.toThrow();
    await expect(db.exec(`INSERT INTO "MarketplaceStoreReview" (id, "marketplaceStoreOrderId", rating, body) VALUES ('r4','absent',3,'Missing order')`)).rejects.toThrow();
    await expect(db.exec(`UPDATE "MarketplaceStoreReview" SET response = 'Incomplete reply' WHERE id='r1'`)).rejects.toThrow();
    await db.exec(`UPDATE "MarketplaceStoreReview" SET response='Complete reply', "respondedByUserId"='seller', "respondedAt"=CURRENT_TIMESTAMP WHERE id='r1'`);
    await expect(db.exec(`DELETE FROM "MarketplaceStoreOrder" WHERE id='a'`)).rejects.toThrow();
    expect((await db.query('SELECT id, rating, response FROM "MarketplaceStoreReview"')).rows).toEqual([{ id: "r1", rating: 2, response: "Complete reply" }]);
  } finally {
    await db.close();
  }
}, 30_000);
