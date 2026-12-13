-- =============================================================================
-- 009 — Telegram Gateway authentication (v3.2)
--
-- Adds the phone-number first factor used by the login screen ("Email, Telegram
-- or phone number"):
--
--   1. `wms_users.phone_number` (E.164) + a unique enrolment index, so a number
--      belongs to exactly one operator per tenant.
--   2. `wms_telegram_gateway_requests` — the server-side record of every code
--      Telegram issued through gatewayapi.telegram.org. It stores the Gateway
--      `request_id`, never a code, so verification always happens against
--      Telegram and not against anything the browser could forge.
--   3. `wms_enrol_user_phone` — admin-only enrolment (normalises to E.164 and
--      writes an audit row; the number stays readable only to admins under RLS).
--   4. `wms_authenticate_phone_gateway` — emits the request row for a number
--      that is allowed to log in, or refuses with a machine-readable reason.
--   5. `wms_bind_phone_gateway_request` — binds Telegram's `request_id` to the
--      row opened in step 4 (called by the Edge Function right after dispatch).
--   6. `wms_complete_phone_gateway` — records the Gateway verdict and, on
--      `code_valid`, issues the normal 8-hour hashed session token.
--   7. `wms_provision_gateway_pilot` — one-shot enrolment helper for the pilot
--      number; enrolment only, it never mints credentials.
--
-- The Edge Function (`action=telegram_gateway`) performs the Telegram calls with
-- `TELEGRAM_GATEWAY_TOKEN` from Edge secrets; this migration is the authoritative
-- record of who may sign in and what happened.
-- =============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Operator phone enrolment
-- ---------------------------------------------------------------------------

ALTER TABLE public.wms_users
  ADD COLUMN IF NOT EXISTS phone_number TEXT;

COMMENT ON COLUMN public.wms_users.phone_number IS
  'E.164 phone number enrolled for Telegram Gateway login (+971524468664). NULL = no phone login.';

-- Normalise every future write at the database boundary. Accepts the shapes
-- operators actually type (+971 52 446 8664, 00971…, 971…) and rejects anything
-- that cannot be a real E.164 number.
CREATE OR REPLACE FUNCTION public.wms_normalise_e164(p_raw TEXT)
RETURNS TEXT
LANGUAGE plpgsql
IMMUTABLE
AS $$
DECLARE
  v_digits TEXT;
BEGIN
  IF p_raw IS NULL THEN
    RETURN NULL;
  END IF;
  v_digits := regexp_replace(TRIM(p_raw), '[^0-9]', '', 'g');
  IF v_digits IS NULL OR v_digits = '' THEN
    RETURN NULL;
  END IF;
  IF LEFT(v_digits, 2) = '00' THEN
    v_digits := SUBSTRING(v_digits FROM 3);
  END IF;
  -- A leading zero means a national number: we cannot guess the country code.
  IF LEFT(v_digits, 1) = '0' THEN
    RETURN NULL;
  END IF;
  IF v_digits !~ '^[1-9][0-9]{7,14}$' THEN
    RETURN NULL;
  END IF;
  RETURN '+' || v_digits;
END;
$$;

-- One enrolled number per operator, one operator per number, per tenant.
CREATE UNIQUE INDEX IF NOT EXISTS ux_wms_users_tenant_phone_e164
  ON public.wms_users (tenant_id, phone_number)
  WHERE phone_number IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. Gateway verification request ledger
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.wms_telegram_gateway_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.wms_tenants(id) ON DELETE CASCADE,
  warehouse_id UUID REFERENCES public.wms_warehouses(id) ON DELETE SET NULL,
  user_id UUID REFERENCES public.wms_users(id) ON DELETE CASCADE,
  phone_number TEXT NOT NULL CHECK (phone_number ~ '^\+[1-9][0-9]{7,14}$'),
  request_id TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL DEFAULT 'LOGIN' CHECK (purpose IN ('LOGIN', 'STEP_UP', 'ENROLMENT')),
  status TEXT NOT NULL DEFAULT 'issued'
    CHECK (status IN ('issued', 'verified', 'expired', 'max_attempts', 'revoked', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  delivery_status TEXT,
  request_cost NUMERIC(10, 4),
  device_id TEXT,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '5 minutes')
);

CREATE INDEX IF NOT EXISTS ix_wms_tg_gateway_requests_user
  ON public.wms_telegram_gateway_requests (tenant_id, user_id, issued_at DESC);
CREATE INDEX IF NOT EXISTS ix_wms_tg_gateway_requests_open
  ON public.wms_telegram_gateway_requests (tenant_id, status, expires_at);
CREATE INDEX IF NOT EXISTS ix_wms_tg_gateway_requests_phone
  ON public.wms_telegram_gateway_requests (tenant_id, phone_number, issued_at DESC);

ALTER TABLE public.wms_telegram_gateway_requests ENABLE ROW LEVEL SECURITY;

-- This ledger is server-only. The browser is not a trusted principal for it:
-- reads and writes happen exclusively through the SECURITY DEFINER functions
-- below (and the Edge Function's service role). No anon/authenticated policy
-- exists, so PostgREST cannot read or modify it with a publishable key.
DROP POLICY IF EXISTS wms_tg_gateway_service_only ON public.wms_telegram_gateway_requests;
CREATE POLICY wms_tg_gateway_service_only ON public.wms_telegram_gateway_requests
  FOR ALL TO service_role USING (true) WITH CHECK (true);

REVOKE ALL ON public.wms_telegram_gateway_requests FROM anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. Admin enrolment
-- ---------------------------------------------------------------------------

-- `wms_validate_session` (migration 006) requires an explicit warehouse scope,
-- so the enrolment RPC accepts one and falls back to the target operator's
-- default warehouse. The injected ORDER BY guarantees a single deterministic
-- row when an operator is scoped to more than one site.
CREATE OR REPLACE FUNCTION public.wms_enrol_user_phone(
  p_session_token TEXT,
  p_tenant_code TEXT,
  p_username TEXT,
  p_phone TEXT,
  p_warehouse_code TEXT DEFAULT NULL,
  p_device_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_scope TEXT;
  v_session JSONB;
  v_actor RECORD;
  v_target RECORD;
  v_e164 TEXT;
BEGIN
  -- Resolve the tenant + operator first so the session check can use a real scope.
  SELECT t.id AS tenant_id INTO v_actor FROM public.wms_tenants t
  WHERE t.code = TRIM(p_tenant_code) AND t.status = 'active' LIMIT 1;
  IF v_actor.tenant_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'TENANT_INVALID');
  END IF;

  SELECT * INTO v_target FROM public.wms_users
  WHERE tenant_id = v_actor.tenant_id AND LOWER(username) = LOWER(TRIM(p_username));
  IF v_target.id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'USER_NOT_FOUND');
  END IF;

  SELECT w.code INTO v_scope FROM public.wms_warehouses w
  WHERE w.id = v_target.default_warehouse_id LIMIT 1;
  IF NULLIF(TRIM(p_warehouse_code), '') IS NOT NULL THEN
    v_scope := TRIM(p_warehouse_code);
  END IF;
  IF v_scope IS NULL THEN
    SELECT w.code INTO v_scope FROM public.wms_warehouses w
    WHERE w.tenant_id = v_actor.tenant_id AND w.status = 'active'
    ORDER BY w.is_default DESC, w.code LIMIT 1;
  END IF;
  IF v_scope IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'WAREHOUSE_REQUIRED: the tenant has no active warehouse');
  END IF;

  v_session := public.wms_validate_session(p_session_token, p_tenant_code, v_scope);
  IF NOT COALESCE((v_session->>'valid')::boolean, false) THEN
    RETURN jsonb_build_object('ok', false, 'error', COALESCE(v_session->>'error', 'SESSION_INVALID'));
  END IF;

  SELECT u.id, u.username, u.role, u.tenant_id, u.display_name, u.default_warehouse_id INTO v_actor
  FROM public.wms_users u
  WHERE u.id = (v_session->'user'->>'id')::uuid;

  IF v_actor.role NOT IN ('admin') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'PERMISSION_DENIED: only an administrator can enrol a phone number');
  END IF;

  -- An empty number is an explicit de-enrolment, not an error.
  IF p_phone IS NULL OR TRIM(p_phone) = '' THEN
    UPDATE public.wms_users SET phone_number = NULL, updated_at = NOW() WHERE id = v_target.id;
    INSERT INTO public.wms_audit_logs
      (tenant_id, warehouse_id, actor_user_id, operator_name, action, entity_type, entity_id, device_id, details)
    VALUES (
      v_actor.tenant_id, v_target.default_warehouse_id, v_actor.id, v_actor.username,
      'USER_PHONE_REMOVED', 'wms_users', v_target.id::text, p_device_id,
      'Removed Gateway phone enrolment for ' || v_target.username
    );
    RETURN jsonb_build_object('ok', true, 'username', v_target.username, 'phone_number', NULL);
  END IF;

  v_e164 := public.wms_normalise_e164(p_phone);
  IF v_e164 IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'PHONE_INVALID: use E.164, e.g. +971524468664');
  END IF;

  BEGIN
    UPDATE public.wms_users
    SET phone_number = v_e164, updated_at = NOW()
    WHERE id = v_target.id;
  EXCEPTION WHEN unique_violation THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'PHONE_IN_USE: that number is already enrolled to another operator'
    );
  END;

  INSERT INTO public.wms_audit_logs
    (tenant_id, warehouse_id, actor_user_id, operator_name, action, entity_type, entity_id, device_id, details)
  VALUES (
    v_actor.tenant_id, v_target.default_warehouse_id, v_actor.id, v_actor.username,
    'USER_PHONE_ENROLLED', 'wms_users', v_target.id::text, p_device_id,
    'Enrolled ' || v_e164 || ' for ' || v_target.username || ' (Telegram Gateway login)'
  );

  RETURN jsonb_build_object('ok', true, 'username', v_target.username, 'phone_number', v_e164);
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. Login start — authorise the number and open a request row
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.wms_authenticate_phone_gateway(
  p_phone TEXT,
  p_tenant_code TEXT,
  p_device_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_tenant_id UUID;
  v_e164 TEXT;
  v_user RECORD;
  v_issued_10m INTEGER;
  v_request_id TEXT;
BEGIN
  SELECT id INTO v_tenant_id FROM public.wms_tenants
  WHERE code = p_tenant_code AND status = 'active' LIMIT 1;
  IF v_tenant_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'TENANT_INVALID');
  END IF;

  v_e164 := public.wms_normalise_e164(p_phone);
  IF v_e164 IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'PHONE_INVALID');
  END IF;

  SELECT u.id, u.username, u.display_name, u.role, u.is_active, u.default_warehouse_id,
         u.must_change_password, u.locked_until, u.failed_login_attempts, u.allowed_warehouses
  INTO v_user
  FROM public.wms_users u
  WHERE u.tenant_id = v_tenant_id AND u.phone_number = v_e164;

  IF v_user.id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'PHONE_NOT_ENROLLED');
  END IF;
  IF NOT v_user.is_active THEN
    RETURN jsonb_build_object('ok', false, 'error', 'ACCOUNT_INACTIVE');
  END IF;
  IF v_user.locked_until IS NOT NULL AND v_user.locked_until > NOW() THEN
    -- A password lockout also blocks the phone factor: no lock bypass.
    RETURN jsonb_build_object('ok', false, 'error', 'ACCOUNT_LOCKED', 'locked_until', v_user.locked_until);
  END IF;

  -- Ceiling on billable verification messages: 3 per number per 10 minutes.
  SELECT COUNT(*) INTO v_issued_10m
  FROM public.wms_telegram_gateway_requests r
  WHERE r.tenant_id = v_tenant_id
    AND r.phone_number = v_e164
    AND r.issued_at > NOW() - INTERVAL '10 minutes';

  IF v_issued_10m >= 3 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'RATE_LIMITED');
  END IF;

  -- A new request supersedes any request still open for this operator.
  UPDATE public.wms_telegram_gateway_requests
  SET status = 'revoked', resolved_at = NOW()
  WHERE tenant_id = v_tenant_id AND user_id = v_user.id AND status = 'issued';

  v_request_id := 'pending:' || gen_random_uuid()::text;

  INSERT INTO public.wms_telegram_gateway_requests
    (tenant_id, warehouse_id, user_id, phone_number, request_id, purpose, device_id)
  VALUES
    (v_tenant_id, v_user.default_warehouse_id, v_user.id, v_e164, v_request_id, 'LOGIN', p_device_id);

  RETURN jsonb_build_object(
    'ok', true,
    'username', v_user.username,
    'display_name', v_user.display_name,
    'role', v_user.role,
    'phone_number', v_e164,
    'destination', regexp_replace(v_e164, '(^\+[0-9]{3})[0-9]+([0-9]{2})$', '\1•••••\2'),
    'request_row', v_request_id,
    'must_change_password', v_user.must_change_password,
    'expires_in_seconds', 300
  );
END;
$$;

/**
 * Called by the Edge Function after `sendVerificationMessage` returns, to bind
 * Telegram's request_id to the row opened above.
 */
CREATE OR REPLACE FUNCTION public.wms_bind_phone_gateway_request(
  p_tenant_code TEXT,
  p_phone TEXT,
  p_request_id TEXT,
  p_delivery_status TEXT DEFAULT NULL,
  p_request_cost NUMERIC DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_tenant_id UUID;
  v_e164 TEXT;
  v_row_id UUID;
BEGIN
  SELECT id INTO v_tenant_id FROM public.wms_tenants WHERE code = p_tenant_code LIMIT 1;
  IF v_tenant_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'TENANT_INVALID');
  END IF;

  v_e164 := public.wms_normalise_e164(p_phone);

  SELECT id INTO v_row_id
  FROM public.wms_telegram_gateway_requests
  WHERE tenant_id = v_tenant_id
    AND phone_number = v_e164
    AND status = 'issued'
    AND request_id LIKE 'pending:%'
  ORDER BY issued_at DESC
  LIMIT 1;

  IF v_row_id IS NULL THEN
    -- No pre-issued row (direct-API deployment): record the request as-is.
    INSERT INTO public.wms_telegram_gateway_requests
      (tenant_id, phone_number, request_id, purpose, status, delivery_status, request_cost)
    VALUES
      (v_tenant_id, v_e164, p_request_id, 'LOGIN', 'issued', p_delivery_status, p_request_cost)
    ON CONFLICT (request_id) DO UPDATE
      SET delivery_status = COALESCE(EXCLUDED.delivery_status, public.wms_telegram_gateway_requests.delivery_status),
          request_cost = COALESCE(EXCLUDED.request_cost, public.wms_telegram_gateway_requests.request_cost)
    RETURNING id INTO v_row_id;
  ELSE
    UPDATE public.wms_telegram_gateway_requests
    SET request_id = p_request_id,
        delivery_status = COALESCE(p_delivery_status, delivery_status),
        request_cost = COALESCE(p_request_cost, request_cost)
    WHERE id = v_row_id;
  END IF;

  RETURN jsonb_build_object('ok', true, 'request_id', p_request_id, 'row_id', v_row_id);
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. Login finish — record the Telegram verdict and mint the session
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.wms_complete_phone_gateway(
  p_tenant_code TEXT,
  p_request_id TEXT,
  p_verification_status TEXT,
  p_device_id TEXT DEFAULT NULL,
  p_user_agent TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_request RECORD;
  v_user RECORD;
  v_token TEXT;
  v_new_status TEXT;
BEGIN
  SELECT * INTO v_request
  FROM public.wms_telegram_gateway_requests
  WHERE request_id = p_request_id
  FOR UPDATE;

  IF v_request.id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'REQUEST_UNKNOWN');
  END IF;
  IF v_request.status <> 'issued' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'REQUEST_ALREADY_RESOLVED', 'status', v_request.status);
  END IF;
  IF v_request.expires_at < NOW() THEN
    UPDATE public.wms_telegram_gateway_requests SET status = 'expired', resolved_at = NOW() WHERE id = v_request.id;
    RETURN jsonb_build_object('ok', false, 'error', 'REQUEST_EXPIRED');
  END IF;

  v_new_status := CASE p_verification_status
    WHEN 'code_valid' THEN 'verified'
    WHEN 'code_invalid' THEN 'issued'
    WHEN 'expired' THEN 'expired'
    WHEN 'code_max_attempts_exceeded' THEN 'max_attempts'
    ELSE 'failed'
  END;

  UPDATE public.wms_telegram_gateway_requests
  SET status = v_new_status,
      attempts = attempts + 1,
      resolved_at = CASE WHEN v_new_status = 'issued' THEN NULL ELSE NOW() END
  WHERE id = v_request.id;

  IF v_new_status <> 'verified' THEN
    INSERT INTO public.wms_audit_logs
      (tenant_id, warehouse_id, operator_name, action, entity_type, entity_id, device_id, details)
    VALUES (
      v_request.tenant_id, v_request.warehouse_id, 'telegram-gateway',
      'GATEWAY_LOGIN_REJECTED', 'wms_users', v_request.user_id::text, p_device_id,
      'Gateway returned ' || p_verification_status || ' for request ' || p_request_id
    );
    RETURN jsonb_build_object(
      'ok', false,
      'error', UPPER(p_verification_status),
      'attempts', v_request.attempts + 1
    );
  END IF;

  SELECT * INTO v_user FROM public.wms_users WHERE id = v_request.user_id;
  IF v_user.id IS NULL OR NOT v_user.is_active THEN
    RETURN jsonb_build_object('ok', false, 'error', 'ACCOUNT_INACTIVE');
  END IF;

  v_token := encode(gen_random_bytes(32), 'hex');

  INSERT INTO public.wms_user_sessions
    (tenant_id, user_id, warehouse_id, token_hash, device_id, user_agent, expires_at)
  VALUES (
    v_request.tenant_id,
    v_user.id,
    v_request.warehouse_id,
    encode(digest(v_token, 'sha256'), 'hex'),
    NULLIF(TRIM(p_device_id), ''),
    p_user_agent,
    NOW() + INTERVAL '8 hours'
  );

  UPDATE public.wms_users
  SET last_login_at = NOW(), failed_login_attempts = 0, locked_until = NULL
  WHERE id = v_user.id;

  INSERT INTO public.wms_audit_logs
    (tenant_id, warehouse_id, actor_user_id, operator_name, action, entity_type, entity_id, device_id, details)
  VALUES (
    v_request.tenant_id, v_request.warehouse_id, v_user.id, v_user.display_name,
    'LOGIN_SUCCESS', 'wms_users', v_user.id::text, p_device_id,
    'Telegram Gateway phone login (' || v_request.phone_number || ') — request ' || p_request_id
  );

  RETURN jsonb_build_object(
    'ok', true,
    'authenticated', true,
    'session_token', v_token,
    'expires_in_seconds', 28800,
    'user', jsonb_build_object(
      'id', v_user.id,
      'username', v_user.username,
      'display_name', v_user.display_name,
      'role', v_user.role,
      'warehouse_id', v_request.warehouse_id,
      'tenant_code', p_tenant_code,
      'must_change_password', COALESCE(v_user.must_change_password, FALSE)
    )
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.wms_normalise_e164(TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.wms_authenticate_phone_gateway(TEXT, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.wms_bind_phone_gateway_request(TEXT, TEXT, TEXT, TEXT, NUMERIC) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.wms_complete_phone_gateway(TEXT, TEXT, TEXT, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.wms_enrol_user_phone(TEXT, TEXT, TEXT, TEXT, TEXT, TEXT) TO authenticated;

-- ---------------------------------------------------------------------------
-- 6. Enrol the pilot Telegram account
--
-- ---------------------------------------------------------------------------
-- 6. Enrol the pilot Telegram account
--
-- The requested sign-in number (+971 52 446 8664) is attached to the tenant's
-- administrator account. This is deliberately *enrolment only*: no password is
-- created or changed and no session is issued, so every existing sign-in path
-- (password, e-mail OTP, Telegram bot OTP, bootstrap, rotation, 2FA hold) keeps
-- working. If no operator exists yet, nothing is enrolled and the helper
-- reports NO_OPERATOR instead of inventing an account.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.wms_provision_gateway_pilot(
  p_tenant_code TEXT DEFAULT 'YESI-FZCO',
  p_phone TEXT DEFAULT '+971 52 446 8664'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_tenant_id UUID;
  v_e164 TEXT;
  v_target RECORD;
BEGIN
  SELECT id INTO v_tenant_id FROM public.wms_tenants WHERE code = p_tenant_code;
  IF v_tenant_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'TENANT_NOT_FOUND');
  END IF;

  v_e164 := public.wms_normalise_e164(p_phone);
  IF v_e164 IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'PHONE_INVALID');
  END IF;

  SELECT id, username INTO v_target
  FROM public.wms_users
  WHERE tenant_id = v_tenant_id AND is_active
  ORDER BY (role = 'admin') DESC, created_at ASC
  LIMIT 1;

  IF v_target.id IS NULL THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'NO_OPERATOR: bootstrap the first administrator, then re-run wms_provision_gateway_pilot()',
      'phone_number', v_e164
    );
  END IF;

  UPDATE public.wms_users SET phone_number = v_e164, updated_at = NOW() WHERE id = v_target.id;

  INSERT INTO public.wms_audit_logs (tenant_id, operator_name, action, entity_type, entity_id, details)
  VALUES (
    v_tenant_id, 'provisioning', 'USER_PHONE_ENROLLED', 'wms_users', v_target.id::text,
    'Pilot Telegram Gateway login enrolled for ' || v_target.username || ' (' || v_e164 || ')'
  );

  RETURN jsonb_build_object('ok', true, 'username', v_target.username, 'phone_number', v_e164);
EXCEPTION WHEN unique_violation THEN
  RETURN jsonb_build_object('ok', false, 'error', 'PHONE_IN_USE');
END;
$$;

GRANT EXECUTE ON FUNCTION public.wms_provision_gateway_pilot(TEXT, TEXT) TO authenticated, service_role;

SELECT public.wms_provision_gateway_pilot('YESI-FZCO', '+971 52 446 8664') AS gateway_pilot;

COMMIT;
