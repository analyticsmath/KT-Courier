import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();

function resolveImport(from: string, spec: string): string | null {
  let base: string | null = null;
  if (spec.startsWith("@/")) base = path.join(root, spec.slice(2));
  else if (spec.startsWith(".")) base = path.resolve(path.dirname(from), spec);
  if (!base) return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
    if (existsSync(candidate) && /\.(ts|tsx)$/.test(candidate)) return candidate;
  }
  return null;
}

function reachable(entry: string): Set<string> {
  const seen = new Set<string>();
  const stack = [path.join(root, entry)];
  while (stack.length) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/(?:import|export)\s[^;]*?from\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g)) {
      const next = resolveImport(file, match[1] ?? match[2]);
      if (next) stack.push(next);
    }
  }
  return seen;
}

describe("customer payment runtime isolation from release-evidence manifests", () => {
  it.each([
    "lib/payments/providers/payment-provider-registry.ts",
    "lib/runtime/commercial-release-authority.server.ts",
    "lib/payments/controlled-acceptance.service.ts",
    "lib/marketplace-checkout/controlled-acceptance-bridge.ts",
  ])("%s never reaches the evidence module that reads docs/production-closure JSON", (entry) => {
    const files = [...reachable(entry)].map((f) => path.relative(root, f).replaceAll("\\", "/"));
    expect(files).not.toContain("lib/production-readiness/evidence.ts");
  });
});
