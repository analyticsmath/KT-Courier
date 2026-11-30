import { runSafePostgresIntegrationSuite } from "./safe-postgres-runner.mjs";
import { spawnSync } from "node:child_process";
import process from "node:process";
import path from "node:path";

const result = await runSafePostgresIntegrationSuite({
  suiteKey: "STOREFRONT",
  configFile: "vitest.storefront-integration.config.ts",
  runnerMode: "cli",
});

if (result.exitCode !== 0) process.exit(result.exitCode);
if (process.env.KT_PG18_COMPATIBILITY_APPROVED === "true") {
  const verification = spawnSync(process.execPath, [path.join("scripts", "verify-postgres18-compatibility.mjs"), "storefront"], {
    cwd: process.cwd(),
    env: process.env,
    stdio: "inherit",
    shell: false,
  });
  process.exit(verification.status ?? 1);
}
process.exit(0);
