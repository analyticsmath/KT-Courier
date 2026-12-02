import { createServer } from "node:http";
import process from "node:process";
import { PrismaClient } from "@prisma/client";

function isSafeLoopbackOrComposeDbUrl(rawUrl) {
  if (!rawUrl || !rawUrl.trim()) return false;
  if (/(prod|production|live|staging|rds\.amazonaws\.com|cloudsql|supabase\.co|neon\.tech|azure\.com)/i.test(rawUrl)) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") return false;
    return ["127.0.0.1", "localhost", "::1", "db"].includes(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

if (
  process.env.KT_RUNTIME_ENV !== "e2e" ||
  process.env.KT_DATABASE_CLASSIFICATION === "production" ||
  !isSafeLoopbackOrComposeDbUrl(process.env.DATABASE_URL)
) {
  process.stderr.write("qa-e2e-paystack-stub requires the isolated E2E test environment and disposable database.\n");
  process.exit(1);
}

const port = Number(process.env.KT_E2E_PAYSTACK_STUB_PORT ?? "4299");
if (!Number.isInteger(port) || port < 1024 || port > 65535) {
  process.stderr.write("Invalid KT_E2E_PAYSTACK_STUB_PORT.\n");
  process.exit(1);
}

const prisma = new PrismaClient();
const txRecords = new Map();

const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);

  if (req.method === "GET" && url.pathname === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "qa-e2e-paystack-stub" }));
    return;
  }

  if (req.method === "POST" && url.pathname === "/v1/release-authority/ci/verify") {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (
          parsed?.runId === "45984912077" &&
          parsed?.releaseSha === "29480f652095ab6ce6d3ba5094dcffb7a8f30810"
        ) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              repository: "analyticsmath/KT-Courier",
              headSha: parsed.releaseSha,
              headBranch: "main",
              workflowPath: ".github/workflows/production-certification.yml",
              status: "completed",
              conclusion: "success",
              completedAt: "2026-11-27T17:55:00.000Z",
              jobsPassed: 28,
              skippedJobs: 0,
              missingJobs: [],
              primaryCiVerified: true,
              verifiedTestsPassed: 5933,
              artifactsVerified: true,
              missingArtifacts: [],
              artifactDownloadVerified: true,
              artifactDownloadStatus: "VERIFIED",
              authMode: "TOKEN",
            }),
          );
          return;
        }
        res.writeHead(409, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            code: "CI_VERIFICATION_MISMATCH",
            error: "CI workflow evidence does not match verified GitHub run state.",
          }),
        );
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Bad request" }));
      }
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/transaction/initialize") {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!parsed?.reference || typeof parsed.reference !== "string") {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: false, message: "Reference required" }));
          return;
        }
        txRecords.set(parsed.reference, {
          amount: Number(parsed.amount),
          email: typeof parsed.email === "string" ? parsed.email : "",
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            status: true,
            message: "Authorization URL created",
            data: {
              authorization_url: `https://checkout.paystack.com/qa-e2e-${encodeURIComponent(parsed.reference)}`,
              access_code: `acc_${parsed.reference}`,
              reference: parsed.reference,
            },
          }),
        );
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: false, message: "Bad request" }));
      }
    });
    return;
  }

  const verifyMatch = /^\/transaction\/verify\/(.+)$/.exec(url.pathname);
  if (req.method === "GET" && verifyMatch) {
    const reference = decodeURIComponent(verifyMatch[1]);
    const saved = txRecords.get(reference);
    if (saved) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          status: true,
          message: "Verification successful",
          data: {
            id: 991002,
            domain: "test",
            status: "success",
            reference,
            amount: saved.amount,
            currency: "ZAR",
            paid_at: new Date().toISOString(),
          },
        }),
      );
      return;
    }

    prisma.paymentAttempt
      .findUnique({ where: { merchantReference: reference }, select: { amount: true } })
      .then((attempt) => {
        if (!attempt) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: false, message: "Transaction reference not found." }));
          return;
        }
        const amountCents = Math.round(Number(attempt.amount.toString()) * 100);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            status: true,
            message: "Verification successful",
            data: {
              id: 991001,
              domain: "test",
              status: "success",
              reference,
              amount: amountCents,
              currency: "ZAR",
              paid_at: new Date().toISOString(),
            },
          }),
        );
      })
      .catch(() => {
        res.writeHead(500);
        res.end();
      });
    return;
  }

  res.writeHead(404);
  res.end();
});

async function shutdown() {
  server.close();
  await prisma.$disconnect().catch(() => {});
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

server.listen(port, "127.0.0.1", () => {
  process.stdout.write(`qa-e2e-paystack-stub listening on 127.0.0.1:${port}\n`);
});
