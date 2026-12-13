/**
 * Secure Integration Endpoint Credentials
 *
 * Closes the plaintext-credential gap in the ERP/OMS Integration Hub:
 * `IntegrationEndpoint.config` historically allowed `{ apiKey, webhook }` JSON
 * in the clear. This module keeps ONLY non-secret metadata in `config` and
 * seals all credential material (API keys, OAuth client secrets, webhook HMAC
 * secrets) into the shared AES-GCM-256 credential vault, persisting nothing
 * beyond masked fingerprints.
 *
 * Also enforces transport rules (HTTPS + SSRF guard) on endpoint URLs at
 * save time and provides a hardened reachability probe with audit.
 */

import { db, logAction } from '../db';
import { sealWithVault, openWithVault, fingerprintSecret } from '../marketplace/vault';
import type { SecretFingerprint } from './types';
import { probeEndpoint as gatewayProbe } from '../marketplace/httpClient';

export interface EndpointSecrets {
  apiKey?: string;
  basicUser?: string;
  basicPassword?: string;
  oauthClientSecret?: string;
  webhookSecret?: string;
}

export type EndpointFingerprints = Record<string, SecretFingerprint>;

export interface StoredEndpointConfig {
  endpoint?: string;
  authType?: 'api_key' | 'oauth2' | 'basic';
  vaultEnvelope?: { prefix: string; iv: string; data: string };
  secretFingerprints?: EndpointFingerprints;
}

interface EndpointRow {
  id?: number;
  name: string;
  config: string;
}

function parseConfig(json: string): StoredEndpointConfig {
  try {
    const raw = JSON.parse(json) as Record<string, unknown>;
    // Preserve sealed-vault fields; strip any LEGACY plaintext secret fields
    // (apiKey, webhook, clientSecret…) that old rows may still carry.
    const clean: StoredEndpointConfig = {
      endpoint: typeof raw.endpoint === 'string' ? raw.endpoint : undefined,
      authType: raw.authType as StoredEndpointConfig['authType'],
      vaultEnvelope: raw.vaultEnvelope as StoredEndpointConfig['vaultEnvelope'],
      secretFingerprints: raw.secretFingerprints as StoredEndpointConfig['secretFingerprints'],
    };
    return clean;
  } catch {
    return {};
  }
}

/** Seal + persist credentials for an endpoint (idempotent overwrite). */
export async function saveEndpointCredentials(
  endpointId: number,
  secrets: EndpointSecrets,
): Promise<EndpointFingerprints> {
  const row = await db.integrationEndpoints.get(endpointId) as EndpointRow | undefined;
  if (!row?.id) throw new Error(`Cannot seal credentials: endpoint ${endpointId} does not exist.`);

  const config = parseConfig(row.config);
  const envelope = await sealWithVault(secrets);
  const fingerprints: EndpointFingerprints = {};
  for (const [field, value] of Object.entries(secrets)) {
    if (typeof value === 'string' && value) {
      fingerprints[field] = await fingerprintSecret(value);
    }
  }
  config.vaultEnvelope = envelope;
  config.secretFingerprints = fingerprints;

  await db.integrationEndpoints.update(endpointId, {
    config: JSON.stringify(config),
  } as never);
  await logAction(
    'INTEGRATION_SECRETS_SEALED',
    `Credentials sealed for endpoint "${row.name}" (${Object.keys(fingerprints).join(', ')})`,
  );
  return fingerprints;
}

/** Open credentials (plaintext) — callers must use them in-memory only. */
export async function openEndpointCredentials(endpointId: number): Promise<EndpointSecrets | null> {
  const row = await db.integrationEndpoints.get(endpointId) as EndpointRow | undefined;
  if (!row?.id) return null;
  const config = parseConfig(row.config);
  if (!config.vaultEnvelope) return null;
  return openWithVault<EndpointSecrets>(config.vaultEnvelope);
}

/** Wipe sealed credentials from an endpoint. */
export async function clearEndpointCredentials(endpointId: number): Promise<void> {
  const row = await db.integrationEndpoints.get(endpointId) as EndpointRow | undefined;
  if (!row?.id) return;
  const config = parseConfig(row.config);
  delete config.vaultEnvelope;
  config.secretFingerprints = {};
  await db.integrationEndpoints.update(endpointId, { config: JSON.stringify(config) } as never);
  await logAction('INTEGRATION_SECRETS_CLEARED', `Credentials wiped for endpoint "${row.name}"`);
}

export function readEndpointFingerprints(endpoint: IntegrationEndpointLike): EndpointFingerprints {
  const cfg = parseConfig(endpoint.config);
  return cfg.secretFingerprints ?? {};
}

export function readEndpointUrl(endpoint: IntegrationEndpointLike): string | undefined {
  return parseConfig(endpoint.config).endpoint;
}

export function readEndpointAuthType(endpoint: IntegrationEndpointLike): 'api_key' | 'oauth2' | 'basic' | undefined {
  return parseConfig(endpoint.config).authType;
}

export interface IntegrationEndpointLike {
  config: string;
}

/**
 * Validate + normalize an endpoint URL at save time.
 * @throws on http://, private hosts or malformed URLs.
 */
export function validateEndpointUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '';
  // reuse the marketplace gateway's HTTPS + SSRF enforcement
  // (imported lazily via the probe module to keep a single rule source)
  validateTransport(trimmed);
  return trimmed;
}

function validateTransport(url: string): void {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:') {
    throw new Error(`ENDPOINT_INSECURE_URL: integration endpoints must be HTTPS (${url}).`);
  }
  const host = parsed.hostname;
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host.endsWith('.local') ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    host === '0.0.0.0'
  ) {
    throw new Error(`ENDPOINT_SSRF_BLOCKED: private/internal host "${host}" cannot be an integration endpoint.`);
  }
}

/**
 * Secure reachability probe: HTTPS/SSRF enforced, hard timeout, single
 * attempt, secrets redacted, audited via the shared gateway pipeline.
 * When the endpoint has a sealed API key it is attached as a bearer token
 * for the probe and redacted from any error output.
 */
export async function testEndpointConnection(
  endpointId: number,
  operator: string,
): Promise<{ ok: boolean; message: string; durationMs: number }> {
  const row = await db.integrationEndpoints.get(endpointId) as EndpointRow | undefined;
  if (!row?.id) return { ok: false, message: 'Endpoint not found.', durationMs: 0 };

  const config = parseConfig(row.config);
  if (!config.endpoint) {
    return { ok: false, message: 'No endpoint URL configured.', durationMs: 0 };
  }
  try {
    validateTransport(config.endpoint);
  } catch (e) {
    const message = e instanceof Error ? e.message : 'invalid URL';
    await logAction('INTEGRATION_PROBE', `Probe rejected for "${row.name}": ${message.slice(0, 120)}`, operator);
    return { ok: false, message, durationMs: 0 };
  }

  const secrets = await openEndpointCredentials(endpointId);
  const headers: Record<string, string> = { Accept: 'application/json' };
  const redact: string[] = [];
  if (secrets?.apiKey) {
    headers.Authorization = `Bearer ${secrets.apiKey}`;
    redact.push(secrets.apiKey);
  } else if (secrets?.basicPassword && secrets.basicUser) {
    const token = btoa(`${secrets.basicUser}:${secrets.basicPassword}`);
    headers.Authorization = `Basic ${token}`;
    redact.push(secrets.basicPassword, token);
  }

  await db.integrationEndpoints.update(endpointId, { status: 'syncing' } as never);
  const result = await gatewayProbe({ url: config.endpoint, headers, redact });
  await db.integrationEndpoints.update(endpointId, {
    status: result.ok ? 'active' : 'error',
    lastError: result.ok ? undefined : result.message,
    lastTestedAt: new Date().toISOString(),
  } as never);
  await logAction(
    'INTEGRATION_PROBE',
    `Probe "${row.name}" → ${result.ok ? `reachable (HTTP ${result.status}, ${result.durationMs}ms)` : result.message.slice(0, 120)}`,
    operator,
  );
  return result;
}
