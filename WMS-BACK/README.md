# WMS-BACK

Supabase Edge Functions and PostgreSQL migrations live in [`supabase/`](supabase/). The frontend talks to this backend through the configured Supabase API; local browser/offline operation remains available when cloud configuration is absent.

Use the repository root for shared scripts and dependencies. Supabase CLI commands should run from this directory so the CLI discovers `supabase/` as its project folder. Deployment is handled by `.github/workflows/deploy-edge-functions.yml`.
