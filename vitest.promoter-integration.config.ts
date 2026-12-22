import { defineConfig } from "vitest/config";
import tsconfigPaths from "vite-tsconfig-paths";

const database = process.env.PHASE25_DISPOSABLE_DATABASE_URL;
if (!database) throw new Error("PHASE25_DISPOSABLE_DATABASE_URL must identify the isolated migrated test database.");

export default defineConfig({ plugins: [tsconfigPaths()], test: {
  environment: "node", include: ["tests/integration/promoter-*.integration.test.ts"],
  fileParallelism: false, maxWorkers: 1, testTimeout: 60_000,
  env: { DATABASE_URL: database, PHASE25_DISPOSABLE_DATABASE_URL: database },
} });
