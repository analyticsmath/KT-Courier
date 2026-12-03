import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

const root = process.cwd();
const localTsx = path.join(root, "node_modules", ".bin", process.platform === "win32" ? "tsx.cmd" : "tsx");
const runnerPath = path.join(root, "scripts", "rebuild-storefront-projections-runner.ts");

if (existsSync(localTsx)) {
  execFileSync(localTsx, [runnerPath], { stdio: "inherit" });
} else {
  execFileSync(process.platform === "win32" ? "npx.cmd" : "npx", ["tsx", runnerPath], { stdio: "inherit" });
}
