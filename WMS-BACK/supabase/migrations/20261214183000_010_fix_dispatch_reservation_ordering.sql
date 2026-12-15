-- =============================================================================
-- 010 — Fix: wms_dispatch_order orders wms_reservations by a column that does
--        not exist (schema/RPC drift introduced by 008).
--
-- wms_reservations (002) timestamps rows with `reserved_at`; 008's dispatch
-- loop did `ORDER BY created_at`, so EVERY carrier dispatch raised
--   ERROR: 42703: column "created_at" does not exist
-- (surfaces the first time an order is dispatched, in the app or via seed).
--
-- Fix: order by `reserved_at` (same FIFO consume order, correct column).
-- Applies to a database where 008 was already applied; fresh databases get
-- the corrected body from this migration after 008.
-- =============================================================================
CREATE OR REPLACE FUNCTION public.wms_dispatch_order(
  p_order_number TEXT,
  p_carrier_name TEXT DEFAULT 'GBS Express',
  p_tracking_number TEXT DEFAULT NULL,
  p_operator TEXT DEFAULT 'Operator',
  p_warehouse_code TEXT DEFAULT NULL,
  p_tenant_code TEXT DEFAULT 'YESI-FZCO',
  p_session_token TEXT DEFAULT NULL,
  p_allow_direct_override BOOLEAN DEFAULT FALSE,
  p_idempotency_key TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions'
AS $$
DECLARE
  v_ctx RECORD;
  v_order RECORD;
  v_res RECORD;
  v_bal RECORD;
  v_line JSONB;
  v_line_sku TEXT;
  v_line_qty INTEGER;
  v_ship_num TEXT;
  v_tracking TEXT;
  v_shipped_units INTEGER := 0;
BEGIN
  SELECT * INTO v_ctx FROM public.wms_assert_context(
    p_tenant_code, p_warehouse_code, p_session_token, ARRAY['admin', 'supervisor', 'operator']
  );

  SELECT * INTO v_order
  FROM public.wms_sales_orders
  WHERE warehouse_id = v_ctx.warehouse_id AND order_number = TRIM(p_order_number)
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ORDER_NOT_FOUND', 'error', 'Order not found in warehouse ' || p_warehouse_code || ': ' || p_order_number);
  END IF;

  IF v_order.status = 'Shipped' THEN
    RETURN jsonb_build_object('ok', true, 'deduplicated', true, 'already_shipped', true,
                              'order_number', p_order_number, 'tracking_number', v_order.tracking_number);
  END IF;

  IF NOT p_allow_direct_override AND v_order.status NOT IN ('Packed', 'ReadyToShip', 'Allocated', 'Picking') THEN
    RETURN jsonb_build_object('ok', false, 'code', 'LIFECYCLE_VIOLATION',
      'error', 'LIFECYCLE_VIOLATION: Order ' || p_order_number || ' must be Packed/ReadyToShip before Carrier Dispatch (current: ' || v_order.status || ')');
  END IF;

  v_tracking := COALESCE(NULLIF(TRIM(p_tracking_number), ''), v_order.tracking_number, p_order_number);
  v_ship_num := 'SHP-' || TO_CHAR(NOW(), 'YYYYMMDD') || '-' || SUBSTRING(REPLACE(gen_random_uuid()::text, '-', ''), 1, 6);

  -- 1) Consume the exact reserved bin/lot rows (multi-bin / multi-lot accurate)
  FOR v_res IN
    SELECT * FROM public.wms_reservations
    WHERE warehouse_id = v_ctx.warehouse_id
      AND order_number = p_order_number
      AND status IN ('reserved', 'allocated', 'picked')
    ORDER BY reserved_at
    FOR UPDATE
  LOOP
    SELECT * INTO v_bal
    FROM public.wms_inventory_balances
    WHERE warehouse_id = v_ctx.warehouse_id
      AND sku_code = v_res.sku_code
      AND location_code = COALESCE(v_res.location_code, 'PHONE-A-01')
      AND lot_number = COALESCE(v_res.lot_number, 'DEFAULT')
      AND stock_status = 'AVAILABLE'
    LIMIT 1
    FOR UPDATE;

    IF NOT FOUND OR v_bal.on_hand_qty < v_res.quantity THEN
      RETURN jsonb_build_object('ok', false, 'code', 'INSUFFICIENT_STOCK',
        'error', 'INSUFFICIENT_STOCK: cannot dispatch ' || p_order_number || '; ' || v_res.sku_code ||
                 ' bin ' || COALESCE(v_res.location_code, '?') || ' lot ' || COALESCE(v_res.lot_number, '?') || ' is short');
    END IF;

    UPDATE public.wms_inventory_balances
    SET on_hand_qty = on_hand_qty - v_res.quantity,
        reserved_qty = GREATEST(0, reserved_qty - v_res.quantity),
        version = version + 1,
        updated_at = NOW()
    WHERE id = v_bal.id;

    INSERT INTO public.wms_inventory_ledger (
      tenant_id, warehouse_id, sku_id, sku_code, transaction_type, qty_delta,
      balance_before, balance_after, from_location_code, lot_number,
      reference_type, reference_id, idempotency_key, operator_name, note
    ) VALUES (
      v_ctx.tenant_id, v_ctx.warehouse_id, v_bal.sku_id, v_res.sku_code, 'outbound', -v_res.quantity,
      v_bal.on_hand_qty, v_bal.on_hand_qty - v_res.quantity, v_bal.location_code, v_bal.lot_number,
      'SHIPMENT', v_ship_num,
      COALESCE(p_idempotency_key, 'ship') || ':' || p_order_number || ':' || v_res.id,
      p_operator, 'Dispatched ' || v_res.quantity || 'x ' || v_res.sku_code || ' for order ' || p_order_number
    ) ON CONFLICT (idempotency_key) DO NOTHING;

    UPDATE public.wms_reservations SET status = 'picked' WHERE id = v_res.id;
    v_shipped_units := v_shipped_units + v_res.quantity;
  END LOOP;

  -- 2) Legacy fallback: orders dispatched without reservations deduct FEFO stock directly
  IF v_shipped_units = 0 AND jsonb_typeof(v_order.lines) = 'array' THEN
    FOR v_line IN SELECT * FROM jsonb_array_elements(v_order.lines)
    LOOP
      v_line_sku := TRIM(COALESCE(v_line->>'sku', v_line->>'sku_code', v_line->>'product', ''));
      v_line_qty := GREATEST(1, COALESCE((v_line->>'qty')::integer, (v_line->>'quantity')::integer, 1));
      IF v_line_sku = '' THEN CONTINUE; END IF;

      WHILE v_line_qty > 0 LOOP
        SELECT * INTO v_bal
        FROM public.wms_inventory_balances
        WHERE warehouse_id = v_ctx.warehouse_id AND sku_code = v_line_sku
          AND stock_status = 'AVAILABLE' AND on_hand_qty > 0
        ORDER BY expiry_date ASC NULLS LAST, on_hand_qty DESC
        LIMIT 1
        FOR UPDATE;

        IF NOT FOUND THEN
          RETURN jsonb_build_object('ok', false, 'code', 'INSUFFICIENT_STOCK',
            'error', 'INSUFFICIENT_STOCK: Cannot dispatch ' || p_order_number || '; SKU ' || v_line_sku || ' has 0 on-hand');
        END IF;

        DECLARE
          v_take INTEGER := LEAST(v_line_qty, v_bal.on_hand_qty - v_bal.reserved_qty);
        BEGIN
          IF v_take <= 0 THEN
            RETURN jsonb_build_object('ok', false, 'code', 'INSUFFICIENT_STOCK',
              'error', 'INSUFFICIENT_STOCK: ' || v_line_sku || ' is fully reserved');
          END IF;

          UPDATE public.wms_inventory_balances
          SET on_hand_qty = on_hand_qty - v_take,
              reserved_qty = GREATEST(0, reserved_qty - v_take),
              version = version + 1,
              updated_at = NOW()
          WHERE id = v_bal.id;

          INSERT INTO public.wms_inventory_ledger (
            tenant_id, warehouse_id, sku_id, sku_code, transaction_type, qty_delta,
            balance_before, balance_after, from_location_code, lot_number,
            reference_type, reference_id, idempotency_key, operator_name, note
          ) VALUES (
            v_ctx.tenant_id, v_ctx.warehouse_id, v_bal.sku_id, v_line_sku, 'outbound', -v_take,
            v_bal.on_hand_qty, v_bal.on_hand_qty - v_take, v_bal.location_code, v_bal.lot_number,
            'SHIPMENT', v_ship_num,
            COALESCE(p_idempotency_key, 'ship') || ':' || p_order_number || ':' || v_bal.id,
            p_operator, 'Dispatched order ' || p_order_number
          ) ON CONFLICT (idempotency_key) DO NOTHING;

          v_shipped_units := v_shipped_units + v_take;
          v_line_qty := v_line_qty - v_take;
        END;
      END LOOP;
    END LOOP;
  END IF;

  UPDATE public.wms_pick_tasks
  SET status = 'completed', picked_qty = required_qty, completed_at = COALESCE(completed_at, NOW())
  WHERE warehouse_id = v_ctx.warehouse_id AND order_number = p_order_number AND status NOT IN ('completed', 'cancelled');

  UPDATE public.wms_sales_orders
  SET status = 'Shipped', carrier_name = p_carrier_name, tracking_number = v_tracking,
      shipped_at = NOW(), updated_at = NOW()
  WHERE id = v_order.id;

  INSERT INTO public.wms_shipments (
    tenant_id, warehouse_id, shipment_number, order_id, order_number, carrier_name,
    service_level, tracking_number, status, dispatched_at, operator_name
  ) VALUES (
    v_ctx.tenant_id, v_ctx.warehouse_id, v_ship_num, v_order.id, p_order_number, p_carrier_name,
    COALESCE(v_order.service_level, 'Ozon Global'), v_tracking, 'dispatched', NOW(), p_operator
  );

  INSERT INTO public.wms_event_outbox (
    tenant_id, warehouse_id, aggregate_type, aggregate_id, event_type, idempotency_key, payload
  ) VALUES (
    v_ctx.tenant_id, v_ctx.warehouse_id, 'order', p_order_number, 'ORDER_SHIPPED',
    COALESCE(p_idempotency_key, 'ship:' || p_order_number),
    jsonb_build_object('order_number', p_order_number, 'shipment_number', v_ship_num,
                       'tracking_number', v_tracking, 'carrier', p_carrier_name, 'units', v_shipped_units)
  ) ON CONFLICT (idempotency_key) DO NOTHING;

  INSERT INTO public.wms_audit_logs (tenant_id, warehouse_id, actor_user_id, operator_name, action, entity_type, entity_id, details)
  VALUES (v_ctx.tenant_id, v_ctx.warehouse_id, v_ctx.user_id, p_operator, 'ORDER_DISPATCHED', 'wms_shipments', v_ship_num,
          'Shipped ' || p_order_number || ' (' || v_shipped_units || ' units) via ' || p_carrier_name);

  RETURN jsonb_build_object('ok', true, 'shipment_number', v_ship_num, 'tracking_number', v_tracking,
                            'order_number', p_order_number, 'units', v_shipped_units, 'status', 'Shipped');
END;
$$;
