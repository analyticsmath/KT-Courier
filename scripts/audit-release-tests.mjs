import { readFileSync, writeFileSync } from "node:fs";
import { scanCurrentDeferralInventory, verifyCriticalSkipCrosswalk, dispositionForScope } from "./verify-critical-skip-closure.mjs";

const manifest = JSON.parse(readFileSync("docs/production-closure/critical-skip-crosswalk.json", "utf8"));
const inventory = scanCurrentDeferralInventory();
verifyCriticalSkipCrosswalk(inventory, manifest);
const rows = inventory.map(({ file, classification }) => {
  if (classification !== "RELEASE_CRITICAL") {
    const scope = dispositionForScope({ file, classification }, manifest);
    return { file, classification, status: scope.disposition, reason: scope.authority };
  }
  const source = readFileSync(file, "utf8");
  const conditional = /skipIf|describeReal|describeCatalogIntegration|isLocalValidationServerAvailable|\[SKIP_DB_EXECUTION\]/.test(source);
  return {
    file, classification,
    status: conditional ? "MUST_EXECUTE_WITH_DISPOSABLE_FLAGS" : "OPEN_ENGINEERING",
    reason: conditional ? "Safety guard must be enabled only in disposable infrastructure; certification rejects actual skips/early-return markers." : "Active launch capability still contains a placeholder; must be replaced with executable functional assertions.",
  };
});
const removed = manifest.releaseCriticalTests.filter((row) => Object.hasOwn(row, "sourceDeferralRemoved"));
const openCriticalPlaceholders = rows.filter((row) => row.status === "OPEN_ENGINEERING").length;
const text = [
  "# Test deferral audit", "",
  "Generated from the current test tree and checked against the reviewed critical-skip crosswalk. This inventory does not make an exclusion or placeholder a pass. Optional features stay inactive until independently certified. The production certification wrapper rejects non-zero skipped/todo/pending/flaky counts and safety early-return markers.",
  "", "| File | Classification | Status | Reason |", "|---|---|---|---|",
  ...rows.map((row) => `| ${row.file} | ${row.classification} | ${row.status} | ${row.reason} |`),
  "", `Audited files with current skip/deferral markers: ${rows.length}. Release-critical open placeholders: ${openCriticalPlaceholders}.`,
  "", "## Resolved source deferrals — mandatory execution retained", "",
  ...removed.map((row) => `- \`${row.file}\`: ${row.sourceDeferralRemoved.reason}`),
  "", `Required release-critical execution inventory: ${manifest.releaseCriticalTests.length} test files and ${manifest.supportingHelpers.length} supporting helper(s). Source-marker removal alone is never proof of a passing test.`, "",
];
writeFileSync("docs/production-closure/TEST_DEFERRALS.md", text.join("\n"));
console.log(JSON.stringify({ files: rows.length, openCriticalPlaceholders, resolvedMarkers: removed.length, requiredCriticalTestFiles: manifest.releaseCriticalTests.length }));
