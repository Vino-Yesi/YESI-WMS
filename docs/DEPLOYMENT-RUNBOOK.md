# YESI-WMS Deployment Runbook (v1.5)

One page, zero tribal knowledge: build → deploy → verify → roll back.

## 0. Prerequisites

| Requirement | Value |
|---|---|
| Node | 22.x (CI pins it; local dev tested on 20+) |
| Docker | compose v2 |
| RAM for build | ≥ 2 GB free (esbuild + PWA precache) |
| Secrets | none required — app runs **Offline-Edge** without cloud env; Supabase optional |

## 1. Release (from green `main`)

```bash
./scripts/release.sh patch        # or minor | major
git push --follow-tags origin main
```

`release.sh` refuses a dirty tree / non-main branch, runs every gate
(secrets → 182 tests → tsc → lint → offline-edge build → production build →
**bundle budget**), bumps the version, writes a changelog entry and tags `vX.Y.Z`.

CI (`.github/workflows/ci-cd.yml`) re-runs the same gates on the tag and
uploads the `web-dist` artifact.

## 2. Deploy

### Docker (recommended)

```bash
docker compose build wms-web          # multi-stage, nginx:1.27-alpine runtime
docker compose up -d wms-web
# optional observability profile:
docker compose --profile observability up -d   # prometheus :9090, grafana :3001
```

Container listens on **:8080**, `/healthz` is wired into the image HEALTHCHECK
(30 s interval, 3 retries).

### Static hosting / CDN

`dist/` from the CI artifact works on any static host with SPA fallback.
Non-negotiable headers (already in `ops/nginx.conf`):

- `/sw.js`, `/manifest.webmanifest` → `Cache-Control: no-cache`
- `/assets/*` → `public, immutable` (1 y)

## 3. Verify (60-second smoke)

```bash
curl -fsS http://<host>:8080/healthz
curl -fsS -o /dev/null -w '%{http_code}\n' http://<host>:8080/integrations   # 200, SPA fallback
curl -fsSI http://<host>:8080/sw.js | grep -i cache-control                  # no-cache
```

Then in a browser: sign in → Dashboard renders → Marketplace Hub → Labels &
Documents pulls without a red breaker. First-run production deploys show the
**administrator bootstrap** screen instead of demo credentials — complete it,
then rotate.

## 4. Environment

| Variable | Effect |
|---|---|
| `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` | Enables cloud sync; absent → Offline-Edge Mode banner (expected) |
| `VITE_WMS_ENABLE_DEMO_SEED` | `false` in production — ships no demo credentials |
| `VITE_WMS_TENANT_CODE` / `VITE_WMS_DEFAULT_WAREHOUSE` | Tenant/warehouse stamps in audits and documents |

Marketplace connections are configured **in-app** (Integration Hub /
Marketplace Hub) — credentials are sealed AES-GCM-256 client-side and never
reach the server or the repo.

## 5. Rollback

```bash
git checkout v<previous-tag>
docker compose build wms-web && docker compose up -d wms-web
```

Client-side data (IndexedDB) is forward-compatible by design — schema
migrations only add stores. A rolled-back client still boots on a newer DB;
do not roll back more than one schema version.

## 6. Operate

- **Guardian dashboard** — storage usage, retention config, manual sweep
  (auto sweep also runs at boot every 24 h since v1.5)
- **Audit trail** — every sensitive action, including `RUNTIME_ERROR` /
  `UNHANDLED_REJECTION` from the global resilience net
- **Circuit breaker** — marketplace pulls pause automatically after 5
  failures (30 s half-open cooldown); visible in Marketplace Hub → Gateway
- **Logs** — `docker compose logs -f wms-web`; browser console is clean by policy
