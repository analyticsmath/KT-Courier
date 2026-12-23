import { composeArgs, composeEnv, runCompose, runDocker } from "./docker-common.mjs";

const args = process.argv.slice(2);

if (args.length === 0) {
  console.error("Usage: node scripts/docker-compose-run.mjs <docker compose args...>");
  process.exit(1);
}

// CI supplies an explicit disposable identity. Route disposable image
// builds through the same bounded, allowlisted registry recovery as smoke
// builds; leave ordinary interactive Compose execution unchanged.
const projectName = process.env.KT_CONTAINER_BUILD_PROJECT_NAME;
if (projectName) {
  if (!/^kt-couriers-ci-[a-z0-9-]+-container$/.test(projectName) || args[0] !== "build") {
    throw new Error("Invalid CI container build identity or command.");
  }
  const result = runCompose(args, { projectName, env: composeEnv() });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(result.status ?? 1);
}

const result = runDocker(composeArgs(args), {
  stdio: "inherit",
  encoding: "utf8",
  env: composeEnv(),
});
process.exit(result.status ?? 1);
