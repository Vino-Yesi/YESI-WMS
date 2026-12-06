/**
 * OAuth 2.0 Authorization Manager (Yandex OAuth — RFC 6749 + RFC 7636 PKCE)
 *
 * Yandex Market Partner API authenticates through https://oauth.yandex.ru:
 *   1. Authorization-code request:  GET https://oauth.yandex.ru/authorize
 *      ?response_type=code&client_id=…&redirect_uri=…&state=…&code_challenge=…&code_challenge_method=S256
 *   2. Token exchange:  POST https://oauth.yandex.ru/token
 *      grant_type=authorization_code&code=…&client_id=…&client_secret=…
 *      &code_verifier=…  (form-urlencoded)
 *   3. Refresh:         POST https://oauth.yandex.ru/token
 *      grant_type=refresh_token&refresh_token=…&client_id=…&client_secret=…
 *
 * Security controls implemented here:
 *   • PKCE (S256) — authorization codes are bound to the vault that started
 *     the flow; an intercepted code cannot be redeemed elsewhere.
 *   • state — a cryptographically random nonce, stored with a 10-minute TTL,
 *     rejects CSRF / callback mix-ups.
 *   • Tokens live only in the encrypted vault; expiry is tracked with a
 *     60-second safety skew so requests never go out with an expired token.
 *   • client_secret is never exposed to logs; URLs built here carry no
 *     secret material (Yandex sends secrets only in the token POST body).
 */

import type { ConnectionSecrets } from './types';
import { storeConnectionSecrets, redactSecrets } from './vault';

export const YANDEX_OAUTH_AUTHORIZE_URL = 'https://oauth.yandex.ru/authorize';
export const YANDEX_OAUTH_TOKEN_URL = 'https://oauth.yandex.ru/token';

export const STATE_TTL_MS = 10 * 60 * 1000;
/** refresh when the token has < 60 s of life left */
export const TOKEN_EXPIRY_SKEW_MS = 60_000;

export interface PendingOAuthFlow {
  connectionId: string;
  state: string;
  codeVerifier: string;
  codeChallenge: string;
  redirectUri: string;
  clientId: string;
  createdAt: number;
  expiresAt: number;
}

export interface OAuthTokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
}

export interface OAuthFlowResult {
  ok: boolean;
  message: string;
  redirectUrl?: string;
}

// ─── PKCE primitives (RFC 7636 §4.1–4.2) ────────────────────────────────────

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function generateCodeVerifier(): string {
  // 32 random bytes → 43-char base64url string (RFC 7636 requires 43–128)
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export async function deriveCodeChallenge(verifier: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier) as BufferSource),
  );
  return base64UrlEncode(digest);
}

export function generateOAuthState(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

// ─── pending flow registry (module-level, non-persisted by design) ──────────

const pendingFlows = new Map<string, PendingOAuthFlow>();

export function getPendingFlow(connectionId: string): PendingOAuthFlow | undefined {
  const flow = pendingFlows.get(connectionId);
  if (flow && Date.now() > flow.expiresAt) {
    pendingFlows.delete(connectionId);
    return undefined;
  }
  return flow;
}

export function clearPendingFlow(connectionId: string): void {
  pendingFlows.delete(connectionId);
}

// ─── step 1: build the authorize redirect ───────────────────────────────────

export interface StartOAuthArgs {
  connectionId: string;
  clientId: string;
  redirectUri: string;
  /** extra authorize params, e.g. device id for some apps */
  extraAuthorizeParams?: Record<string, string>;
}

/**
 * Validate a caller-supplied redirect URI: only HTTPS URLs (or http:// on a
 * loopback host for local development, which Yandex also permits) that match
 * the current origin may be used, preventing open-redirect exfiltration of
 * authorization codes.
 */
export function validateRedirectUri(redirectUri: string): boolean {
  try {
    const url = new URL(redirectUri);
    const isLoopback =
      url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
    if (url.protocol === 'https:') {
      if (isLoopback) return true;
    } else if (url.protocol === 'http:') {
      if (!isLoopback) return false; // plain http only for loopback dev servers
    } else {
      return false;
    }
    // must equal the current origin when the app runs in a browser
    if (typeof window !== 'undefined' && window.location?.origin) {
      return url.origin === window.location.origin;
    }
    return false;
  } catch {
    return false;
  }
}

export async function startOAuthFlow(args: StartOAuthArgs): Promise<OAuthFlowResult> {
  if (!args.clientId?.trim()) {
    return { ok: false, message: 'OAuth client_id is required.' };
  }
  if (!validateRedirectUri(args.redirectUri)) {
    return {
      ok: false,
      message: 'redirect_uri must be an HTTPS loopback or the current app origin (no open redirects).',
    };
  }
  const codeVerifier = generateCodeVerifier();
  const codeChallenge = await deriveCodeChallenge(codeVerifier);
  const state = generateOAuthState();
  const flow: PendingOAuthFlow = {
    connectionId: args.connectionId,
    state,
    codeVerifier,
    codeChallenge,
    redirectUri: args.redirectUri,
    clientId: args.clientId,
    createdAt: Date.now(),
    expiresAt: Date.now() + STATE_TTL_MS,
  };
  pendingFlows.set(args.connectionId, flow);

  const url = new URL(YANDEX_OAUTH_AUTHORIZE_URL);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', args.clientId);
  url.searchParams.set('redirect_uri', args.redirectUri);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  for (const [k, v] of Object.entries(args.extraAuthorizeParams ?? {})) {
    url.searchParams.set(k, v);
  }
  return { ok: true, message: 'Redirect the operator to the authorize URL.', redirectUrl: url.toString() };
}

// ─── step 2: consume the callback ───────────────────────────────────────────

export interface CallbackParams {
  code?: string;
  state?: string;
  error?: string;
  error_description?: string;
}

/**
 * Consume the OAuth callback: validate state (CSRF) then exchange the code for
 * tokens. Tokens are sealed straight into the vault — the plaintext of
 * access_token / refresh_token is never returned to the caller.
 */
export async function handleOAuthCallback(
  connectionId: string,
  params: CallbackParams,
  fetchImpl: typeof fetch = fetch,
): Promise<OAuthFlowResult> {
  const flow = getPendingFlow(connectionId);
  if (!flow) {
    return { ok: false, message: 'No active OAuth flow for this connection (expired or not started).' };
  }
  if (params.error) {
    clearPendingFlow(connectionId);
    return { ok: false, message: `Authorization failed: ${params.error_description || params.error}` };
  }
  if (!params.code) {
    return { ok: false, message: 'Callback is missing the authorization code.' };
  }
  if (!params.state || params.state !== flow.state) {
    clearPendingFlow(connectionId);
    return { ok: false, message: 'OAuth state mismatch — possible CSRF; callback rejected.' };
  }

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: params.code,
    client_id: flow.clientId,
    code_verifier: flow.codeVerifier,
    redirect_uri: flow.redirectUri,
  });

  const tokenResp = await exchangeTokens(flow.clientId, body, fetchImpl);
  clearPendingFlow(connectionId);
  if (!tokenResp.ok) {
    return { ok: false, message: tokenResp.message };
  }
  const expiresAt = Date.now() + (tokenResp.token.expires_in ?? 0) * 1000;
  await persistTokens(connectionId, tokenResp.token, expiresAt, flow.clientId);
  return { ok: true, message: 'OAuth tokens stored in the encrypted vault.' };
}

// ─── token refresh ──────────────────────────────────────────────────────────

export async function refreshOAuthToken(
  connectionId: string,
  secrets: ConnectionSecrets,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: boolean; message: string }> {
  if (!secrets.refreshToken) {
    return { ok: false, message: 'No refresh token stored; re-run the OAuth authorization flow.' };
  }
  if (!secrets.clientId) {
    return { ok: false, message: 'OAuth client_id missing; cannot refresh.' };
  }
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: secrets.refreshToken,
    client_id: secrets.clientId,
  });
  const tokenResp = await exchangeTokens(secrets.clientId, body, fetchImpl);
  if (!tokenResp.ok) {
    return { ok: false, message: tokenResp.message };
  }
  const expiresAt = Date.now() + (tokenResp.token.expires_in ?? 0) * 1000;
  await persistTokens(connectionId, tokenResp.token, expiresAt, secrets.clientId);
  return { ok: true, message: 'Access token refreshed.' };
}

export function isTokenExpired(secrets: ConnectionSecrets): boolean {
  if (!secrets.accessToken) return true;
  if (!secrets.accessTokenExpiresAt) return false; // no expiry info → assume valid
  return Date.now() >= secrets.accessTokenExpiresAt - TOKEN_EXPIRY_SKEW_MS;
}

async function persistTokens(
  connectionId: string,
  token: OAuthTokenResponse,
  expiresAt: number,
  clientId: string,
): Promise<void> {
  const vault = await import('./vault');
  const existing = await vault.openConnectionSecrets(connectionId);
  const secrets: ConnectionSecrets = {
    ...(existing ?? {}),
    clientId,
    accessToken: token.access_token,
    refreshToken: token.refresh_token ?? existing?.refreshToken,
    accessTokenExpiresAt: expiresAt,
  };
  await storeConnectionSecrets(connectionId, secrets);
}

async function exchangeTokens(
  clientId: string,
  body: URLSearchParams,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; token: OAuthTokenResponse } | { ok: false; message: string }> {
  try {
    const resp = await fetchImpl(YANDEX_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const text = await resp.text();
    if (!resp.ok) {
      // Yandex returns an error_description field; redact any embedded secrets
      return { ok: false, message: redactSecrets(`Token endpoint ${resp.status}: ${text.slice(0, 300)}`, [body.get('code') ?? '', clientId]) };
    }
    const json = JSON.parse(text) as OAuthTokenResponse;
    if (!json.access_token) {
      return { ok: false, message: 'Token endpoint response lacked access_token.' };
    }
    return { ok: true, token: json };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : 'Token endpoint unreachable' };
  }
}
