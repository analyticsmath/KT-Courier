import { describe, expect, it } from "vitest";
import { isDisposableBrowserTargetAllowed } from "../../lib/testing/safe-postgres-validator";

const origin = "http://localhost:34567";
const env = {
  NODE_ENV: "test",
  KT_RUNTIME_ENV: "e2e",
  KT_NETWORK_DISABLED: "true",
  KT_E2E_NETWORK_INTERNAL: "true",
  KT_LOCAL_STOREFRONT_VALIDATION: "true",
  KT_LOCAL_CHECKOUT_VALIDATION: "true",
  DATABASE_URL: "postgresql://user:password@127.0.0.1:5433/kt_phase75_e2e?schema=public",
  PLAYWRIGHT_BASE_URL: origin,
  E2E_BASE_URL: origin,
} as NodeJS.ProcessEnv;

describe("disposable browser mutation target boundary", () => {
  it("accepts only the owned E2E runner with the matching loopback origin", () => {
    expect(isDisposableBrowserTargetAllowed(origin, env)).toBe(true);
    const ip = "http://127.0.0.1:34567";
    expect(isDisposableBrowserTargetAllowed(ip, { ...env, PLAYWRIGHT_BASE_URL: ip, E2E_BASE_URL: ip })).toBe(true);
  });

  it.each([
    "https://ktcouriers.com",
    "http://localhost.evil.test:34567",
    "http://localhost@ktcouriers.com:34567",
    "http://user:password@localhost:34567",
    "https://localhost:34567",
    "http://localhost",
    "http://localhost:34567/shop",
    "http://localhost:34567/?q=1",
    "http://localhost:34567/#shop",
  ])("rejects unsafe targets even if every browser URL agrees (%s)", (target) => {
    expect(isDisposableBrowserTargetAllowed(target, { ...env, PLAYWRIGHT_BASE_URL: target, E2E_BASE_URL: target })).toBe(false);
  });

  it.each([
    { KT_RUNTIME_ENV: "production" },
    { KT_NETWORK_DISABLED: "false" },
    { KT_E2E_NETWORK_INTERNAL: "false" },
    { KT_LOCAL_STOREFRONT_VALIDATION: "false" },
    { KT_LOCAL_CHECKOUT_VALIDATION: "false" },
    { DATABASE_URL: "postgresql://user:password@127.0.0.1:5432/kt_courier" },
    { DATABASE_URL: "postgresql://user:password@127.0.0.1:5432/another_test" },
    { DATABASE_URL: "postgresql://user:password@database.example.com/kt_phase75_e2e" },
    { PLAYWRIGHT_BASE_URL: "https://ktcouriers.com" },
    { E2E_BASE_URL: "http://localhost:34568" },
  ])("rejects missing, production or mismatching runner identity (%j)", (overrides) => {
    expect(isDisposableBrowserTargetAllowed(origin, { ...env, ...overrides })).toBe(false);
  });
});
