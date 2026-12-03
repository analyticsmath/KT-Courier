import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { materializeStandaloneNextSymlinks } from "./e2e-standalone-symlink.mjs";

test("materializeStandaloneNextSymlinks replaces directory and file symlinks in-place without altering targets", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "kt-standalone-sym-"));
  try {
    const standalone = path.join(root, ".next", "standalone");
    const prismaTarget = path.join(standalone, "node_modules", "@prisma", "client");
    const sharpTarget = path.join(standalone, "node_modules", "sharp");
    mkdirSync(prismaTarget, { recursive: true });
    mkdirSync(sharpTarget, { recursive: true });
    writeFileSync(path.join(prismaTarget, "default.js"), "module.exports = { prisma: true };");
    writeFileSync(path.join(sharpTarget, "package.json"), JSON.stringify({ name: "sharp" }));

    const prismaLink = path.join(standalone, ".next", "node_modules", "@prisma", "client-hash123");
    const sharpPkgLink = path.join(standalone, ".next", "node_modules", "sharp-hash456", "package.json");
    mkdirSync(path.dirname(prismaLink), { recursive: true });
    mkdirSync(path.dirname(sharpPkgLink), { recursive: true });
    symlinkSync(prismaTarget, prismaLink, process.platform === "win32" ? "junction" : "dir");
    if (process.platform !== "win32") {
      symlinkSync(path.join(sharpTarget, "package.json"), sharpPkgLink, "file");
    } else {
      writeFileSync(sharpPkgLink, JSON.stringify({ name: "sharp" }));
    }

    const expectedCount = process.platform === "win32" ? 1 : 2;
    assert.equal(materializeStandaloneNextSymlinks(path.join(standalone, ".next")), expectedCount);
    assert.equal(lstatSync(prismaLink).isSymbolicLink(), false);
    assert.equal(readFileSync(path.join(prismaLink, "default.js"), "utf8"), "module.exports = { prisma: true };");
    assert.equal(existsSync(path.join(prismaTarget, "default.js")), true);
    assert.equal(lstatSync(sharpPkgLink).isSymbolicLink(), false);
    assert.equal(JSON.parse(readFileSync(sharpPkgLink, "utf8")).name, "sharp");
    assert.equal(materializeStandaloneNextSymlinks(path.join(root, "missing")), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
