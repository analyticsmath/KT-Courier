import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export function computeMigrationsDigest(migrationsDir = path.resolve("prisma", "migrations")) {
  if (!existsSync(migrationsDir)) {
    throw new Error(`Prisma migrations directory not found: ${migrationsDir}`);
  }
  const entries = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const hash = createHash("sha256");
  let migrationFileCount = 0;
  for (const folder of entries) {
    const sqlPath = path.join(migrationsDir, folder, "migration.sql");
    if (!existsSync(sqlPath)) continue;
    migrationFileCount += 1;
    hash.update(`${folder}\0`);
    hash.update(readFileSync(sqlPath));
    hash.update("\0");
  }
  return {
    migrationsDigest: hash.digest("hex"),
    migrationCount: migrationFileCount,
  };
}

export function generateBuildManifest(env = process.env) {
  const commitSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const sourceTreeSha = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { encoding: "utf8" }).trim();
  const lockfilePath = path.resolve("package-lock.json");
  const requiredChecksPath = path.resolve("docs", "production-closure", "phase2-required-checks.json");
  const buildIdPath = path.resolve(".next", "BUILD_ID");

  const { migrationsDigest, migrationCount } = computeMigrationsDigest();
  const manifest = {
    schemaVersion: 2,
    generatedAt: new Date().toISOString(),
    commitSha,
    sourceTreeSha,
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    lockfileSha256: existsSync(lockfilePath) ? sha256File(lockfilePath) : null,
    requiredChecksSha256: existsSync(requiredChecksPath) ? sha256File(requiredChecksPath) : null,
    migrationsDigest,
    migrationCount,
    nextBuildId: existsSync(buildIdPath) ? readFileSync(buildIdPath, "utf8").trim() : null,
    workflowRunId: /^\d+$/.test(env.GITHUB_RUN_ID ?? "") ? Number(env.GITHUB_RUN_ID) : null,
    workflowRunAttempt: /^\d+$/.test(env.GITHUB_RUN_ATTEMPT ?? "") ? Number(env.GITHUB_RUN_ATTEMPT) : null,
  };

  if (!manifest.nextBuildId) {
    throw new Error("Cannot generate quality build manifest without .next/BUILD_ID from npm run build.");
  }

  const outDir = path.resolve("output", "production-closure");
  mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, "quality-build-manifest.json");
  writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`QUALITY_BUILD_MANIFEST=${outPath}`);
  return manifest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    generateBuildManifest();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
