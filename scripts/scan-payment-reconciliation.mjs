import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

export function parsePaymentReconciliationOptions(argv) {
  let mode = "DRY_RUN";
  let modeSeen = false;
  let limit = 100;
  let limitSeen = false;
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    if (option === "--apply" || option === "--dry-run") {
      if (modeSeen) throw new Error("Choose only one of --apply or --dry-run.");
      modeSeen = true;
      mode = option === "--apply" ? "APPLY" : "DRY_RUN";
    } else if (option === "--limit") {
      const value = argv[++index];
      if (limitSeen || !/^\d+$/.test(value ?? "") || Number(value) < 1 || Number(value) > 500) {
        throw new Error("--limit must be specified once with an integer between 1 and 500.");
      }
      limitSeen = true;
      limit = Number(value);
    } else {
      throw new Error("Use --dry-run or --apply and optional --limit 1..500.");
    }
  }
  return Object.freeze({ mode, limit });
}

export function runPaymentReconciliationScan(argv = process.argv.slice(2)) {
  const { mode, limit } = parsePaymentReconciliationOptions(argv);
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  // Reuse the leased production processor. This entry point owns no payment,
  // refund, ledger or reconciliation mutation logic.
  const result = spawnSync(process.execPath, [
    "--import", "tsx",
    path.join(root, "scripts/scan-payment-reconciliation.worker.ts"),
    mode === "APPLY" ? "--apply" : "--dry-run", "--limit", String(limit),
  ], { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    runPaymentReconciliationScan();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Payment reconciliation scan failed.");
    process.exitCode = 1;
  }
}
