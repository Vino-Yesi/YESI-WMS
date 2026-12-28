# Supabase Access & Credential Setup

This guide separates the credentials needed by the browser, the Supabase CLI,
and the Edge Function. The browser only needs a publishable key; it must never
receive a database password, service-role key, or Supabase access token.

## 1. Confirm project access and target

1. Sign in to the Supabase organization that owns YESI-WMS and accept an
   invitation to the intended project. Ask the project owner for access if it
   is not visible in the dashboard.
2. The approved target is project `wmstel`, reference
   `soxaauqlzdjvalyllaxy` (reported active/healthy, PostgreSQL 17,
   `ap-southeast-1` in the supplied read-only snapshot). An older architecture
   snapshot names `xtbbnnwthhngapmxqyis`; that is a different historical
   project and must not be used as a substitute. Confirm project identity in
   the dashboard before any operation.
3. Open **Project Settings → API** (or **API Keys**) and copy the Project URL
   and a **publishable** key (`sb_publishable_…`, or the legacy `anon` key).
   Do not copy a `secret` / `service_role` key for the app.

The supplied read-only snapshot reports migration history through `009`, local
migrations `010`/`011` pending, and existing data (including sales orders,
inventory balances, and users). This is not a blank database. The snapshot
also reports broad unconditional table policies/direct grants and a live
`wms-api` version 4 with recent runtime boot failures; see
[`Vercel and Cloudflare Pages Deployment`](VERCEL-DEPLOYMENT.md). Do not apply
the whole migration stack, replay migration `005` or its pilot fixtures, reset
data, or bootstrap a first admin based on stale deployment notes.

The deployed Edge bundle could not be retrieved. Last-24-hour logs reportedly
show 3 GET 503 failures with `BOOT_ERROR` and safe message `worker boot error:
failed to bootstrap runtime: invalid eszip v2`. A bare unauthenticated health
probe is not sufficient to diagnose availability; use required request headers
and function logs. Do not retry a production deploy until source parity and a
scratch-environment recovery are validated.

The selected Edge-only policy is not compatible with current browser code:
the frontend still performs direct table reads, database RPCs, and Supabase
Realtime subscriptions. Do not revoke direct `anon`/`authenticated` access
until those paths are moved behind explicit, scoped Edge endpoints and tested.

## 2. Configure local app access

From the repository root in PowerShell:

```powershell
Copy-Item .env.example .env
notepad .env
```

Set these values in `.env`:

```dotenv
VITE_SUPABASE_URL=https://<verified-project-ref>.supabase.co
VITE_SUPABASE_ANON_KEY=<publishable-key-or-legacy-anon-key>
VITE_WMS_TENANT_CODE=YESI-FZCO
VITE_WMS_DEFAULT_WAREHOUSE=DXB-FC1
VITE_WMS_ENABLE_DEMO_SEED=false
```

Use the tenant and warehouse that actually exist in the selected database.
`VITE_*` values are embedded in the built client; only the URL, publishable
key, and non-secret scope values belong here. `.env` is ignored by Git.
Docker Compose consumes the same Supabase values as build arguments and does
not fall back to a built-in project. If you enable the local Grafana service,
also set a unique `GRAFANA_ADMIN_PASSWORD` in `.env`; this password is separate
from all Supabase credentials.

Install dependencies and run the app:

```powershell
npm.cmd install --legacy-peer-deps
npm.cmd run dev
```

Open the localhost URL printed by Vite. In the app, confirm that Cloud Monitor
reports the expected warehouse and a reachable gateway. Empty Supabase
variables intentionally select isolated Offline-Edge mode.

## 3. Set up CLI access for database and Edge deployments

The Supabase CLI uses a personal access token (PAT) for project-management
operations; this is distinct from the publishable key and the Postgres
database password.

1. In Supabase, open **Account → Access Tokens** and create a token with only
   the access needed for this deployment.
2. Authenticate locally:

   ```powershell
   npx.cmd supabase login
   ```

   Complete the CLI's sign-in flow without copying the token into `.env`,
   source files, or chat.
3. Link the verified project:

   ```powershell
   npx.cmd supabase link --project-ref <verified-project-ref>
   npx.cmd supabase migration list --linked
   ```

   If prompted for the database password, enter it only into the CLI prompt.
   The password is not needed by the browser app.
4. Review the migration list before any write. The snapshot says only `010`
   and `011` are pending in the repository/target comparison; verify exact
   remote names and local SQL before any owner-approved migration, and take a
   backup. Do not `db push` all migrations by assumption. Migration `005` is a
   sanitized rewrite that differs from the previously deployed version and
   seeds pilot stock/orders; it must not be replayed. Migration `008` changes
   existing balance quantities and uniqueness constraints; never reapply it
   to a database that records it. A future forward-only security migration
   must be separately reviewed and must wait until the frontend direct-access
   paths are refactored. See the deployment guide for the full access model
   blocker and safe staged procedure.

## 4. Configure Edge Function secrets

These are server-only secrets. The platform injects `SUPABASE_URL` and
`SUPABASE_SERVICE_ROLE_KEY` into the Edge Function runtime; do not create
`VITE_*` variables for them or expose them to the client.

Create a local `.env.supabase-secrets` file (ignored by Git) containing only
the secrets needed by enabled features:

```dotenv
WMS_ALLOWED_ORIGINS=https://your-production-host.example,https://your-preview-host.example
WMS_METRICS_TOKEN=<strong-random-metrics-token>
WMS_WEBHOOK_SECRET=<strong-random-webhook-secret>
TELEGRAM_GATEWAY_TOKEN=<Telegram-Gateway-token-if-phone-login-is-enabled>
```

`WMS_ALLOWED_ORIGINS` is a comma-separated list of exact origins (scheme and
host, no path); do not use `*`. `TELEGRAM_GATEWAY_TOKEN` is required only for
Telegram Gateway phone login. Configure the secrets and deploy the gateway:

```powershell
npx.cmd supabase secrets list
npx.cmd supabase secrets set --env-file .env.supabase-secrets
npx.cmd supabase functions deploy wms-api --no-verify-jwt
```

The list command displays secret names, not values; compare it with the
features you intend to enable before setting or rotating anything.
The gateway validates its own WMS session tokens, so `--no-verify-jwt` is
required for first-run login routes. Remove the local secret file after
successful setup; rotate any secret that was exposed or copied into logs.

For CI deployment, store a Supabase **PAT** as the GitHub Actions secret
`SUPABASE_ACCESS_TOKEN`. It is not an anon/publishable key or service-role key.
Set the repository variable `SUPABASE_PROJECT_REF` to the verified project
reference when it differs from the workflow default.

## 5. Verify and bootstrap

1. Check the gateway's health response using the project URL and publishable
   key; verify the project reference, expected warehouse, and security posture.
   Do not include keys in shared terminal transcripts or support messages.
2. Open the app over HTTPS (or localhost during development). Only use
   **First-Run Setup** when a fresh, owner-approved database has no users and
   the gateway's read-only bootstrap-status response confirms
   `bootstrap_required=true`. The supplied current production snapshot already
   has users and data; do not invoke first-admin bootstrap there. There are no
   default credentials. For an approved first admin, choose a unique strong
   password and store it in the approved password manager.
3. Sign in and verify Cloud Monitor, the selected tenant/warehouse, and one
   harmless read-only workflow before enabling warehouse operations.
4. Keep production credentials and data out of demo mode. Set
   `VITE_WMS_ENABLE_DEMO_SEED=false` for production builds.

The current production `wms-api` snapshot has recent `BOOT_ERROR` log entries
(`worker boot error: failed to bootstrap runtime: invalid eszip v2`) and the
deployed bundle could not be retrieved. Do not retry its production deployment
as a diagnostic; validate the exact source/toolchain and a corrected bundle in
an isolated environment first. An unauthenticated 503 alone is not a full
diagnosis; correlate requests with function logs and expected public headers.

See [Build, Develop & Deploy SOP](BUILD-DEVELOP-DEPLOY-SOP.md) for deployment
commands and [Telegram Gateway Authentication](TELEGRAM-GATEWAY-AUTH.md) for
phone-login-specific provisioning.
