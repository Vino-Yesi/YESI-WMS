-- ---------------------------------------------------------------------------
-- 011 — Telegram-only sign-in: credential rotation that an OTP session can
--        actually complete
--
-- Two defects in the rotation path surfaced once sign-in became Telegram-only
-- (v3.3), where the operator proves identity with a one-time code instead of a
-- password:
--
--  1. `wms_rotate_operator_password` validates its context through
--     `wms_assert_context(p_tenant_code, NULL, …)`, and `wms_assert_context`
--     unconditionally raised `WAREHOUSE_REQUIRED` for a NULL warehouse. Every
--     cloud rotation therefore failed with "Explicit warehouse_code is
--     required" before touching a row — the rotation screen could never be
--     completed. Rotation is a tenant-wide credential operation, not a
--     warehouse-scoped posting, so a NULL warehouse must be legal *for this
--     caller only*: `wms_assert_context` now accepts it and skips the
--     warehouse scope check, while every operational RPC keeps passing an
--     explicit warehouse and is unaffected (they are the only other callers).
--
--  2. `wms_rotate_operator_password` demands the CURRENT password for a
--     self-service rotation. A Telegram OTP sign-in never had one, so the new
--     `wms_rotate_password_after_otp` exists for that case. It is authorised
--     by possession of a valid, unexpired server session token — a token is
--     minted only after password verification or after Telegram itself
--     confirmed the code (`wms_complete_phone_gateway`) — and it only works
--     while the account is still flagged `must_change_password`, so it cannot
--     be reused as a general password-set primitive.
--
-- Both functions are `SECURITY DEFINER`, keep the `FOR UPDATE` row lock, and
-- write an immutable audit row. Migration is additive: until it is applied the
-- client simply falls back to rotating the local credential.
-- ---------------------------------------------------------------------------

-- 1. Tenant-scoped contexts (credential rotation) may omit the warehouse.
CREATE OR REPLACE FUNCTION public.wms_assert_context(
  p_tenant_code TEXT,
  p_warehouse_code TEXT,
  p_session_token TEXT DEFAULT NULL,
  p_required_roles TEXT[] DEFAULT NULL
)
RETURNS TABLE(tenant_id UUID, warehouse_id UUID, user_id UUID, username TEXT, user_role TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'extensions'
AS $$
DECLARE
  v_tenant RECORD;
  v_wh RECORD;
  v_sess RECORD;
  v_wh_code TEXT := NULLIF(TRIM(COALESCE(p_warehouse_code, '')), '');
  v_wh_id UUID := NULL;
BEGIN
  IF p_tenant_code IS NULL OR TRIM(p_tenant_code) = '' THEN
    RAISE EXCEPTION 'TENANT_REQUIRED: Explicit tenant_code is required';
  END IF;

  SELECT id, code, status INTO v_tenant
  FROM public.wms_tenants
  WHERE code = TRIM(p_tenant_code) AND status = 'active'
  LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TENANT_INVALID: Tenant % not found or inactive', p_tenant_code;
  END IF;

  -- The multi-site invariant is unchanged: every operational RPC passes an
  -- explicit warehouse and is validated (and role/scope checked) exactly as
  -- before. Only a NULL warehouse — credential rotation, which is tenant-wide —
  -- skips the warehouse branch and returns a NULL warehouse_id.
  IF v_wh_code IS NOT NULL THEN
    SELECT id, code, status INTO v_wh
    FROM public.wms_warehouses
    WHERE wms_warehouses.tenant_id = v_tenant.id
      AND code = v_wh_code
      AND status = 'active'
    LIMIT 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'WAREHOUSE_INVALID: Warehouse % does not belong to tenant % or is inactive', v_wh_code, p_tenant_code;
    END IF;
    v_wh_id := v_wh.id;
  END IF;

  -- If a server session token is supplied, strictly verify signature, expiry,
  -- revocation, warehouse scope & role.
  IF p_session_token IS NOT NULL AND TRIM(p_session_token) <> '' THEN
    SELECT
      s.id AS session_id,
      u.id AS uid,
      u.username AS uname,
      u.role AS urole,
      u.is_active,
      u.allowed_warehouses
    INTO v_sess
    FROM public.wms_user_sessions s
    JOIN public.wms_users u ON u.id = s.user_id
    WHERE s.token_hash = encode(digest(TRIM(p_session_token), 'sha256'), 'hex')
      AND s.tenant_id = v_tenant.id
      AND s.revoked_at IS NULL
      AND s.expires_at > NOW()
    LIMIT 1;

    IF NOT FOUND OR NOT v_sess.is_active THEN
      RAISE EXCEPTION 'SESSION_INVALID: Session expired, revoked, or inactive';
    END IF;

    IF v_wh_code IS NOT NULL
       AND v_sess.urole <> 'admin'
       AND NOT (v_wh_code = ANY(v_sess.allowed_warehouses)) THEN
      RAISE EXCEPTION 'WAREHOUSE_FORBIDDEN: Operator % is not scoped to warehouse %', v_sess.uname, v_wh_code;
    END IF;

    IF p_required_roles IS NOT NULL AND NOT (v_sess.urole = ANY(p_required_roles)) THEN
      RAISE EXCEPTION 'PERMISSION_DENIED: Role % cannot execute this operation', v_sess.urole;
    END IF;

    UPDATE public.wms_user_sessions SET last_seen_at = NOW() WHERE id = v_sess.session_id;
    RETURN QUERY SELECT v_tenant.id, v_wh_id, v_sess.uid, v_sess.uname, v_sess.urole;
    RETURN;
  END IF;

  RETURN QUERY SELECT v_tenant.id, v_wh_id, NULL::UUID, 'edge-sync'::TEXT, 'system'::TEXT;
END;
$$;

-- 2. OTP-backed rotation for an operator who signed in with a Telegram code.
CREATE OR REPLACE FUNCTION public.wms_rotate_password_after_otp(
  p_tenant_code TEXT,
  p_session_token TEXT,
  p_new_password TEXT,
  p_device_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'public', 'extensions'
AS $$
DECLARE
  v_ctx RECORD;
  v_target RECORD;
  v_strength JSONB;
  v_revoked INTEGER := 0;
BEGIN
  IF p_session_token IS NULL OR TRIM(p_session_token) = '' THEN
    RETURN jsonb_build_object(
      'ok', false, 'code', 'AUTH_REQUIRED',
      'error', 'A verified Telegram session is required to rotate this credential'
    );
  END IF;

  SELECT * INTO v_ctx
  FROM public.wms_assert_context(p_tenant_code, NULL, p_session_token, NULL);

  -- A NULL user_id means the context fell through to the unauthenticated
  -- 'edge-sync' identity: it must never be able to rewrite a credential.
  IF v_ctx.user_id IS NULL THEN
    RETURN jsonb_build_object(
      'ok', false, 'code', 'SESSION_REQUIRED',
      'error', 'Session expired or invalid — request a new Telegram code and sign in again'
    );
  END IF;

  SELECT id, tenant_id, username, is_active, must_change_password
  INTO v_target
  FROM public.wms_users
  WHERE tenant_id = v_ctx.tenant_id AND id = v_ctx.user_id
  FOR UPDATE;

  IF NOT FOUND OR NOT v_target.is_active THEN
    RETURN jsonb_build_object('ok', false, 'code', 'ACCOUNT_INACTIVE', 'error', 'Operator account not found or inactive');
  END IF;

  -- Deliberately narrow: this RPC only exists to clear a flagged credential,
  -- so it refuses once the flag is gone instead of staying available as a
  -- password-set primitive for a stolen session token.
  IF NOT COALESCE(v_target.must_change_password, FALSE) THEN
    RETURN jsonb_build_object(
      'ok', false, 'code', 'ROTATION_NOT_REQUIRED',
      'error', 'This credential is not flagged for rotation'
    );
  END IF;

  SELECT * INTO v_strength
  FROM public.wms_validate_password_strength(p_new_password, v_target.username);
  IF NOT COALESCE((v_strength->>'ok')::boolean, FALSE) THEN
    RETURN jsonb_build_object('ok', false, 'code', v_strength->>'code', 'error', v_strength->>'error');
  END IF;

  UPDATE public.wms_users
  SET password_hash = crypt(p_new_password, gen_salt('bf', 12)),
      must_change_password = FALSE,
      password_changed_at = NOW(),
      failed_login_attempts = 0,
      locked_until = NULL,
      updated_at = NOW()
  WHERE id = v_target.id;

  UPDATE public.wms_user_sessions
  SET revoked_at = NOW()
  WHERE user_id = v_target.id
    AND revoked_at IS NULL
    AND (p_device_id IS NULL OR device_id IS DISTINCT FROM p_device_id);
  GET DIAGNOSTICS v_revoked = ROW_COUNT;

  INSERT INTO public.wms_audit_logs
    (tenant_id, warehouse_id, actor_user_id, operator_name, action, entity_type, entity_id, device_id, details)
  VALUES
    (v_ctx.tenant_id, NULL, v_target.id, v_target.username, 'PASSWORD_ROTATED_OTP',
     'wms_users', v_target.id::text, p_device_id,
     'OTP-backed rotation after Telegram sign-in; revoked ' || v_revoked || ' other session(s)');

  RETURN jsonb_build_object(
    'ok', true,
    'username', v_target.username,
    'revoked_sessions', v_revoked,
    'must_change_password', false
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.wms_rotate_password_after_otp(TEXT, TEXT, TEXT, TEXT) TO anon, authenticated;
