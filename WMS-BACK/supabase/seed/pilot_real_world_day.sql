-- =============================================================================
-- Pilot real-world day seed — YESI-FZCO / DXB-FC1
--
-- Purpose : make a freshly provisioned pilot project immediately testable
--           end-to-end in the real world (inbound -> putaway -> allocation ->
--           pick -> pack -> dispatch), with every screen holding live rows.
--
-- How     : drives the system's OWN lifecycle RPCs with p_session_token => NULL
--           (the documented system/edge-sync context in wms_assert_context), so
--           every step writes the same inventory ledger, audit log and outbox
--           events the app would write — no direct table fabrication.
--
-- Safe    : IDEMPOTENT. Every stage is guarded by current state, so re-running
--           is a no-op. This file is intentionally NOT a migration (migrations
--           provision schema/reference data only — never operational history).
--           Credentials are NEVER seeded here: operators are created through
--           the /users admin UI or wms_upsert_user_secure with a strong
--           operator-supplied password (see seed/README.md).
--
-- Run via : Supabase Studio SQL editor, `psql "$SUPABASE_DB_URL" -f <file>`,
--           or the Supabase connector / any SQL client with project access.
--           Verify afterwards with the report query at the bottom of this file.
-- =============================================================================

DO $$
DECLARE
  v_tenant CONSTANT TEXT := 'YESI-FZCO';
  v_wh      CONSTANT TEXT := 'DXB-FC1';
  v_op      CONSTANT TEXT := 'pilot.seed';
  r         JSONB;
  rec       RECORD;
  rec2      RECORD;
BEGIN
  -- ===========================================================================
  -- 1. INBOUND — GRN against the two open pilot purchase orders
  --    (lot LOT-2026-12 = December replenishment; opening stock is LOT-2026-11)
  -- ===========================================================================
  IF NOT EXISTS (
    SELECT 1 FROM public.wms_receipts rc
    JOIN public.wms_warehouses w ON w.id = rc.warehouse_id AND w.code = v_wh
    WHERE rc.po_number = 'PO-2026-1101' AND rc.sku_code = 'A17Black256'
      AND rc.lot_number = 'LOT-2026-12'
  ) THEN
    r := public.wms_receive_inbound_grn(
      p_sku_code       => 'A17Black256',
      p_qty            => 10,
      p_description    => 'Samsung Galaxy A17 8/256GB Black — December replenishment',
      p_po_number      => 'PO-2026-1101',
      p_supplier_name  => 'Samsung Gulf Electronics FZE',
      p_receiving_bin  => 'RECV-DOCK-01',
      p_lot_number     => 'LOT-2026-12',
      p_qc_status      => 'passed',
      p_operator       => v_op,
      p_warehouse_code => v_wh,
      p_tenant_code    => v_tenant,
      p_idempotency_key=> 'seed:grn:po-2026-1101:a17black256:lot-2026-12',
      p_session_token  => NULL
    );
    RAISE NOTICE 'GRN PO-2026-1101 A17Black256 x10 -> %', r;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.wms_receipts rc
    JOIN public.wms_warehouses w ON w.id = rc.warehouse_id AND w.code = v_wh
    WHERE rc.po_number = 'PO-2026-1102' AND rc.sku_code = 'MEQW4 S/M'
      AND rc.lot_number = 'LOT-2026-12'
  ) THEN
    r := public.wms_receive_inbound_grn(
      p_sku_code       => 'MEQW4 S/M',
      p_qty            => 5,
      p_description    => 'Apple Watch Series 11 42mm Space Gray — December replenishment',
      p_po_number      => 'PO-2026-1102',
      p_supplier_name  => 'Apple Authorized FZCO Distribution',
      p_receiving_bin  => 'RECV-DOCK-01',
      p_lot_number     => 'LOT-2026-12',
      p_qc_status      => 'passed',
      p_operator       => v_op,
      p_warehouse_code => v_wh,
      p_tenant_code    => v_tenant,
      p_idempotency_key=> 'seed:grn:po-2026-1102:meqw4:lot-2026-12',
      p_session_token  => NULL
    );
    RAISE NOTICE 'GRN PO-2026-1102 MEQW4 S/M x5 -> %', r;
  END IF;

  -- ===========================================================================
  -- 2. PUTAWAY — complete the A17 receipt into its pick face so the December
  --    lot is sellable; leave the MEQW4 putaway OPEN for the tester to execute.
  -- ===========================================================================
  SELECT t.task_number, t.suggested_location INTO rec
  FROM public.wms_putaway_tasks t
  JOIN public.wms_warehouses w ON w.id = t.warehouse_id AND w.code = v_wh
  WHERE t.sku_code = 'A17Black256' AND t.lot_number = 'LOT-2026-12'
    AND t.status IN ('pending', 'assigned', 'in_progress')
  LIMIT 1;
  IF FOUND THEN
    r := public.wms_complete_putaway_task(
      p_task_number     => rec.task_number,
      p_actual_location => rec.suggested_location,
      p_operator        => v_op,
      p_warehouse_code  => v_wh,
      p_tenant_code     => v_tenant,
      p_idempotency_key => 'seed:putaway:' || rec.task_number,
      p_session_token   => NULL
    );
    RAISE NOTICE 'Putaway % -> %', rec.task_number, r;
  END IF;

  -- ===========================================================================
  -- 3. OUTBOUND — allocate 7 of the 8 pilot orders (FEFO, reserves stock and
  --    opens one scan-verified pick task per line). Order 78954582-0287-1 is
  --    left Pending on purpose so a tester can allocate it interactively.
  -- ===========================================================================
  FOR rec IN
    SELECT unnest(ARRAY[
      '76957616-0129-1', '59501258-0361-1', '44965553-0002-1',
      '0139453138-0035-1', '42721081-0100-3', '56848324-0106-1',
      '62641446-0460-1'
    ]) AS order_number
  LOOP
    IF EXISTS (
      SELECT 1 FROM public.wms_sales_orders o
      JOIN public.wms_warehouses w ON w.id = o.warehouse_id AND w.code = v_wh
      WHERE o.order_number = rec.order_number AND o.status = 'Pending'
    ) THEN
      r := public.wms_allocate_order_fefo(
        p_order_number   => rec.order_number,
        p_operator       => v_op,
        p_warehouse_code => v_wh,
        p_tenant_code    => v_tenant,
        p_session_token  => NULL,
        p_idempotency_key=> 'seed:alloc:' || rec.order_number
      );
      RAISE NOTICE 'Allocate % -> %', rec.order_number, r;
      IF NOT COALESCE((r->>'ok')::boolean, false) THEN
        RAISE NOTICE '  allocation did not complete (stock or state): %', r->>'error';
      END IF;
    END IF;
  END LOOP;

  -- ===========================================================================
  -- 4. PICK helper — scan-verify every open pick task of an order to completion
  --    (warehouse policy require_scan_verify=TRUE, so the real barcode is used).
  -- ===========================================================================
  -- 4a. Two orders walk all the way to the carrier (pick -> pack -> dispatch):
  FOR rec IN
    SELECT o.order_number, o.suggested_box, o.weight_kg, o.carrier_name
    FROM public.wms_sales_orders o
    JOIN public.wms_warehouses w ON w.id = o.warehouse_id AND w.code = v_wh
    WHERE o.order_number IN ('76957616-0129-1', '59501258-0361-1')
      AND o.status IN ('Allocated', 'Picking')
  LOOP
    FOR rec2 IN
      SELECT pt.task_number, pt.sku_code, s.primary_barcode
      FROM public.wms_pick_tasks pt
      JOIN public.wms_skus s ON s.tenant_id = pt.tenant_id AND s.sku_code = pt.sku_code
      WHERE pt.order_number = rec.order_number AND pt.status = 'pending'
    LOOP
      r := public.wms_confirm_pick_task(
        p_task_number    => rec2.task_number,
        p_scanned_code   => COALESCE(NULLIF(rec2.primary_barcode, ''), rec2.sku_code),
        p_picked_qty     => NULL,
        p_operator       => v_op,
        p_warehouse_code => v_wh,
        p_tenant_code    => v_tenant,
        p_idempotency_key=> 'seed:pick:' || rec2.task_number,
        p_session_token  => NULL
      );
      RAISE NOTICE 'Pick % -> %', rec2.task_number, r;
    END LOOP;
  END LOOP;

  FOR rec IN
    SELECT o.order_number, o.suggested_box, o.weight_kg, o.carrier_name
    FROM public.wms_sales_orders o
    JOIN public.wms_warehouses w ON w.id = o.warehouse_id AND w.code = v_wh
    WHERE o.order_number IN ('76957616-0129-1', '59501258-0361-1')
      AND o.status = 'ReadyToShip'
  LOOP
    r := public.wms_confirm_order_packed(
      p_order_number   => rec.order_number,
      p_box_name       => COALESCE(rec.suggested_box, 'PHONE-S'),
      p_weight_kg      => COALESCE(rec.weight_kg, 0.4),
      p_operator       => v_op,
      p_warehouse_code => v_wh,
      p_tenant_code    => v_tenant,
      p_session_token  => NULL
    );
    RAISE NOTICE 'Pack % -> %', rec.order_number, r;
  END LOOP;

  FOR rec IN
    SELECT o.order_number, o.carrier_name, o.tracking_number
    FROM public.wms_sales_orders o
    JOIN public.wms_warehouses w ON w.id = o.warehouse_id AND w.code = v_wh
    WHERE o.order_number IN ('76957616-0129-1', '59501258-0361-1')
      AND o.status = 'Packed'
  LOOP
    r := public.wms_dispatch_order(
      p_order_number         => rec.order_number,
      p_carrier_name         => COALESCE(NULLIF(rec.carrier_name, ''), 'GBS Express'),
      p_tracking_number      => COALESCE(NULLIF(rec.tracking_number, ''),
                                        'GBS-AE' || regexp_replace(rec.order_number, '[^0-9]', '', 'g')),
      p_operator             => v_op,
      p_warehouse_code       => v_wh,
      p_tenant_code          => v_tenant,
      p_session_token        => NULL,
      p_allow_direct_override=> false,
      p_idempotency_key      => 'seed:dispatch:' || rec.order_number
    );
    RAISE NOTICE 'Dispatch % -> %', rec.order_number, r;
  END LOOP;

  -- 4b. One order stops at Packed (tester dispatches it).
  FOR rec IN
    SELECT o.order_number, o.suggested_box, o.weight_kg
    FROM public.wms_sales_orders o
    JOIN public.wms_warehouses w ON w.id = o.warehouse_id AND w.code = v_wh
    WHERE o.order_number = '44965553-0002-1'
      AND o.status IN ('Allocated', 'Picking', 'ReadyToShip')
  LOOP
    FOR rec2 IN
      SELECT pt.task_number, pt.sku_code, s.primary_barcode
      FROM public.wms_pick_tasks pt
      JOIN public.wms_skus s ON s.tenant_id = pt.tenant_id AND s.sku_code = pt.sku_code
      WHERE pt.order_number = rec.order_number AND pt.status = 'pending'
    LOOP
      r := public.wms_confirm_pick_task(
        p_task_number    => rec2.task_number,
        p_scanned_code   => COALESCE(NULLIF(rec2.primary_barcode, ''), rec2.sku_code),
        p_picked_qty     => NULL,
        p_operator       => v_op,
        p_warehouse_code => v_wh,
        p_tenant_code    => v_tenant,
        p_idempotency_key=> 'seed:pick:' || rec2.task_number,
        p_session_token  => NULL
      );
      RAISE NOTICE 'Pick % -> %', rec2.task_number, r;
    END LOOP;
    r := public.wms_confirm_order_packed(
      p_order_number   => rec.order_number,
      p_box_name       => COALESCE(rec.suggested_box, 'WATCH-S'),
      p_weight_kg      => COALESCE(rec.weight_kg, 0.4),
      p_operator       => v_op,
      p_warehouse_code => v_wh,
      p_tenant_code    => v_tenant,
      p_session_token  => NULL
    );
    RAISE NOTICE 'Pack % -> %', rec.order_number, r;
  END LOOP;

  -- 4c. One order stops at ReadyToShip (tester packs + dispatches it).
  FOR rec IN
    SELECT o.order_number
    FROM public.wms_sales_orders o
    JOIN public.wms_warehouses w ON w.id = o.warehouse_id AND w.code = v_wh
    WHERE o.order_number = '0139453138-0035-1'
      AND o.status IN ('Allocated', 'Picking')
  LOOP
    FOR rec2 IN
      SELECT pt.task_number, pt.sku_code, s.primary_barcode
      FROM public.wms_pick_tasks pt
      JOIN public.wms_skus s ON s.tenant_id = pt.tenant_id AND s.sku_code = pt.sku_code
      WHERE pt.order_number = rec.order_number AND pt.status = 'pending'
    LOOP
      r := public.wms_confirm_pick_task(
        p_task_number    => rec2.task_number,
        p_scanned_code   => COALESCE(NULLIF(rec2.primary_barcode, ''), rec2.sku_code),
        p_picked_qty     => NULL,
        p_operator       => v_op,
        p_warehouse_code => v_wh,
        p_tenant_code    => v_tenant,
        p_idempotency_key=> 'seed:pick:' || rec2.task_number,
        p_session_token  => NULL
      );
      RAISE NOTICE 'Pick % -> %', rec2.task_number, r;
    END LOOP;
  END LOOP;

  -- 4d. Three orders stay at Allocated with open pick tasks (tester scans them).
  --     (allocation step 3 already produced those tasks — nothing to do here.)
END;
$$;

-- =============================================================================
-- Verification report — run after the seed; expect:
--   orders      : 2 Shipped, 1 Packed, 1 ReadyToShip, 3 Allocated, 1 Pending
--   pick tasks  : open tasks for the 3 Allocated orders (+ completed ones)
--   putaway     : 1 completed (A17), 1 open (MEQW4) after first run
--   receipts    : 2 rows on lot LOT-2026-12
--   outbox      : ORDER_ALLOCATED / PICK_* / ORDER_PACKED / ORDER_SHIPPED events
--   ledger      : opening_balance, allocation, pick, dispatch movements
-- =============================================================================
SELECT 'orders_by_status' AS report, o.status AS key, count(*)::text AS value
FROM public.wms_sales_orders o
JOIN public.wms_warehouses w ON w.id = o.warehouse_id AND w.code = 'DXB-FC1'
GROUP BY o.status
UNION ALL
SELECT 'pick_tasks', pt.status, count(*)::text
FROM public.wms_pick_tasks pt
JOIN public.wms_warehouses w ON w.id = pt.warehouse_id AND w.code = 'DXB-FC1'
GROUP BY pt.status
UNION ALL
SELECT 'putaway_tasks', t.status, count(*)::text
FROM public.wms_putaway_tasks t
JOIN public.wms_warehouses w ON w.id = t.warehouse_id AND w.code = 'DXB-FC1'
GROUP BY t.status
UNION ALL
SELECT 'receipts_lot_2026_12', rc.lot_number, count(*)::text
FROM public.wms_receipts rc
JOIN public.wms_warehouses w ON w.id = rc.warehouse_id AND w.code = 'DXB-FC1'
WHERE rc.lot_number = 'LOT-2026-12'
GROUP BY rc.lot_number
UNION ALL
SELECT 'outbox', e.event_type, count(*)::text
FROM public.wms_event_outbox e
JOIN public.wms_warehouses w ON w.id = e.warehouse_id AND w.code = 'DXB-FC1'
GROUP BY e.event_type
UNION ALL
SELECT 'ledger', l.transaction_type, count(*)::text
FROM public.wms_inventory_ledger l
JOIN public.wms_warehouses w ON w.id = l.warehouse_id AND w.code = 'DXB-FC1'
GROUP BY l.transaction_type
ORDER BY 1, 2;
