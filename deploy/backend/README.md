# Full-stack deployment

Pipeline source: `.github/workflows/frontend-ci.yml`, display name **Clucky full-stack CI/CD**. Runs on merge/push main or manual Run workflow on main. PR checks cover frontend lint/tests/builds, Playwright, backend tests with disposable PostgreSQL, and deployment configuration. Deployment is never run for PRs.

## Scope and startup order

1. PostgreSQL 16, Redis 7 (AOF), Kafka 3.9 (persistent KRaft logs).
2. Config Server with the exact release's config-repo snapshot, then Eureka.
3. Identity, Catalog/Store, Cart/Order, Payment, Promotion/Loyalty, Shipping, Notification, Review/Report and Audit.
4. API Gateway after all nine business-service health checks, then wait for Eureka registrations.
5. Customer Next.js and staff/admin React, using images matching the release's source and public build arguments.

Total: 18 containers, including 12 Java services and `ai-assistant-service`. Only application images whose inputs changed or are missing from GHCR are built on GitHub runners. Docker Compose reconciles the complete desired state and reuses unchanged application/infra containers instead of resetting data. VPS does not compile Java/Node. Health checks confirm runtime readiness, not completion of every business task: services that still contain templates remain templates, and missing email/payment/S2S integrations do not become implemented through deployment.

**Per owner request, sample accounts and fixed sample passwords remain unchanged. No disabling, randomization, password reset or seed deletion is performed. Those credentials are in repository migrations; an Internet-accessible demo using them must not contain real customer/payment data.**

## GitHub configuration

Use repository Secrets/Variables so both packaging and deploy jobs see the same values. The full-stack deploy job retains the existing environment name `frontend-production` to avoid losing existing environment permissions/secrets; it now protects the entire stack. Configure its approval/access rules accordingly.

Existing SSH settings: VPS_HOST, VPS_PORT (default 8686), VPS_USER, VPS_WORKDIR (default /opt/clucky), Secret VPS_SSH_KEY, and **Secret VPS_SSH_KNOWN_HOSTS** with verified host public key. StrictHostKeyChecking=yes is used for all transfers, including private credentials.

Images use `ghcr.io/<owner>/<repository>/<service>`. The workflow grants `packages: write` only to packaging jobs and uses the short-lived `GITHUB_TOKEN`; no PAT or additional registry Secret is needed. New packages remain private by default. If a package already exists, grant this repository Actions access in its package settings. The VPS needs outbound HTTPS access to GHCR and its blob storage. Registry credentials on the VPS are stored in a private, release-specific Docker config and removed on exit; expired job tokens are not retained as a permanent login.

Optional Repository Variable `IMAGE_CACHE_EPOCH`: change this value (for example to a maintenance date) and run the workflow to rebuild all images and refresh mutable base-image tags even when application source is unchanged.

Public Repository Variables:
- NEXT_PUBLIC_FIREBASE_API_KEY, NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN, NEXT_PUBLIC_FIREBASE_PROJECT_ID: same Firebase project as the server credential. Local Next.js env does not populate these Variables.
- FRONTEND_API_URL: leave unset/empty for same-origin `/api` through the existing Nginx Gateway proxy. Browser URLs must not point to localhost on the user's machine or Docker DNS names.
- NEXT_PUBLIC_M3_DEMO_ENABLED: defaults false for real API integration; setting true explicitly packages UI demo mode. This flag does not change seeded database accounts/passwords.

Secrets:
- FIREBASE_SERVICE_ACCOUNT_JSON: full service-account JSON. Project ID is derived and compared with public Firebase project before deploying.
- **BACKEND_ENV_JSON**: JSON object of string values. Minimal example (replace placeholders; this is not usable secret data):

```json
{
  "POSTGRES_PASSWORD": "<random-database-password-at-least-16-bytes>",
  "REDIS_PASSWORD": "<random-redis-password-at-least-16-bytes>",
  "JWT_SECRET": "<random-jwt-secret-at-least-32-bytes>"
}
```

FRONTEND_CUSTOMER_URL and FRONTEND_ADMIN_URL may be omitted or empty. The workflow passes the configured VPS_HOST to preflight, frontend configuration extraction and the remote backend environment writer; they derive `https://<VPS_HOST>` and `https://<VPS_HOST>:8081`. Configure Nginx with a trusted TLS certificate for both origins. VPS_HOST must be a hostname or IPv4 address without a scheme, port or path; VPS_PORT is only the SSH port and never becomes a browser port. Updating VPS_HOST and redeploying updates the derived origins and email links, without editing the JSON.

Explicit frontend URLs take precedence, so remove old IP-valued entries to enable automatic defaults. For different domains or public ports, supply the desired URLs explicitly. Google popup login requires a Firebase-authorized origin. AUTH_COOKIE_SECURE defaults true when both resolved origins use HTTPS, false otherwise; secure cookies with an HTTP origin are rejected during preflight. Explicit HTTP origins require insecure cookies and are for non-TLS environments only. No trailing slash/path/wildcard in origins. CORS/CSRF still use the exact resolved values, not a wildcard or a request-supplied Host header. This does not configure Nginx/TLS, DNS, Firebase authorized domains or Mapbox URL restrictions for you.

After both applications deploy, `smoke.py` checks the public login pages, Gateway catalog routes, allowed-origin validation and untrusted-origin rejection over the configured public URLs. It does not create accounts or orders. A container health check alone cannot catch a browser origin mismatch.

Do not use the documented sample passwords as database/JWT credentials. These infrastructure secrets are separate from user account passwords, which are preserved as requested. Use cryptographically random values, e.g. locally generate with `openssl rand -hex 32` and paste directly into the GitHub Secret, not into chat/Git.

The workflow validates `BACKEND_ENV_JSON` before building images. Errors identify only documented field names and validation rules, never secret values. A manually dispatched run on a non-main branch performs this preflight only; it does not deploy. VPS filesystem, Firebase provisioning and unchanged database credential checks still run during deployment.

Optional BACKEND_ENV_JSON keys:
- NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN / VITE_MAPBOX_ACCESS_TOKEN: public `pk.` tokens for Next.js and React. Both are required by the frontend image packaging job, which reads them from this same Secret; separate GitHub Variables are not used. Preflight rejects secret tokens and whitespace without printing their values. These two fields are excluded from the backend runtime.env.
- POSTGRES_USER / DB_NAME (default clucky), JWT_ISSUER / JWT_AUDIENCE (clucky-identity / clucky-api), AUTH_COOKIE_SECURE.
- Domain-separated secret keys (each >=32 UTF-8 bytes when set; fall back to `JWT_SECRET` when omitted to preserve compatibility during migration; `*_PREVIOUS` variants support dual-read rotation without invalidating existing rows): `CLUCKY_VOUCHER_HMAC_KEY`, `CLUCKY_VOUCHER_ENC_KEY`, `INTERNAL_HMAC_SECRET`, `INTERNAL_HMAC_SECRET_PREVIOUS`, `OTP_HMAC_SECRET`, `OTP_HMAC_SECRET_PREVIOUS`, `LOYALTY_CONTACT_HMAC_KEY`, `LOYALTY_CONTACT_HMAC_KEY_PREVIOUS`, `EMAIL_ENC_KEY`, `EMAIL_ENC_KEY_PREVIOUS`.
- `TRUSTED_PROXY_CIDRS`: comma-separated proxy IP/CIDR allowlist trusted by API Gateway for `X-Real-IP` (prod Compose defaults to `127.0.0.1/32,::1/128,172.16.0.0/12`).
- `CONFIG_SERVER_USERNAME` / `CONFIG_SERVER_PASSWORD` / `EUREKA_USERNAME` / `EUREKA_PASSWORD`: optional env-driven Basic Auth credentials for future Config/Eureka hardening. For internal Kafka SASL/mTLS, terminate Kafka inside the private Docker network and configure `SASL_SSL` listeners + ACLs before connecting untrusted workloads.
- MAPBOX_GEOCODING_TOKEN: server-side Mapbox token supplied only to Catalog for `/api/locations/search` and `/api/locations/reverse`. Add it to BACKEND_ENV_JSON for address lookup; omitted/empty leaves those endpoints unavailable. Use a separate least-privilege token suitable for server requests, not a browser URL-restricted token. The validator accepts nonempty `pk.` or `sk.` tokens without whitespace; it does not verify their API permissions or validity with Mapbox.
- MAPBOX_DIRECTIONS_TOKEN: optional server-side Mapbox token supplied only to Shipping for route simulation. If omitted, Shipping falls back to MAPBOX_GEOCODING_TOKEN. Accepts nonempty `pk.` or `sk.` tokens without whitespace. Do not expose a secret (`sk.`) token in a frontend field.
- SHIPPING_MOCK_ENABLED: string `true` or `false` (default `false`). Production disables the simulated rider by default (`application-prod.yml` also enforces `false`). Local Compose (`compose.local.yml`) explicitly sets `"true"` for development demos. The simulation uses a virtual rider advance and simulated proof; it never confirms real COD collection.
- BRIDGE_API_KEY: optional private Bridge SMS OTP API credential supplied only to Identity. Required for real Bridge SMS registration/recovery/phone binding; when omitted or empty, SMS OTP fails closed. Never put this credential in a public frontend field or a log.
- Internal service authentication uses the existing JWT_SECRET/JWT_ISSUER/JWT_AUDIENCE. Order and Promotion/Loyalty generate short-lived service JWTs automatically; no separate service token is configured. Remove the retired CATALOG_SERVICE_TOKEN, PROMOTION_SERVICE_TOKEN and LOYALTY_INTERNAL_TOKEN fields from BACKEND_ENV_JSON; the validator rejects unsupported keys. Remove their local env entries as well if present; Compose no longer passes them to containers.
- SEPAY_API_KEY: private SePay webhook API key passed **only** to Payment. Required for webhook-confirmed VietQR payments; without it Payment must fail closed for new real-transfer sessions. Configure an authenticated SePay **incoming-transfer JSON webhook** pointing at the public Gateway path `/api/payments/webhook/sepay` and ensure its key equals this secret. Never put it in the browser or repository. `SEPAY_WEBHOOK_SECRET` is not part of the current deployment allowlist; use API Key authentication. See `architechture/docs/SePay_POS_VietQR_Runbook_2026-11-15.md` for bank-account assignment and production verification.
- SEPAY_POS_ENABLED: string `true` or `false` (default `false`). Enable live staff POS VietQR only after configuring `SEPAY_API_KEY`, an authenticated public SePay incoming-transfer webhook, and an active bank account assigned to each accepting branch. This flag never switches to mock payment; missing configuration fails closed. Set `SEPAY_POS_ENABLED=true` together with the actual API key in the private local `.env.docker` or production `BACKEND_ENV_JSON` when ready.
- CLOUDINARY_ENABLED / CLOUDINARY_CLOUD_NAME / CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET: supplied only to Catalog; enabled requires the three credentials.
- MAIL_SENDER_ENABLED / MAIL_SENDER_USERNAME / MAIL_SENDER_APP_PASSWORD: supplied only to Notification; enabled requires both credentials. This remains the system mailbox/App Password, not customer Google credentials.
- REPORT_REVENUE_EVENT: supplied only to Review/Report; defaults to `order.completed` (completed-order revenue before refunds). `false` pauses the listener. Inspect the projection baseline before changing an existing deployment; see `backend/review-report-service/README.md`.

Values must be strings with no newline/control character/single quote; JSON standard quoting is required. Dollar signs, hashes, equals signs and double quotes are preserved as literal Compose env values. Unknown keys are rejected rather than silently injecting arbitrary process options.

Firebase JSON never goes into images/artifacts. It is transmitted over pinned SSH stdin and installed at `$VPS_WORKDIR/secrets/firebase-service-account.json` (0600). Backend runtime.env is created directly on VPS inside the private release (0600), not uploaded as an artifact. Spring services use Config Server/Eureka; only Identity receives the Firebase file, only relevant services receive integration secrets.

### Mapbox setup

1. In GitHub Repository Settings → Secrets and variables → Actions → Secrets, edit the existing repository Secret `BACKEND_ENV_JSON`. Keep the database, JWT, SMTP and other entries, then add all three Mapbox fields; no separate Mapbox Variables are needed:

```json
{
  "NEXT_PUBLIC_MAPBOX_ACCESS_TOKEN": "pk.<customer-browser-token>",
  "VITE_MAPBOX_ACCESS_TOKEN": "pk.<admin-browser-token>",
  "MAPBOX_GEOCODING_TOKEN": "<server-mapbox-token>"
}
```

2. The image job validates the JSON, masks the two public token values in logs and exports only those two fields as frontend build arguments. Database/JWT/SMTP credentials and the server geocoding token are never forwarded to frontend builds. The backend runtime file excludes the two frontend fields. The browser fields can share one public token if it allows both application origins; public tokens remain visible in the shipped JavaScript even when stored in a GitHub Secret. Use the repository Secret consistently; an environment override would not be available to the image packaging job.
3. Browser tokens should allow the actual Customer and Admin URLs in Mapbox. With the automatic defaults, these are `https://<VPS_HOST>` and `https://<VPS_HOST>:8081`; update restrictions when changing VPS_HOST or public URLs. Server geocoding requests have no browser Referer, so do not reuse a URL-restricted browser token for the backend.
4. Publish the workflow changes to main before deploying. Changing the GitHub Secret or a VPS runtime env alone cannot update tokens already embedded in JavaScript: build a new Customer/Admin image release. Local equivalents are already wired in `compose.local.yml` and `.env.docker`; local env values are not copied to GitHub automatically. `.env.docker` remains a `KEY=VALUE` file, not JSON.

Mapbox guidance: [token security](https://docs.mapbox.com/help/dive-deeper/how-to-use-mapbox-securely/) and [token URL restrictions](https://docs.mapbox.com/api/accounts/tokens/#url-restrictions).

## VPS prerequisites and exposure

- Linux with Docker Engine + Compose v2 supporting `up --wait`, Python >=3.9, flock, enough disk for current/previous images and PostgreSQL backups. SSH user must be allowed to use Docker and write VPS_WORKDIR. Pipeline does not install Docker or change host services/firewall.
- The configured memory caps total approximately 9.3 GiB, excluding host OS/Nginx; actual consumption varies. Ensure VPS capacity before deploying all Java services. Nothing is built on the VPS to avoid build-time spikes.
- Existing host Nginx should route customer to 127.0.0.1:3000, admin to 127.0.0.1:3001 and `/api/` to 127.0.0.1:8080. See `deploy/frontend/nginx.conf.example`. Pipeline does not replace live Nginx configuration or provision TLS without the deployment's domain/certificate details.
- Only those three loopback ports are published. PostgreSQL, Redis, Kafka, Config Server, Eureka and business services have no host/public ports. Both Compose projects share clucky-app; Customer SSR calls Gateway internally, not a business service.
- If the old `clucky-postgres` container exists, first deployment stops and asks for explicit data migration instead of silently creating a parallel empty database. This stack uses stable volumes clucky-backend-postgres-data, clucky-backend-redis-data and clucky-backend-kafka-data. It never runs down -v, volume prune, truncate or a database reset.
- Eleven of the twelve Java runtime containers run as non-root UID/GID `10001:10001` (matching `ai-assistant-service` running as `appuser`). Only `identity-service` sets `user: "0:0"` in `deploy/backend/compose.yml` so it can read the SSH-owned `0600` Firebase bind mount without weakening key permissions. Do not chmod 644/777 the key.

## What happens on deployment

Frontend and backend share one commit/run/attempt release ID. `deploy/images.py` hashes each component's Git objects (including deleted files through the resulting tree), shared build inputs and public build arguments. The CI workflow YAML is excluded from image fingerprints, as is `deploy/backend/Dockerfile` (used for local builds); the production `runtime.Dockerfile`, shared Gradle inputs and frontend Dockerfiles are retained. Existing input-tagged images are reused; missing images build in a matrix with up to four parallel jobs, with frontend and backend builds independent. Gradle state and Docker layers are cached between runs. Java JARs are compiled with the Gradle wrapper on the runner and packaged by `runtime.Dockerfile`; local Docker builds keep using the original `Dockerfile`.

Only the small release plan is stored as an Actions artifact. It freezes the public build arguments for packaging retries; it never contains backend secrets. Deployment pins every image to a registry digest, transfers scripts/config/manifests with SHA256 verification, then pulls missing layers directly on the VPS. No image tarballs are uploaded/downloaded through Actions or copied with SCP. Existing release scripts still support rollback to old tar-based releases already loaded on the VPS. Old main revisions are rejected before activation; production runs are serialized, including the standalone Firebase rotation workflow.

Image selection does not diff against the previous merge: it is derived from the full target inputs, so failed deployments, skipped commits and reverts cannot omit a required image. All services are reconciled against pinned desired images, including containers changed by a partially failed release. Unchanged images and runtime settings keep their containers. Config Server mounts an immutable config snapshot at a stable revision path; a config-repo change labels/restarts the Java services so they reload configuration without rebuilding their images. Compose/runtime environment changes still reconcile normally.

On a `push` to `main`, `deploy/release_gate.py` checks whether the full pushed range changes only `README.md`, `START.md`, `AGENTS.md`, `CONTEXT.md`, `docs/`, `architechture/docs/` or `architechture/diagrams/`. If so, it runs the read-only `release_probe.py` over pinned SSH stdin: both active production release links must agree and all 14 running application images, configuration labels and health states must match the pinned manifests. It compares the desired Git tree with the deployed commit, including any commits whose earlier deploy failed or was skipped. Only a verified documentation-only difference skips image planning, the production release and its PostgreSQL backup. Missing Git history, unavailable SSH, divergent backend/frontend revisions, stale/unhealthy containers or any runtime/config/workflow change conservatively cause a full release. Explicit `workflow_dispatch` always performs a full release; use it to apply updated GitHub secrets or recover an incomplete deployment. The probe installs nothing and does not change VPS state. It validates static configuration labels; Firebase secret rotation remains an explicit full-deployment operation when Identity must reload its private credential.

The cross-job build matrix contains only numeric indices. Each packaging job reads its service, image reference and build arguments from the release-plan artifact. This avoids GitHub dropping the entire matrix when an otherwise public registry reference or input hash happens to match a masked secret. Secret masking is not disabled or bypassed.

The first GHCR deployment fills the registry and caches and may be slower. Subsequent runs log `build`/`reuse` per service, plus separate durations for manifest upload, image pulls and activation/readiness. Measure those runs before claiming a new deployment-time target. Retain images/config snapshots needed by current and rollback releases; do not automatically prune them.

Firebase provision runs automatically, then backend env validation, then infrastructure. PostgreSQL is dumped in custom format to `$VPS_WORKDIR/backend/backups/<release>-<timestamp>.dump` before any new application/Flyway startup. Dump failure stops deployment. This is a point-in-time backup, not a zero-downtime restore strategy; writes made after the dump are not present in it. Keep/rotate backups under your retention policy; deployment does not silently delete old backups.

Config Server → Eureka → all business services → Gateway start with health gates. Migrations apply through each service's Flyway; sample seed migrations execute normally on fresh DBs. Backend current link changes only after health/Eureka readiness. The existing frontend activation then updates both frontends and retains its automatic frontend rollback behavior.

Before infrastructure startup, a disposable Kafka container assigns its data volume directory to Kafka's UID/GID 1000. Only the directory owner changes, not its contents; the broker still runs as the image's non-root user. This prevents fresh Docker volumes owned by root from failing KRaft initialization.

No automatic database rollback is attempted. If backend migration/readiness fails, the job fails and retains data, private release files, images and backup for diagnosis. Some services may already have switched to the new release: this is an in-place demo deployment, not blue/green or zero downtime. Frontends are not activated after a backend failure.

Database name/user/password must remain stable across redeploys. Changing POSTGRES_PASSWORD only changes a container environment, not an initialized PostgreSQL user password; prepare.py rejects that change. Rotate database credentials via an explicit procedure, not by replacing this Secret alone.

## Rerun, rotation and rollback

- Secret changes do not trigger a push: use Actions → Clucky full-stack CI/CD → Run workflow → main. Re-run all jobs for a fresh release ID if a partially activated release directory already exists.
- A private runtime fingerprint of the Firebase credential is applied to Identity's container label. Changed credentials recreate Identity even if its image is reused, so the atomically replaced file is re-mounted and the SDK reloads it. Unchanged credentials do not force a restart. The standalone **Provision Firebase credential on VPS** workflow is manual-only, does not restart Identity and is not needed during full deployments.
- Frontend rollback remains `VPS_WORKDIR=/opt/clucky bash /opt/clucky/frontend/current/deploy.sh rollback`.
- Backend rollback is manual **only after confirming the old code is compatible with current schema**:

```bash
VPS_WORKDIR=/opt/clucky SCHEMA_COMPATIBLE_ROLLBACK=yes \
  bash /opt/clucky/backend/current/deploy.sh rollback <previous-release-id>
```

Backend rollback changes images/config, never restores/downgrades database. If schema is incompatible, fix forward or restore deliberately during maintenance after reviewing backup and post-backup writes. Do not restore over live data automatically. Secret rotation may also make old configuration inappropriate; review before rollback.

## Checks left for the owner (not executed by agent)

```text
python deploy/test_images.py
python deploy/test_release_gate.py
python deploy/test_release_probe.py
python deploy/backend/test_prepare.py
python deploy/identity/test_firebase_secret.py
bash -n deploy/backend/deploy.sh
```

On the VPS, inspect Compose health/Eureka registration, then exercise Google/email, catalog, checkout and permissions separately. Healthy containers are not evidence that all Sprint 2 AC passed. The pipeline has not been pushed or run as part of this code change.
