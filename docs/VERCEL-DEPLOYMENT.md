# Static Frontend Deployment: Vercel and Cloudflare Pages

Vercel can host the YESI-WMS static React/Vite frontend. It does not host or
replace Supabase PostgreSQL or the `wms-api` Edge Function; those remain
separate Supabase services. The repository-level `vercel.json` builds from the
repository root, publishes `dist/`, applies the SPA fallback, and configures
security and cache headers.

## 1. Observed deployment state (read-only snapshot, 2026-12-27)

* Supabase project `wmstel`, ref `soxaauqlzdjvalyllaxy`, is reported
  `ACTIVE_HEALTHY`, PostgreSQL 17, `ap-southeast-1`. The migration ledger is
  reported applied through `009`; local migrations `010` and `011` are pending.
  The database is **not empty**: the snapshot included 8 sales orders, 18
  inventory balances, and 4 users. Never reset, reseed, replay `005`, or assume
  first-run bootstrap is available. These counts are a snapshot, not an
  authorization to change data.
* `wms-api` is reported ACTIVE at deployed version 4 with `verify_jwt=false`,
  but the last-24-hour function logs show 3 GET failures, all HTTP 503 with
  `BOOT_ERROR`. The safe log message is `worker boot error: failed to bootstrap
  runtime: invalid eszip v2`; one is the health probe at
  `2026-12-27T20:04:38Z`. Treat gateway operation as blocked pending isolated
  validation and recovery; do not rely on its ACTIVE label as proof the runtime
  is serving. Retrieving the deployed function bundle failed with an internal
  server error. The local Edge source identifies itself as version 3.1.0; do
  not redeploy it or infer that it matches remote version 4.
* The supplied policy/privilege audit reported 48 `anon` and 49
  `authenticated` unconditional `ALL` policies, plus unconditional telemetry
  `SELECT`/`INSERT` policies. It also reported broad direct table grants across
  about 50 tables (including 49 `anon` DELETE grants, 50 `anon`
  INSERT/SELECT/TRUNCATE grants, 50 `authenticated` DELETE grants, and 51
  `authenticated` INSERT/SELECT grants). Supabase security checks reported
  zero critical findings but did report warnings. “RLS enabled” and “zero
  critical checks” do not make these broad policies/grants safe; treat direct
  client access as a high-priority exposure requiring owner/security review.
* Cloudflare has a Pages project `yesi-wms-private-staging` with a `pages.dev`
  hostname, source repo `Vino-Yesi/YESI-WMS`, production branch `main`, root
  repository, build `npm run build`, output `dist`, and a reported successful
  production-branch deployment on 2026-12-24 at commit `88243d4`. It has no
  custom domain, no configured environment variables in Preview or Production,
  no visible DNS zone, and no Worker scripts in the connected account view.
  Its project name does not establish access restrictions; verify its access
  policy. With no Pages variables, the exact cloud configuration embedded in
  the deployed bundle has not been established; inspect the artifact safely,
  without printing key material.
* A live frontend repro found a trailing-slash asset bug in that deployment:
  the page references `./assets/index-DqVpIQAo.js`; the root asset responds
  with JavaScript, but `/inventory/assets/index-DqVpIQAo.js` is caught by the
  SPA fallback and responds `200 text/html`. Thus `/inventory/` returns HTML
  but the app bundle is fetched from the wrong path and fails to execute. The
  live `/` and `/inventory/` responses both returned HTML with CSP, HSTS and
  `X-Content-Type-Options` headers. The
  current branch changes the Vite web build base to `/` while retaining `./`
  for Tauri builds; its local build output was verified to use `/assets/...`.
  No Preview build of this branch exists yet, so the live fix is not verified.
* No connected Vercel project or Vercel deployment was reported. `vercel.json`
  is local repository configuration only; it does not prove a Vercel project is
  linked or deployed. These local branch changes are not the reported
  Cloudflare `main` deployment.

Before any database write, verify current project identity, migration ledger,
actual grants/policies, backup state, and deployed Edge source in the authorized
Supabase dashboard/CLI. Do not infer the remote state from repository history.

### `wms-api` recovery gate

Do not retry deployment to Production or use a redeploy as a diagnostic. First
preserve the reported log evidence and deployment metadata; obtain the exact
source/artifact and build-tool versions that produced deployed version 4 from
the release owner, because the platform bundle retrieval failed and the local
source reports version 3.1.0. In an isolated local runtime or disposable
non-production Supabase project, reproduce the build and function boot using
that exact source/toolchain, identify why the packaged bundle is rejected as
`invalid eszip v2`, and validate the corrected bundle with a health request and
the required public headers. Inspect scratch Edge logs for a clean boot and
exercise only safe non-production paths. Only after owner review and verified
parity should an operator schedule a separately approved production recovery;
then verify logs and health before restoring dependent workflows. No such
reproduction, deployment, or remote mutation is performed by this guide.

The repository's `WMS-BACK/supabase/` currently has migrations and functions
but no `config.toml`. Initialize or restore a reviewed CLI configuration there
before using migration commands; do not use `supabase init --force` or overwrite
existing files. From the repository root, an operator can use:

```powershell
Set-Location WMS-BACK
if (-not (Test-Path .\supabase\config.toml)) { npx.cmd supabase init }
# Inspect the generated config and verify it preserves the existing folders.
npx.cmd supabase login
npx.cmd supabase link --project-ref soxaauqlzdjvalyllaxy
npx.cmd supabase migration list --linked
```

If initialization would overwrite or rearrange existing files, stop and have
the owner restore a reviewed CLI config instead. The supplied snapshot already
reports applied migrations through `009` and existing rows, so this is not a
new-database bootstrap. Reconfirm the ledger read-only and reconcile the exact
remote migration names with the repository before writing. Take and verify a
database backup before an approved production change.

**Current production blockers—do not apply RLS/privilege changes or broaden
production traffic until these are resolved:**

* The chosen policy is **Edge-only**: browser code should not read/write WMS
  tables or invoke database RPCs directly as `anon`/`authenticated`. This is
  not compatible with the current client. `WMS-FRONT/src/lib/supabaseSync.ts`
  directly reads tenant, warehouse, SKU, balance, zone, order, purchase-order,
  dock, putaway, QC and KPI relations; it directly invokes command and
  telemetry RPCs. `CloudMonitor.tsx` directly reads the ledger and outbox.
  `auth.tsx`, `phoneAuth.ts`, and `UserManagement.tsx` directly invoke
  authentication, session, bootstrap/rotation, phone-auth and user-management
  RPCs. `supabase.ts` also subscribes directly to Supabase Realtime.
* The local `wms-api` source exposes some Edge routes (health, metrics,
  bootstrap status/admin, rotation, command, telemetry, outbox, Telegram
  Gateway and webhook), but not the complete direct-read, direct-RPC and
  Realtime surface the client uses. Its live deployed bundle could not be
  retrieved, so remote v4 route parity is unknown. First inventory/reconcile
  the deployed API, then refactor and test every client path against explicit,
  scoped Edge endpoints (or deliberately remove that feature). Do not revoke
  current table/RPC privileges first: current sync, login/admin and monitoring
  features would fail. No speculative hardening migration is supplied here.
* Once direct paths are removed, prepare a forward-only, reviewed hardening
  migration that removes the observed broad policies and client table grants,
  audits function `EXECUTE` grants/default privileges, and leaves service-role
  access plus only the explicitly approved API surface. Test direct
  `anon`/`authenticated` REST/RPC denial, tenant/warehouse isolation and
  supported Edge flows on a non-production project before scheduling it for
  production. RLS structural counts alone are insufficient.
* Migration `005` seeds fixed pilot opening balances/ledger entries, purchase
  orders, dock appointments, Pending Ozon orders, and other pilot reference
  data. The live database already contains rows and is not to be deleted,
  reset, or reseeded. Do not replay `005` or the pilot real-world data script.
  A future genuinely empty production database needs a separately reviewed
  schema rollout that excludes `005`, followed by an approved minimal
  tenant/warehouse bootstrap and a separate real-data import/seed plan.
* The live ledger is reported through `009`; only `010` and `011` are locally
  pending. The checked-in `005` is documented as a sanitized rewrite that
  differs from the previously deployed `005`, and `008` normalizes existing
  quantities and replaces balance uniqueness constraints. Never replay `005`
  or `008` against this populated project. Review the exact live migration
  names and SQL for `010`/`011` with the database owner, backup first, then
  apply only the specifically approved pending versions; neither migration
  resolves the direct-access exposure.

## 2. Migration review, order, and RLS verification

The repository's ordered migration stack is:

1. `20261114134627_001_core_master_location_domains.sql`
2. `20261114134737_002_inbound_inventory_outbound_domains.sql`
3. `20261114134824_003_replenish_transport_returns_integration_audit_reporting.sql`
4. `20261114134942_004_acid_rpcs_rls_security_realtime_storage.sql`
5. `20261114135108_005_seed_yesi_pilot_warehouse_and_opening_inventory.sql`
6. `20261114164320_006_enterprise_sessions_lockout_and_strict_lifecycle_rpcs.sql`
7. `20261114164520_007_strict_tenant_warehouse_enforcement_on_core_rpcs.sql`
8. `20261114180000_008_stock_granularity_idempotency_bootstrap_outbox_telemetry.sql`
9. `20261209120000_009_telegram_gateway_phone_auth.sql`
10. `20261214183000_010_fix_dispatch_reservation_ordering.sql`
11. `20261216120000_011_telegram_otp_login_rotation.sql`

Do not bypass `004` with a claim that RLS is present: the policies it creates
are broad. The supplied live audit already observed those broad policies and
direct grants. The SQL below is for a read-only owner audit; it is not a
hardening script and a zero table-without-RLS count does not mean access is
scoped safely:

```sql
-- Run after the reviewed migrations, using the Supabase SQL Editor.
-- The first result must report at least one table and zero WMS tables without RLS.
SELECT count(*) AS wms_table_count,
       count(*) FILTER (WHERE NOT c.relrowsecurity) AS wms_tables_without_rls
FROM pg_class AS c
JOIN pg_namespace AS n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname LIKE 'wms_%'
  AND c.relkind IN ('r', 'p');

-- Review every client-facing policy. Investigate every unconditional predicate;
-- `true` is not made safe merely because RLS is enabled.
SELECT tablename, policyname, roles, cmd, qual, with_check
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename LIKE 'wms_%'
ORDER BY tablename, policyname;

-- Count unconditional anon/authenticated policies on core WMS tables.
-- The production target is zero unless each exception has explicit security
-- approval and its risk/mitigations are recorded.
SELECT count(*) AS unconditional_core_client_policies
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename LIKE 'wms_%'
  AND tablename <> 'wms_operational_telemetry'
  AND roles && ARRAY['anon', 'authenticated']::name[]
  AND (
    (qual IS NOT NULL AND regexp_replace(qual, '[[:space:]()]', '', 'g') = 'true')
    OR
    (with_check IS NOT NULL AND regexp_replace(with_check, '[[:space:]()]', '', 'g') = 'true')
  );
```

The telemetry exclusion is only to keep the separate policy exception visible:
inspect its policies and grants too. The current migration explicitly grants
`anon` and `authenticated` telemetry read/insert access with unconditional
predicates. Require a deliberate owner/security decision on that exposure.
Before launch, test direct REST access as `anon` and as each supported
authenticated role, including cross-tenant and cross-warehouse attempts; verify
they cannot read or mutate another scope. Confirm the application still works
with the approved policy model. A zero table-without-RLS count alone is not
proof that access is scoped safely.

**Migration-specific hazards:**

* The checked-in `005` is described by the architecture docs as a sanitized
  rewrite that differs from a historically applied `005`. Its lack of default
  users does not remove its fixture inventory/orders. Do not edit an already
  applied migration to reconcile history; review the target's ledger and use a
  new, reviewed migration for any correction.
* Migration `008` normalizes existing balance quantities, changes the balance
  uniqueness constraints (it drops existing unique constraints on
  `wms_inventory_balances` before installing the dimensional key), and
  sanitizes legacy demo accounts. Review its exact effects and target data
  before applying. Never reapply it to a database that already records
  `20261114180000`.

For the current populated target, do **not** run `db push`, even if a dry run
currently shows only `010`/`011`: it applies the pending set together, and no
owner-approved grouping/production procedure is established here. Reconcile
the remote ledger and review the exact `010`/`011` SQL; test candidate changes
on a separate scratch database and obtain owner approval for a ledger-aware
production procedure. Separately schedule a forward-only client-access
hardening migration only after all direct client paths have been refactored
and tested. Do not edit applied migrations or mark versions applied by hand.

```powershell
# Read-only; confirm the target is linked and inspect exact pending versions.
npx.cmd supabase migration list --linked
```

No database write command is provided for this populated production target.
Do not use the SQL Editor to run migration files manually: that can leave the
CLI ledger out of sync. Never push `001`–`009` again, and do not turn an
unreviewed `010`/`011` list into a blanket push.

## 3. Environment variables and credential boundaries

For local frontend development, use an ignored root `.env.local` or `.env`.
These client values are embedded into the frontend build and are public to its
users:

| Variable | Purpose | Classification |
| --- | --- | --- |
| `VITE_SUPABASE_URL` | Verified Supabase project HTTPS URL | Public endpoint |
| `VITE_SUPABASE_ANON_KEY` | Supabase publishable key (or legacy `anon` key) | Public client key; never use a `secret` / `service_role` key |
| `VITE_WMS_TENANT_CODE` | Tenant scope | Non-secret configuration |
| `VITE_WMS_DEFAULT_WAREHOUSE` | Default warehouse scope | Non-secret configuration |
| `VITE_WMS_ENABLE_DEMO_SEED` | Demo data switch; `false` outside isolated evaluation | Non-secret configuration |

Supabase RLS and gateway authorization must protect data; a publishable key is
not a substitute for RLS. If both cloud values are absent, the app intentionally
starts in isolated Offline-Edge mode. Do not put database passwords, a service
role key, a Supabase personal access token, Telegram tokens, metrics tokens, or
webhook secrets in any `VITE_*` value.

## 4. Set up a non-production Preview backend first

Use a **separate scratch Supabase project** for Vercel Preview, not the approved
production project. If no safe scratch project is available, keep Preview in
Offline-Edge mode rather than pointing it at production. Apply only the
reviewed/hardened schema and policy set to that scratch project; use fake data.

The existing Cloudflare Pages project is named `yesi-wms-private-staging` but
its reported production branch is `main`; it has no Preview/Production
environment variables or custom domain. Do not put production credentials in
that Pages project while it serves staging, and do not assume a `pages.dev`
hostname is private. Either configure a distinct Preview project/environment
with scratch Supabase credentials and access controls, or keep it
Offline-Edge. The successful `main` deployment does not demonstrate a
production-configured cloud client. No connected Vercel project was reported;
if Vercel is later connected, apply the same strict Preview/Production
separation.

In Vercel **Project Settings → Environment Variables**, set the five client
variables above for **Preview** using the scratch project URL and publishable
key, the intended non-production tenant/warehouse, and
`VITE_WMS_ENABLE_DEMO_SEED=false`. Preview values must not be copied from
Production.

Recover and verify the function bundle on the scratch project first, as
described in the recovery gate above. Deploy `wms-api` to the scratch project
only after setting that project's own Edge secrets (next section). Set its
`WMS_ALLOWED_ORIGINS` to the exact HTTPS
Preview hostname(s), scheme and host only, no path, and no `*`. Prefer a stable
Preview hostname; every dynamic hostname must be explicitly allowed. Never add
Preview origins to the production project's allowlist merely to make Preview
work.

Build and validate a Vercel Preview: direct navigation to a nested route,
HTTPS, expected headers, successful browser-to-scratch-gateway CORS, the
expected scratch project/warehouse, and harmless read-only workflows. The
current frontend's direct PostgREST/RPC/Realtime calls and the incomplete
gateway route surface mean a fully Edge-only cloud Preview cannot pass until
the client refactor is implemented. Do not test operational writes against
live warehouse data. The existing Cloudflare Pages project has no custom
domain, so confirm the intended stable origin before configuring any exact
origin allowlist.

## 5. Supabase Edge secrets and `wms-api`

Set these only in the **matching Supabase project's Edge Function secrets**;
they are not Vercel client variables:

| Name | Use |
| --- | --- |
| `WMS_ALLOWED_ORIGINS` | Required for browser requests; exact comma-separated origins |
| `WMS_METRICS_TOKEN` | Optional; required to enable authenticated metrics |
| `WMS_WEBHOOK_SECRET` | Optional; required to enable signed order webhooks |
| `TELEGRAM_GATEWAY_TOKEN` | Required only when Telegram Gateway phone sign-in is enabled |
| `TELEGRAM_GATEWAY_SENDER` | Optional Telegram Gateway sender username |
| `TELEGRAM_GATEWAY_URL` | Optional server-side endpoint override; normally omitted |

Supabase injects `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` into the Edge
runtime. Do not copy or configure the service-role key in the browser or
Vercel. Generate optional tokens privately and store them in the approved
secret manager; never paste values into chat, source, or logs. For a local
secret file, use ignored `.env.supabase-secrets`, replace placeholders locally,
and exclude features' secrets when those features are not enabled. The file
must contain only the target's intended server-side settings, for example:

```dotenv
WMS_ALLOWED_ORIGINS=https://<exact-preview-host>
WMS_METRICS_TOKEN=<generated-random-token-if-metrics-enabled>
WMS_WEBHOOK_SECRET=<generated-random-secret-if-webhooks-enabled>
TELEGRAM_GATEWAY_TOKEN=<telegram-gateway-token-if-phone-login-enabled>
```

After review, from `WMS-BACK/`, list names (not values), set secrets, and deploy
to the explicitly named project:

```powershell
npx.cmd supabase secrets list --project-ref <scratch-project-ref>
npx.cmd supabase secrets set --env-file .env.supabase-secrets --project-ref <scratch-project-ref>
npx.cmd supabase functions deploy wms-api --project-ref <scratch-project-ref> --no-verify-jwt --use-api
```

For the known production target, verify any existing secret names and behavior
read-only and do not use `secrets set` as a diagnostic. A failed runtime boot
and unavailable deployed-bundle retrieval are blockers: do not retry
production deployment. Repeat the reviewed secret/deploy procedure only after
the backend security gates pass and the exact source has been validated on
scratch, replacing
`<scratch-project-ref>` with `soxaauqlzdjvalyllaxy` and the origin with the
exact production HTTPS hostname. Do not include production Supabase secrets in
the Preview Supabase project or vice versa. `--no-verify-jwt` is required
because `wms-api` validates the WMS session itself. The health endpoint should
report the expected function version and enabled security posture; health
output does not validate RLS.

The existing GitHub Actions Edge deploy workflow runs from `WMS-BACK/`, uses
the default project ref `soxaauqlzdjvalyllaxy`, and warns/skips if the
repository Actions secret `SUPABASE_ACCESS_TOKEN` is absent. That Supabase PAT
belongs only in GitHub Actions **Secrets**; it is not a Vercel variable or
Edge runtime secret. Do not dispatch that workflow until the database/RLS
gate is resolved and the correct target is explicitly confirmed.

## 6. Production Vercel scope and release

After Preview passes and the production Supabase backend is approved and
verified, set these five variables in Vercel's **Production** scope, separately
from Preview:

* `VITE_SUPABASE_URL=https://<approved-production-project-ref>.supabase.co`
* `VITE_SUPABASE_ANON_KEY=<production-publishable-key>`
* `VITE_WMS_TENANT_CODE=<approved-production-tenant>`
* `VITE_WMS_DEFAULT_WAREHOUSE=<approved-production-warehouse>`
* `VITE_WMS_ENABLE_DEMO_SEED=false`

Use the tenant and warehouse confirmed in that database, not assumed defaults.
Set the production Supabase Edge `WMS_ALLOWED_ORIGINS` to the exact production
HTTPS origin; keep Preview origins in the Preview backend only. Deploy the
frontend with the Vercel configuration (`npm install --legacy-peer-deps`,
`npm run build`, output `dist`), then verify the production site routes,
headers, gateway health, bootstrap state, and a read-only workflow.

Vite embeds `VITE_*` variables at build time. Do **not** promote the already
built Preview artifact as Production when its bundle contains Preview
credentials; trigger a Production build with Production-scoped variables.
Keep demo seeding off and do not enable real warehouse writes until the
database, row isolation, Edge secrets, and first-admin bootstrap are verified.

No Supabase project, migration, Edge secret, or Vercel deployment is changed by
this guide.
