import { defineConfig } from "vitest/config";
import tsconfigPaths from "vite-tsconfig-paths";

export default defineConfig({
  plugins: [tsconfigPaths()],
  test: {
    environment: "node",
    include: ["tests/integration/**/*.integration.test.ts", "tests/phase-b/private-media-vehicle-postgres.test.ts", "tests/phase-b/managed-marketing-revenue-reporting-postgres.test.ts", "tests/phase-b/privacy-*-postgres.test.ts"],
    setupFiles: ["tests/setup.ts"],
    clearMocks: true,
    restoreMocks: true,
    fileParallelism: false,
    maxWorkers: 1,
    // Real PostgreSQL workflows include migrations, ledger writes and retries.
    testTimeout: 60_000,
  },
});
