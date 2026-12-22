import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import ts from "typescript";

const root = process.cwd();
function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : /\.(?:ts|tsx|mts|js|mjs)$/.test(entry.name) ? [path] : [];
  });
}

describe("production Docker context imports", () => {
  it("does not import test-only source from files copied into the production image", () => {
    const ignored = new Set(readFileSync(join(root, ".dockerignore"), "utf8").split(/\r?\n/));
    expect(ignored.has("tests")).toBe(true);
    const forbidden: string[] = [];
    for (const dir of ["app", "components", "lib", "scripts", "types"]) {
      if (!existsSync(join(root, dir))) continue;
      for (const file of sourceFiles(join(root, dir))) {
        if (ignored.has(relative(root, file))) continue;
        for (const entry of ts.preProcessFile(readFileSync(file, "utf8"), true, true).importedFiles) {
          const name = entry.fileName;
          const target = name.startsWith("@/") ? resolve(root, name.slice(2)) : name.startsWith(".") ? resolve(dirname(file), name) : null;
          if (target !== null && (target === join(root, "tests") || target.startsWith(join(root, "tests") + "/"))) {
            forbidden.push(`${relative(root, file)} imports ${name}`);
          }
        }
      }
    }
    expect(forbidden).toEqual([]);
  });
});
