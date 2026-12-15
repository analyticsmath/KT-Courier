import { prisma } from "../lib/db/prisma";
import { executeRegisteredProcessor } from "../lib/processors/processor-service";
import { parsePaymentReconciliationOptions } from "./scan-payment-reconciliation.mjs";

async function main() {
  try {
    const options = parsePaymentReconciliationOptions(process.argv.slice(2));
    const result = await executeRegisteredProcessor({
      name: "scan-payment-reconciliation",
      mode: options.mode === "APPLY" ? "APPLY" : "DRY_RUN",
      batchSize: options.limit,
    });
    console.log(JSON.stringify(result));
    if (!result.success) process.exitCode = 1;
  } catch {
    console.error("Payment reconciliation processor failed. Review the persisted processor run for details.");
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

void main().catch(() => {
  console.error("Payment reconciliation worker could not finish cleanly.");
  process.exitCode = 1;
});
