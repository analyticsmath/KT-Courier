import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("passes both isolated validation lanes to the actual fixture container and checks public projection before browsers", () => {
  const runner = readFileSync("scripts/e2e-test.mjs", "utf8");
  const line = runner.split("\n").find(value => value.includes("scripts/create-e2e-fixtures.ts"));
  expect(line).toContain('"-e", "KT_LOCAL_CHECKOUT_VALIDATION=true"');
  expect(line).toContain('"-e", "KT_LOCAL_STOREFRONT_VALIDATION=true"');
  expect(line).toContain('"-e", "KT_NETWORK_DISABLED=true"');
  const fixtures = readFileSync("scripts/create-e2e-fixtures.ts", "utf8");
  expect(fixtures.indexOf("await assertDisposableCheckoutFixturesPublic()")).toBeGreaterThan(fixtures.indexOf("await createDisposableResidualCatalog()"));
  expect(fixtures.indexOf("await assertDisposableCheckoutFixturesPublic()")).toBeGreaterThan(fixtures.indexOf("await createDisposableCheckoutAuthorities()"));
});
