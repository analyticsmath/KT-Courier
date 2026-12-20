# KT Couriers — Independent Release Authority Service

Standalone deployable HTTP release authority service and offline 4-role Ed25519 signing CLI for `analyticsmath/KT-Courier`.

## Architecture & Security Separation

1. **Zero private keys on the server**:
   - The HTTP server (`src/server.mjs`) never generates or stores human approver private keys.
   - Four independent role authorities (`operator`, `finance`, `database`, `security`) hold their own offline Ed25519 keys via `src/cli.mjs` and sign distinct `{ payload, claim }` artifacts separately from the release maker (`principal !== maker`).
2. **Independent evidence & context collection (`src/collectors.mjs`)**:
   - Queries GitHub REST API (`CI` 10-job workflow, `Engineering Certification` 26-job workflow on `main`, and commit `treeSha`), Vercel deployment state (`READY`, `production`) and current `ktcouriers.com` alias, Railway GraphQL membership and latest deployments for `web`, `operations`, `query-storefront-categories`, and `release-authority` in the pinned production workspace/project/environment, and `/api/infrastructure/ready`.
3. **Atomic single-use issuance claims (`src/store.mjs`, `schema.sql`)**:
   - Production multi-instance mode uses PostgreSQL (`RELEASE_AUTHORITY_DATABASE_URL`) with `INSERT ... ON CONFLICT (issuance_id) DO NOTHING RETURNING *` and revocation checks inside a single transaction.
   - Single-host / containerized volume mode uses `RELEASE_AUTHORITY_DATA_DIR` with atomic `O_EXCL` lockfiles and fsynced claim receipts.
4. **Protocol routes**:
   - `GET /healthz`
   - `GET /v1/release-authority/trust`
   - `GET /v1/release-authority/releases/:sha/context?treeSha=...&evidenceReference=...`
   - `GET /v1/release-authority/releases/:sha/evidence/:ref`
   - `GET /v1/release-authority/audits/:ref`
   - `GET /v1/release-authority/revocations`
   - `POST /v1/release-authority/issuances/claim`
   - `POST /v1/release-authority/parity/verify`
   - `POST /v1/release-authority/ci/verify`
   - Admin ingestion/collector routes (`/v1/release-authority/admin/trust`, `/admin/audits`, `/admin/collect`, `/admin/envelopes`, `/admin/revocations`, guarded by separate `RELEASE_AUTHORITY_ADMIN_TOKEN`)

5. **Verified Protected-Row Database Audit Flow**:
   - Capture an immutable pre-deployment baseline and post-deployment candidate `ProtectedAuditReceipt` using a dedicated least-privilege PostgreSQL read-only role (`KT_AUDIT_READONLY_DATABASE_URL`, never writable `DATABASE_URL`):
     - Baseline capture: `npx tsx scripts/audit-reviewed-production.ts --capture-receipt --release-sha <prevSha> --ref audit-base-01 --vercel-id ... --web-id ... --operations-id ... --query-id ... --release-authority-id ... --auditor <operatorId> --out baseline-receipt.json`
     - Candidate comparison capture: `npx tsx scripts/audit-reviewed-production.ts --capture-receipt --release-sha <candidateSha> --ref audit-cand-01 --baseline baseline-receipt.json --vercel-id ... --web-id ... --operations-id ... --query-id ... --release-authority-id ... --auditor <operatorId> --out candidate-receipt.json`
     - If active operational commerce tables changed legitimately during the deployment window, supply `--documented-changes Order,Payment,... --documented-ref <chgRef> --documented-reason "<reason>" --reviewer <distinctReviewerId>`.
     - For the reviewed additive-only seller-review migration, include `MarketplaceStoreReview` in the documented changes only if the actual migration journal and snapshot establish its exact checksum, one migration since the pre-deployment baseline, a finish time inside the audit window, and a new empty table. This still requires a genuine independent reviewer. An unexpected table, a populated initial review table, any table removal, or an unverified historical-row change remains a refusal; never replace an earlier failed baseline with a post-deployment baseline to conceal that change.
   - Ingest the candidate receipt into the release authority (`PUT /v1/release-authority/admin/audits` via `node services/release-authority/src/cli.mjs ingest-audit --receipt candidate-receipt.json`). Both `POST /v1/release-authority/parity/verify` and `POST /v1/release-authority/admin/collect` enforce `verifyAuditReceipt`, revocation lookup, database identity, least-privilege role verification, complete 37-table inventory, freshness window, and before/after baseline comparison.

## Environment Contract (Non-Secret Names Only)

| Variable | Required | Purpose |
|---|---|---|
| `PORT` | Optional (`8080`) | Listener port |
| `HOST` | Optional (`0.0.0.0`) | Listener bind address |
| `RELEASE_AUTHORITY_BEARER_TOKEN` | Yes (>= 16 chars) | Read & claim token granted to GitHub `production-release` environment |
| `RELEASE_AUTHORITY_ADMIN_TOKEN` | Yes (>= 16 chars) | Separate operator admin token for publishing trust/audits/contexts/envelopes/revocations |
| `RELEASE_AUTHORITY_DATABASE_URL` | Recommended for HA | Separate dedicated PostgreSQL connection string initialized from `schema.sql` |
| `RELEASE_AUTHORITY_DATA_DIR` | Fallback if no DB URL | Persistent volume path for atomic file lock/claim store |
| `GITHUB_APP_ID` / `GITHUB_APP_PRIVATE_KEY` / `GITHUB_APP_INSTALLATION_ID` | Required for authenticated certification | Short-lived GitHub App installation token with Actions read and Contents read permissions. It reads exact run/job/commit metadata and downloads the `certification-quality` ZIP; public metadata alone cannot certify artifact contents. No fine-grained PAT is required. |
| `GITHUB_RELEASE_READ_TOKEN` | Optional legacy fallback | Read-only GitHub credential for existing deployments; anonymous metadata access fails closed when the required ZIP cannot be downloaded and verified. |
| `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, `VERCEL_PROJECT_ID` | Collector/Parity | `VERCEL_TOKEN` must be a dedicated Vercel REST access token, sent as `Authorization: Bearer`. Use a dedicated identity with Pro Viewer/Enterprise Viewer access, or a project-scoped Project Viewer where the plan supports it, limited to team `team_0IBgTAc3EsQ6Pgloay5fuKHN` and project `prj_vlJrGktEcTIOCMZTAj6QTnrZEev2`. If supplied by a Vercel integration, grant only Deployment Read, Project Read, and Domain Read, and limit integration access to this project. Do not use a personal CLI session or an owner/member token. |
| `RAILWAY_OAUTH_CLIENT_ID`, `RAILWAY_OAUTH_CLIENT_SECRET` | Managed collector/parity | Confidential Railway OAuth application. |
| `RAILWAY_OAUTH_REDIRECT_URI` | Managed enrollment | Exact HTTPS production release-authority callback URL ending in `/v1/release-authority/oauth/railway/callback`. |
| `RAILWAY_OAUTH_BOOTSTRAP_VERSION` | Managed collector/parity | Positive integer enrollment version, starting at 1. Increase only when obtaining fresh consent. |
| `RAILWAY_OAUTH_REFRESH_TOKEN` | Initial enrollment/re-enrollment | Initial restricted refresh token obtained by consent, not a general API token. Once persisted successfully, the rotated encrypted database credential is authoritative. |
| `RELEASE_AUTHORITY_PROVIDER_CREDENTIAL_KEY` | Managed collector/parity | Independent 32-byte random encryption key in hex, stored only as a release-authority production secret. Retain across deployments. |
| `RAILWAY_OAUTH_ACCESS_TOKEN` | Temporary legacy collector/parity | Short-lived Railway OAuth workspace-viewer token. Managed OAuth takes precedence; do not use generic account/workspace API or project tokens as fallback. |
| `RAILWAY_DEPLOYMENT_ID` | Collector/Parity | Railway-provided runtime deployment ID for this Release Authority process. The collector checks it against the latest production `release-authority` service deployment, its `SUCCESS` state, and the exact release SHA. |
| `KT_PRODUCTION_ORIGIN` | Collector/Parity | Must be `https://ktcouriers.com` in production; used for `/api/infrastructure/ready` health verification. Loopback origins are accepted only by the explicit local test harness. |
| `KT_EXPECTED_AUDIT_CLASSIFICATION` | Collector/Parity | Expected DB classification (`production`, default) enforced on verified audit receipts |
| `KT_EXPECTED_AUDIT_DATABASE` | Optional hardening | Expected production PostgreSQL database name enforced on verified audit receipts |


### Durable Railway viewer enrollment (release operator, not customer administrator)

Register a confidential OAuth application using Railway's official OAuth application workflow. Request exactly `openid email profile offline_access workspace:viewer` and `prompt=consent`, selecting only KT Couriers workspace `d78f5691-74cb-4f7f-bc96-782611125fd6`. This is necessary for workspace membership queries and offline renewal. Register the exact HTTPS release-authority callback URI and set `RAILWAY_OAUTH_REDIRECT_URI` to that value. The service performs the state, PKCE and single-use authorization-code checks. See https://docs.railway.com/integrations/oauth/login-and-tokens and https://docs.railway.com/integrations/oauth/scopes-and-user-consent.

Store the client ID, client secret, redirect URI and enrollment version directly in the existing production release-authority service's secret configuration (never in Git, logs, the customer-facing application, or support messages). Use the dedicated PostgreSQL store and independent encryption key described above. After the service is deployed, use the existing release-operator admin bearer in a trusted terminal environment and run `node services/release-authority/src/cli.mjs enroll-railway-viewer`. Open the short-lived consent URL in the signed-in Railway browser and select only the KT workspace; the callback stores tokens encrypted server-side. No token is returned to the browser. An initial refresh token may alternatively be provisioned directly in the service secret configuration. The collector exchanges an initial refresh token on demand if applicable, caches the access token until shortly before expiry, and persists each rotated refresh token encrypted with AES-256-GCM. Database compare-and-set prevents concurrent use of the same rotating token. Once managed configuration is present, there is no fallback to the static access token.

If a provider exchange or persistence outcome is uncertain, the collector fails closed instead of replaying a possibly rotated token. Obtain fresh consent and increase the enrollment version together with the fresh bootstrap token; keep the encryption key intact. Do not increase the version for ordinary deploys. An older deployment cannot replace a newer credential. A successful collection still verifies the pinned workspace, project, production environment, four Railway deployments, Vercel domain/deployment and current audit evidence; OAuth enrollment alone never grants commercial authorization.

### Renewable Vercel private integration (release operator)

For Vercel plans that do not offer a dedicated Viewer identity, use a private
connected-account integration with exactly Deployment Read, Domains Read,
Projects Read and Integration Configuration Read. Select only project
`prj_vlJrGktEcTIOCMZTAj6QTnrZEev2` in team `team_0IBgTAc3EsQ6Pgloay5fuKHN`.
Do not grant write scopes, environment-variable access or all-project access.

Configure its callback as the HTTPS release-authority origin followed by
`/v1/release-authority/oauth/vercel/callback`. Install the client ID and secret
as `VERCEL_INTEGRATION_CLIENT_ID` and `VERCEL_INTEGRATION_CLIENT_SECRET`,
and the exact callback URL as `VERCEL_INTEGRATION_REDIRECT_URI` in the
release-authority service only. After consenting in the Vercel browser, the
operator passes the short-lived authorization code on standard input to
`node services/release-authority/src/cli.mjs enroll-vercel-integration`.
Use the verified, non-secret installation ID from the result as
`VERCEL_INTEGRATION_INSTALLATION_ID`. The public callback neither reflects
the code nor persists credentials; only the authenticated operator endpoint
accepts enrollment. Do not put the authorization code in command arguments,
logs or support messages.

The collector requests one-hour access tokens using Vercel's documented
client-credentials grant and revalidates the current configuration against
the single pinned project and exact read scopes each time. A partial managed
configuration, disabled installation, wrong identity or expanded scope fails
closed without falling back to `VERCEL_TOKEN`. The verified enrollment does
not authorize a commercial release. See
https://vercel.com/docs/integrations/create-integration/short-lived-access-tokens.
