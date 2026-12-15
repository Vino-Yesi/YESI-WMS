# WMS seed scripts

Operational **data** scripts, kept separate from `../migrations/` (migrations
provision schema + reference data once; seed scripts create *operational
history* and must be re-runnable on demand).

| Script | Purpose | Idempotent |
| --- | --- | --- |
| `pilot_real_world_day.sql` | Walks the YESI-FZCO / DXB-FC1 pilot through a realistic day: inbound GRN + putaway, FEFO allocation, scan-verified picks, packing and carrier dispatch — leaving every WMS screen populated (2 Shipped, 1 Packed, 1 ReadyToShip, 3 Allocated, 1 Pending, 1 open putaway). | ✅ yes |

## How to run

All entry points execute the same file against the project
(`soxaauqlzdjvalyllaxy` for the current pilot):

1. **Supabase Studio** → SQL editor → paste/save the file → Run.
2. **psql**: `psql "$SUPABASE_DB_URL" -f WMS-BACK/supabase/seed/pilot_real_world_day.sql`
3. **Any SQL client** with the project's database credentials.

Verify with the report query at the bottom of the script (it prints counts per
order status, pick task, putaway, receipt, outbox event and ledger movement).

## Design rules

- **No fabricated rows.** Everything is written through the system's own
  lifecycle RPCs (`wms_receive_inbound_grn`, `wms_allocate_order_fefo`,
  `wms_confirm_pick_task`, `wms_confirm_order_packed`, `wms_dispatch_order`,
  `wms_complete_putaway_task`) with `p_session_token => NULL` — the audited
  system/edge-sync context — so inventory ledger, audit log and outbox events
  are produced exactly as in production traffic.
- **No credentials, ever.** User accounts are never seeded from files: create
  them in the `/users` admin screen or via `wms_upsert_user_secure` with a
  strong operator-supplied password, and keep `must_change_password = true`
  for first login. Nothing in this directory is a migration, so a fresh
  `supabase db push` never injects operational history into a new project.
- **Re-runnable.** Every stage checks current state first; a second run is a
  no-op (the RPCs also deduplicate completed work and idempotency keys).
