import { cpSync, existsSync, lstatSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";

/** Dereferences Next standalone .next/node_modules symlinks into real portable files before tar/Docker packaging. */
export function materializeStandaloneNextSymlinks(standaloneNextDir) {
  const tracedModules = path.join(standaloneNextDir, "node_modules");
  if (!existsSync(tracedModules)) return 0;

  let materialized = 0;
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      const stat = lstatSync(entryPath);
      if (stat.isSymbolicLink()) {
        const resolved = realpathSync(entryPath);
        const tempCopy = path.join(directory, `.materialize-${entry.name}-${process.pid}-${materialized}`);
        cpSync(resolved, tempCopy, { recursive: true, dereference: true, errorOnExist: true });
        try {
          unlinkSync(entryPath);
        } catch {
          rmSync(entryPath, { recursive: false, force: true });
        }
        renameSync(tempCopy, entryPath);
        materialized += 1;
        continue;
      }
      if (stat.isDirectory()) walk(entryPath);
    }
  };

  walk(tracedModules);
  return materialized;
}
