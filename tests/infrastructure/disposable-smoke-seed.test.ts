import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertDisposableSmokeIdentity,
  getDisposableSmokeSeedComposeArgs,
  normalComposeProject,
} from "../../scripts/docker-common.mjs";
import {
  assertSeedExecutionAllowed,
  SeedSafetyError,
} from "../../lib/security/seed-safety";

const root = process.cwd();
const migrationSmokeScript = readFileSync(
  path.join(root, "scripts", "docker-migration-smoke.mjs"),
  "utf8",
);
const dockerSmokeScript = readFileSync(
  path.join(root, "scripts", "docker-smoke.mjs"),
  "utf8",
);

describe("Disposable smoke seed authorization & identity", () => {
  describe("getDisposableSmokeSeedComposeArgs helper", () => {
    it("returns explicit seed authorization compose argument array", () => {
      const args = getDisposableSmokeSeedComposeArgs();
      expect(args).toEqual([
        "run",
        "--rm",
        "-e",
        "KT_ALLOW_DEMO_SEED=true",
        "seed",
      ]);
    });

    it("supports custom service and command options while preserving authorization flag", () => {
      const args = getDisposableSmokeSeedComposeArgs({
        service: "migrate",
        command: ["npx", "prisma", "db", "seed"],
      });
      expect(args).toEqual([
        "run",
        "--rm",
        "-e",
        "KT_ALLOW_DEMO_SEED=true",
        "migrate",
        "npx",
        "prisma",
        "db",
        "seed",
      ]);
    });

    it("does not leak environment secrets or append unrequested host env vars", () => {
      const args = getDisposableSmokeSeedComposeArgs();
      expect(args.join(" ")).not.toMatch(
        /DATABASE_URL|POSTGRES_PASSWORD|RESEND_API_KEY|STRIPE_SECRET_KEY|AUTH_SECRET/,
      );
      expect(args).toHaveLength(5);
      expect(args[3]).toBe("KT_ALLOW_DEMO_SEED=true");
    });
  });

  describe("assertDisposableSmokeIdentity helper", () => {
    const validEnv: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      POSTGRES_DB: "kt_courier_baseline_smoke",
      DATABASE_URL:
        "postgresql://kt_courier_baseline_smoke:pass@db:5432/kt_courier_baseline_smoke?schema=public",
    };

    it("accepts valid disposable smoke project and database identity", () => {
      expect(() =>
        assertDisposableSmokeIdentity("kt-couriers-baseline-smoke", validEnv),
      ).not.toThrow();
    });

    it("rejects non-disposable normal project name", () => {
      expect(() =>
        assertDisposableSmokeIdentity(normalComposeProject, validEnv),
      ).toThrow(
        /Refusing seed authorization for non-disposable Compose project/,
      );
    });

    it("rejects non-disposable database name", () => {
      expect(() =>
        assertDisposableSmokeIdentity("kt-couriers-baseline-smoke", {
          ...validEnv,
          POSTGRES_DB: "kt_courier_production",
        }),
      ).toThrow(/Refusing seed authorization for non-disposable database/);
    });

    it("rejects remote database hosts in DATABASE_URL", () => {
      expect(() =>
        assertDisposableSmokeIdentity("kt-couriers-baseline-smoke", {
          ...validEnv,
          DATABASE_URL:
            "postgresql://user:pass@remote-db.example.invalid:5432/kt_courier_baseline_smoke",
        }),
      ).toThrow(/Refusing seed authorization for non-local database host/);
    });
  });

  describe("Seed fail-closed authorization policy", () => {
    const invalidAuthValues = [
      undefined,
      "",
      "false",
      "0",
      "no",
      "invalid",
      "OFF",
      "disabled",
    ];

    it.each(invalidAuthValues)(
      "rejects seed execution when allowDemoSeed is '%s'",
      (value) => {
        expect(() =>
          assertSeedExecutionAllowed({
            nodeEnv: "development",
            classification: "development",
            allowDemoSeed: value,
          }),
        ).toThrowError(SeedSafetyError);

        try {
          assertSeedExecutionAllowed({
            nodeEnv: "development",
            classification: "development",
            allowDemoSeed: value,
          });
        } catch (err) {
          expect(err).toBeInstanceOf(SeedSafetyError);
          expect((err as SeedSafetyError).code).toBe(
            "SEED_REJECTED_UNAUTHORIZED",
          );
        }
      },
    );

    it("allows seed execution only when allowDemoSeed is explicitly authorized", () => {
      for (const validValue of ["true", true, "1"]) {
        expect(() =>
          assertSeedExecutionAllowed({
            nodeEnv: "development",
            classification: "development",
            allowDemoSeed: validValue,
          }),
        ).not.toThrow();
      }
    });
  });

  describe("Smoke scripts static integration contract", () => {
    it("docker-migration-smoke.mjs uses the authorized helper and identity check for both seed passes", () => {
      expect(migrationSmokeScript).toContain(
        "getDisposableSmokeSeedComposeArgs",
      );
      expect(migrationSmokeScript).toContain("assertDisposableSmokeIdentity");
      expect(migrationSmokeScript).toMatch(
        /First disposable smoke seed authorization: ENABLED/,
      );
      expect(migrationSmokeScript).toMatch(
        /Second disposable smoke seed authorization: ENABLED/,
      );
    });

    it("docker-smoke.mjs uses the authorized helper and identity check for both seed passes", () => {
      expect(dockerSmokeScript).toContain("getDisposableSmokeSeedComposeArgs");
      expect(dockerSmokeScript).toContain("assertDisposableSmokeIdentity");
      expect(dockerSmokeScript).toMatch(
        /First disposable smoke seed authorization: ENABLED/,
      );
      expect(dockerSmokeScript).toMatch(
        /Second disposable smoke seed authorization: ENABLED/,
      );
    });

    it("restricts cleanup to disposable project kt-couriers-baseline-smoke and avoids global prunes", () => {
      expect(migrationSmokeScript).toContain(
        'const projectName = process.env.KT_SMOKE_PROJECT_NAME || "kt-couriers-baseline-smoke";',
      );
      expect(migrationSmokeScript).not.toMatch(
        /docker (?:system|volume) prune/,
      );
      expect(dockerSmokeScript).not.toMatch(/docker (?:system|volume) prune/);
    });
  });

  describe("Disposable integration runners seed authorization & approval gate contract", () => {
    const affectedRunners = [
      "scripts/ledger-integration-test.mjs",
      "scripts/payment-foundation-integration-test.mjs",
      "scripts/refund-integration-test.mjs",
      "scripts/store-earning-integration-test.mjs",
      "scripts/driver-earning-integration-test.mjs",
    ];

    it.each(affectedRunners)(
      "%s explicitly provides runner-owned KT_ALLOW_DEMO_SEED: 'true'",
      (runnerPath) => {
        const source = readFileSync(path.join(root, runnerPath), "utf8");
        expect(source).toMatch(/KT_ALLOW_DEMO_SEED:\s*["']true["']/);
        expect(source).toMatch(
          /\.\.\.process\.env[\s\S]*?KT_ALLOW_DEMO_SEED:\s*["']true["']/,
        );
      },
    );

    it("verifies compose.yml retains fail-closed default for seed service", () => {
      const composeContent = readFileSync(
        path.join(root, "compose.yml"),
        "utf8",
      );
      expect(composeContent).toMatch(
        /KT_ALLOW_DEMO_SEED:\s*\$\{KT_ALLOW_DEMO_SEED:-false\}/,
      );
    });

    it("verifies Phase 15, 16, and 17 retain their consolidated-validation approval gates", () => {
      const refundRunner = readFileSync(
        path.join(root, "scripts/refund-integration-test.mjs"),
        "utf8",
      );
      const storeEarningRunner = readFileSync(
        path.join(root, "scripts/store-earning-integration-test.mjs"),
        "utf8",
      );
      const driverEarningRunner = readFileSync(
        path.join(root, "scripts/driver-earning-integration-test.mjs"),
        "utf8",
      );

      expect(refundRunner).toMatch(
        /process\.env\.KT_REFUND_INTEGRATION_APPROVED\s*!==\s*["']true["']/,
      );
      expect(refundRunner).not.toMatch(
        /KT_REFUND_INTEGRATION_APPROVED:\s*["']true["']/,
      );

      expect(storeEarningRunner).toMatch(
        /process\.env\.KT_STORE_EARNING_INTEGRATION_APPROVED\s*!==\s*["']true["']/,
      );
      expect(storeEarningRunner).not.toMatch(
        /KT_STORE_EARNING_INTEGRATION_APPROVED:\s*["']true["']/,
      );

      expect(driverEarningRunner).toMatch(
        /process\.env\.KT_DRIVER_EARNING_INTEGRATION_APPROVED\s*!==\s*["']true["']/,
      );
      expect(driverEarningRunner).not.toMatch(
        /KT_DRIVER_EARNING_INTEGRATION_APPROVED:\s*["']true["']/,
      );
    });
  });

  describe("Live & disposable integration runner port allocation & runner safety", () => {
    const dockerCommonScript = readFileSync(
      path.join(root, "scripts", "docker-common.mjs"),
      "utf8",
    );
    const liveRunnerScript = readFileSync(
      path.join(root, "scripts", "run-live-integration.mjs"),
      "utf8",
    );
    const e2eScript = readFileSync(
      path.join(root, "scripts", "e2e-test.mjs"),
      "utf8",
    );
    const bolaScript = readFileSync(
      path.join(root, "scripts", "run-strict-bola-integration.mjs"),
      "utf8",
    );
    const redisScript = readFileSync(
      path.join(root, "scripts", "run-strict-redis-integration.mjs"),
      "utf8",
    );
    const phaseBScript = readFileSync(
      path.join(root, "scripts", "docker-phase-b-runtime-closure.mjs"),
      "utf8",
    );

    const allDisposableRunners = [
      "scripts/run-live-integration.mjs",
      "scripts/driver-operations-integration-test.mjs",
      "scripts/ledger-integration-test.mjs",
      "scripts/payment-foundation-integration-test.mjs",
      "scripts/refund-integration-test.mjs",
      "scripts/store-earning-integration-test.mjs",
      "scripts/driver-earning-integration-test.mjs",
      "scripts/e2e-test.mjs",
      "scripts/run-strict-bola-integration.mjs",
      "scripts/run-strict-redis-integration.mjs",
      "scripts/docker-phase-b-runtime-closure.mjs",
    ];

    it.each(allDisposableRunners)(
      "%s contains no guessed PID modulo port arithmetic",
      (runnerPath) => {
        const script = readFileSync(path.join(root, runnerPath), "utf8");
        expect(script).not.toMatch(/\(process\.pid\s*%\s*\d+\)/);
      },
    );

    it("docker-common.mjs provides findAvailableLoopbackPort using OS-assigned dynamic port (port: 0)", () => {
      expect(dockerCommonScript).toContain("createServer");
      expect(dockerCommonScript).toMatch(/host:\s*["']127\.0\.0\.1["']/);
      expect(dockerCommonScript).toMatch(/port:\s*0/);
      expect(dockerCommonScript).toContain("findAvailableLoopbackPort");
      expect(dockerCommonScript).toContain("isHostPortBindingConflict");
      expect(dockerCommonScript).toContain(
        "startDisposableComposeWithPortRetry",
      );
    });

    it("scripts/e2e-test.mjs treats app container build as a fatal assertSuccess gate after bounded provisioning retries", () => {
      expect(e2eScript).toMatch(
        /await provisionExactSourceImage\("app", e2eImages.appImage\)/,
      );
      expect(e2eScript).toContain('runCompose(["build", service], { projectName, env })');
      expect(e2eScript).not.toContain("provisioningRetry: false");
      expect(e2eScript).toContain('runCompose(["up", "-d", "--no-build", "db"], { projectName, env })');
      expect(e2eScript).toContain('runCompose(["up", "-d", "--no-build", "--pull=never", "e2e-ingress"], { projectName, env })');
      expect(e2eScript).toContain('assertSuccess(await build(), `E2E ${service} build`)');
      expect(e2eScript).toContain('if (inspectImageId(image) !== cachedId) throw new Error');
      expect(e2eScript).not.toContain("runProvisioningCommand");
      expect(dockerCommonScript).toContain("buildDisposableWithOfficialNodeFallback(args, execute)");
      expect(e2eScript).toMatch(
        /assertSuccess\(runCompose\(\["run",\s*"--rm",\s*"migrate"\]/,
      );
      expect(e2eScript).toMatch(
        /assertSuccess\(runCompose\(\["run",\s*"--rm",\s*"seed"\]/,
      );
      expect(e2eScript).not.toMatch(
        /Build note:[\s\S]*?proceeding with image startup/,
      );
    });

    it("uses the real login endpoint with shared browser cookies and explicit origin, without replaying the login mutation", () => {
      const fixture = readFileSync(path.join(root, "tests", "e2e", "fixtures", "auth.ts"), "utf8");
      expect(fixture).toContain('page.request.post("/api/auth/login"');
      expect(fixture).toContain("Origin: origin");
      expect(fixture).toContain("maxRedirects: 0");
      expect(fixture).toContain("expect(response.status()");
      expect(fixture).toContain("await page.context().addCookies(guestCookies)");
      expect(fixture).toContain("await page.goto(data.redirect");
      expect(fixture).not.toContain("page.evaluate");
      expect(fixture).not.toMatch(/maxRetries\s*:\s*[1-9]/);
    });

    it("recovers bounded disposable image acquisition from BuildKit RPC EOF without replaying mutations", async () => {
      const { isDisposableImageAcquisition, isTransientDockerProvisioningFailure, runBoundedImageAcquisition } = await import("../../scripts/docker-provisioning-policy.mjs");
      const error = { status: 1, stderr: "target migrate: failed to receive status: rpc error: code = Unavailable desc = error reading from server: EOF" };
      const ok = { status: 0 };
      expect(isTransientDockerProvisioningFailure(error.stderr)).toBe(true);
      expect(isTransientDockerProvisioningFailure("unexpected EOF")).toBe(false);
      expect(isTransientDockerProvisioningFailure(error.stderr + " no space left on device")).toBe(false);
      expect(isTransientDockerProvisioningFailure(error.stderr + " error TS2322")).toBe(false);
      expect(isDisposableImageAcquisition(["build", "migrate"], "kt-couriers-baseline-smoke")).toBe(true);
      for (const args of [["run", "--build", "migrate"], ["run", "--rm", "seed"], ["exec", "db"], ["up", "-d", "db"], ["down", "-v"]]) {
        expect(isDisposableImageAcquisition(args, "kt-couriers-baseline-smoke")).toBe(false);
      }
      expect(isDisposableImageAcquisition(["build", "app"], "kt-couriers")).toBe(false);
      expect(isDisposableImageAcquisition(["build", "app"], "production")).toBe(false);
      let calls = 0;
      const delays: number[] = [];
      const attempts: number[] = [];
      const recovered = runBoundedImageAcquisition(() => ++calls === 1 ? error : ok, (ms: number) => delays.push(ms), (attempt: number) => attempts.push(attempt));
      expect(recovered).toBe(ok);
      expect(calls).toBe(2);
      expect(delays).toEqual([5000]);
      expect(attempts).toEqual([1]);
      calls = 0;
      expect(runBoundedImageAcquisition(() => { calls++; return error; }, () => {}, () => {})).toBe(error);
      expect(calls).toBe(3);
      const fatal = { status: 1, stderr: "npm error code EINTEGRITY" };
      calls = 0;
      expect(runBoundedImageAcquisition(() => { calls++; return fatal; }, () => {}, () => {})).toBe(fatal);
      expect(calls).toBe(1);
      const migrationSmoke = readFileSync(path.join(root, "scripts", "docker-migration-smoke.mjs"), "utf8");
      expect(migrationSmoke).toContain('runCompose(["build", "migrate"], smokeComposeOptions)');
      expect(migrationSmoke).toContain('runCompose(["build", "seed"], smokeComposeOptions)');
      expect(migrationSmoke).not.toContain('runCompose(["build", "migrate", "seed"]');
    });

    it("retries transport provisioning errors only and never masks deterministic failures", async () => {
      const { isTransientE2EProvisioningFailure } = await import(
        "../../scripts/e2e-runner-policy.mjs"
      );
      expect(isTransientE2EProvisioningFailure("npm error code ECONNRESET")).toBe(true);
      expect(isTransientE2EProvisioningFailure("npm error network read ECONNRESET")).toBe(true);
      expect(isTransientE2EProvisioningFailure("npm ERR! code ETIMEDOUT")).toBe(true);
      for (const error of [
        "npm error code EINTEGRITY",
        "npm error code ERESOLVE",
        "npm error code EUSAGE",
        "error TS2322: type mismatch",
        "failed to compile",
        "authentication required",
        "no space left on device",
        "AssertionError: ledger invariant violated",
        "npm error code ECONNRESET; error TS2322: type mismatch",
      ]) {
        expect(isTransientE2EProvisioningFailure(error)).toBe(false);
      }
    });

    it("scripts/run-strict-bola-integration.mjs creates and manages its own disposable database", () => {
      expect(bolaScript).toMatch(/kt-couriers-ci-bola-/);
      expect(bolaScript).toMatch(/startDisposableComposeWithPortRetry/);
      expect(bolaScript).toMatch(
        /runCompose\(\["run",\s*"--build",\s*"--rm",\s*"migrate"\]/,
      );
      expect(bolaScript).not.toMatch(
        /runCompose\(\["run",\s*"--rm",\s*"seed"\]/,
      );
      expect(bolaScript).toContain(
        'runCompose(["down", "-v", "--remove-orphans"], { projectName, env })',
      );
    });

    it("scripts/run-strict-redis-integration.mjs uses dynamic port allocation and collision retry", () => {
      expect(redisScript).toContain("findAvailableLoopbackPort");
      expect(redisScript).toContain("startRedisWithPortRetry");
      expect(redisScript).toMatch(/KT_STRICT_REDIS_PORT/);
    });

    it("scripts/docker-phase-b-runtime-closure.mjs uses dynamic port allocation and collision retry", () => {
      expect(phaseBScript).toContain("findAvailableLoopbackPort");
      expect(phaseBScript).toContain("startPhaseBDatabaseWithRetry");
      expect(phaseBScript).toMatch(/KT_PHASEB_POSTGRES_PORT/);
    });

    it("preserves disposable runner safety contracts and seed authorization", () => {
      expect(liveRunnerScript).toMatch(
        /const projectName = `kt-couriers-ci-phase75-\${suite}-\${nonce}`;/,
      );
      expect(liveRunnerScript).toMatch(/KT_ALLOW_DEMO_SEED:\s*["']true["']/);
      expect(liveRunnerScript).toContain(
        'runCompose(["down", "-v", "--remove-orphans"], { projectName, env })',
      );
      expect(liveRunnerScript).toContain("normalComposeProject");
    });
  });

  describe("Build resource & worker concurrency constraints", () => {
    const dockerfile = readFileSync(path.join(root, "Dockerfile"), "utf8");
    const nextConfigContent = readFileSync(
      path.join(root, "next.config.ts"),
      "utf8",
    );

    it("next.config.ts contains parseBuildCpuOverride and strictly parses valid CPU values", async () => {
      const { parseBuildCpuOverride } = await import("../../next.config");
      expect(parseBuildCpuOverride).toBeDefined();
      expect(parseBuildCpuOverride("2")).toBe(2);
      expect(parseBuildCpuOverride("1")).toBe(1);
      expect(parseBuildCpuOverride("4")).toBe(4);
      expect(parseBuildCpuOverride(" 2 ")).toBe(2);

      expect(parseBuildCpuOverride(undefined)).toBeUndefined();
      expect(parseBuildCpuOverride("")).toBeUndefined();
      expect(parseBuildCpuOverride("   ")).toBeUndefined();
      expect(parseBuildCpuOverride("0")).toBeUndefined();
      expect(parseBuildCpuOverride("-1")).toBeUndefined();
      expect(parseBuildCpuOverride("abc")).toBeUndefined();
      expect(parseBuildCpuOverride("2.5")).toBeUndefined();
      expect(parseBuildCpuOverride("1000")).toBeUndefined();
    });

    it("next.config.ts applies experimental.cpus when KT_NEXT_BUILD_CPUS is defined and valid", () => {
      expect(nextConfigContent).toMatch(
        /parseBuildCpuOverride\(process\.env\.KT_NEXT_BUILD_CPUS\)/,
      );
      expect(nextConfigContent).toMatch(
        /experimental:\s*\{\s*cpus:\s*buildCpuOverride,?\s*\}/,
      );
    });

    it("Dockerfile sets KT_NEXT_BUILD_CPUS in builder stage and eliminates NEXT_PRIVATE_WORKERS", () => {
      expect(dockerfile).toMatch(/ARG KT_NEXT_BUILD_CPUS=[12]/);
      expect(dockerfile).toMatch(
        /ENV KT_NEXT_BUILD_CPUS=\$\{KT_NEXT_BUILD_CPUS\}/,
      );
      expect(dockerfile).not.toMatch(/NEXT_PRIVATE_WORKERS/);
    });

    it("Dockerfile retains Turbopack, standalone output, and bounded heap size", () => {
      expect(dockerfile).not.toMatch(/--webpack/);
      expect(dockerfile).toMatch(
        /ENV NODE_OPTIONS="--max-old-space-size=\$\{KT_NEXT_BUILD_HEAP_MB\}"/,
      );
      expect(dockerfile).toMatch(/ARG KT_NEXT_BUILD_HEAP_MB=4096/);
      expect(dockerfile).toMatch(/node --max-old-space-size=\$\{KT_NEXT_BUILD_HEAP_MB\}/);
      expect(dockerfile).toMatch(/app\/\.next\/standalone/);
    });
  });
});
