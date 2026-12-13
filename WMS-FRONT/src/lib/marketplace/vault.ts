/**
 * Marketplace Credential Vault — AES-GCM-256 encrypted secrets at rest.
 *
 * Design mirrors src/lib/security.ts session envelope:
 *  • One non-extractable AES-GCM-256 CryptoKey lives in a dedicated IndexedDB
 *    store (`yesi_wms_mkt_vault_v1`). Raw key bytes are never exportable, even
 *    to JS running on the page.
 *  • Every record is sealed with a fresh 12-byte IV (GCM) + ciphertext.
 *  • Secrets are ONLY ever returned in memory for the duration of an API call
 *    and are immediately dropped afterwards.
 *  • Persistent artifacts carry only fingerprints (SHA-256 + masked tail).
 *
 * The vault DB is intentionally separate from the main WMS Dexie database so
 * that a compromise or accidental export of the operational DB yields no
 * credentials.
 */

import { db, logAction } from '../db';
import type { ConnectionSecrets, SecretFingerprint } from './types';

const VAULT_DB_NAME = 'yesi_wms_mkt_vault_v1';
const VAULT_STORE = 'keys';
const VAULT_KEY_ID = 'aes_gcm_vault_key';

// ─── base64 helpers ─────────────────────────────────────────────────────────

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function assertSecureCrypto(): void {
  if (typeof crypto === 'undefined' || crypto.subtle == null) {
    throw new Error(
      'INSECURE_CONTEXT: Web Crypto is unavailable (page not served over HTTPS/localhost). ' +
        'Marketplace credential vault cannot operate on a plain-HTTP origin.',
    );
  }
}

// ─── key management ─────────────────────────────────────────────────────────

let memoryVaultKey: CryptoKey | null = null;

async function idbGet(id: string): Promise<CryptoKey | undefined> {
  return new Promise((resolve, reject) => {
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(VAULT_DB_NAME, 1);
    } catch (err) {
      reject(err);
      return;
    }
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(VAULT_STORE)) {
        req.result.createObjectStore(VAULT_STORE);
      }
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const idb = req.result;
      try {
        const tx = idb.transaction(VAULT_STORE, 'readonly');
        const get = tx.objectStore(VAULT_STORE).get(id);
        get.onsuccess = () => {
          idb.close();
          resolve(get.result as CryptoKey | undefined);
        };
        get.onerror = () => {
          idb.close();
          reject(get.error);
        };
      } catch (err) {
        idb.close();
        reject(err);
      }
    };
  });
}

async function idbPut(key: CryptoKey): Promise<boolean> {
  return new Promise((resolve) => {
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(VAULT_DB_NAME, 1);
    } catch {
      resolve(false);
      return;
    }
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(VAULT_STORE)) {
        req.result.createObjectStore(VAULT_STORE);
      }
    };
    req.onerror = () => resolve(false);
    req.onsuccess = () => {
      const idb = req.result;
      try {
        const tx = idb.transaction(VAULT_STORE, 'readwrite');
        tx.objectStore(VAULT_STORE).put(key, VAULT_KEY_ID);
        tx.oncomplete = () => {
          idb.close();
          resolve(true);
        };
        tx.onerror = () => {
          idb.close();
          resolve(false);
        };
      } catch {
        idb.close();
        resolve(false);
      }
    };
  });
}

/**
 * Return the vault key, creating it if needed. Resolution order:
 *  1. previously persisted non-extractable key (IndexedDB)
 *  2. generate a new one and persist — if persistence fails (sandboxed iframe,
 *     private mode), fall back to a memory key so the app still works for the
 *     current session, but records sealed with a memory key cannot be opened
 *     after reload. Callers surface that through `vaultPersistenceStatus`.
 */
export async function getOrCreateVaultKey(): Promise<CryptoKey> {
  assertSecureCrypto();
  try {
    const existing = await idbGet(VAULT_KEY_ID);
    if (existing) return existing;
  } catch {
    // fall through to create
  }
  const key = await crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
  const persisted = await idbPut(key).catch(() => false);
  if (!persisted) {
    memoryVaultKey = key;
  }
  return key;
}

export async function vaultPersistenceStatus(): Promise<'persisted' | 'memory_only'> {
  try {
    const existing = await idbGet(VAULT_KEY_ID);
    return existing ? 'persisted' : memoryVaultKey ? 'memory_only' : 'persisted';
  } catch {
    return memoryVaultKey ? 'memory_only' : 'persisted';
  }
}

/** Dangerous: wipes the vault DB. Stored secrets become permanently unreadable. */
export function destroyVault(): Promise<void> {
  return new Promise((resolve) => {
    memoryVaultKey = null;
    try {
      const req = indexedDB.deleteDatabase(VAULT_DB_NAME);
      req.onsuccess = req.onerror = req.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

// ─── seal / open ────────────────────────────────────────────────────────────

const SEAL_PREFIX = 'v1.aesgcm256.';

export interface VaultEnvelope {
  prefix: string;
  iv: string;
  data: string;
}

async function sealJson(value: unknown): Promise<VaultEnvelope> {
  const key = await getOrCreateVaultKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(JSON.stringify(value));
  const cipherBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    encoded,
  );
  return {
    prefix: SEAL_PREFIX,
    iv: bytesToBase64(iv),
    data: bytesToBase64(new Uint8Array(cipherBuf)),
  };
}

async function openEnvelope(env: VaultEnvelope): Promise<unknown | null> {
  if (!env || env.prefix !== SEAL_PREFIX || !env.iv || !env.data) return null;
  try {
    const key = await getOrCreateVaultKey();
    const plainBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: base64ToBytes(env.iv) as BufferSource },
      key,
      base64ToBytes(env.data) as BufferSource,
    );
    return JSON.parse(new TextDecoder().decode(plainBuf));
  } catch {
    return null;
  }
}

/**
 * Generic vault primitives for credential stores beyond marketplace
 * connections (e.g. ERP/OMS integration endpoints). Callers persist the
 * returned envelope in THEIR table and keep plaintext in memory only.
 */
export async function sealWithVault(value: unknown): Promise<VaultEnvelope> {
  assertSecureCrypto();
  return sealJson(value);
}

export async function openWithVault<T>(env: VaultEnvelope): Promise<T | null> {
  assertSecureCrypto();
  return (await openEnvelope(env)) as T | null;
}

// ─── fingerprints ───────────────────────────────────────────────────────────

export async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value) as BufferSource),
  );
  return Array.from(digest)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function fingerprintSecret(secret: string): Promise<SecretFingerprint> {
  return {
    masked: maskSecret(secret),
    sha256: (await sha256Hex(secret)).slice(0, 16),
    length: secret.length,
    updatedAt: new Date().toISOString(),
  };
}

export function maskSecret(secret: string | undefined): string {
  if (!secret) return '—';
  if (secret.length <= 8) return `••••${secret.slice(-2)}`;
  return `••••${secret.slice(-4)}`;
}

/**
 * Redact any secret-looking substring from a log line. Used by the gateway
 * before anything reaches the audit trail or the console.
 */
export function redactSecrets(message: string, secrets: (string | undefined)[]): string {
  let out = message;
  for (const s of secrets) {
    if (s && s.length >= 8) {
      out = out.split(s).join('[REDACTED]');
    }
  }
  return out;
}

// ─── connection-scoped storage ──────────────────────────────────────────────

const SECRETS_MAIN_TABLE = 'marketplaceConnections';
const SECRETS_FIELD = 'vaultEnvelope';
const FINGERPRINT_FIELD = 'secretFingerprints';

/** Seal + persist secrets for a connection (idempotent overwrite). */
export async function storeConnectionSecrets(
  connectionId: string,
  secrets: ConnectionSecrets,
): Promise<Record<string, SecretFingerprint>> {
  assertSecureCrypto();
  const envelope = await sealJson(secrets);
  const fingerprints: Record<string, SecretFingerprint> = {};
  for (const [field, value] of Object.entries(secrets)) {
    if (typeof value === 'string' && field !== 'baseUrlOverride' && field !== 'accessTokenExpiresAt' && value) {
      fingerprints[field] = await fingerprintSecret(value);
    }
  }
  const row = await (db as unknown as {
    marketplaceConnections: {
      where: (k: string) => { equals: (v: string) => { first: () => Promise<{ id?: number } | undefined> } };
    };
  }).marketplaceConnections.where('connectionId').equals(connectionId).first();
  if (!row?.id) {
    throw new Error(`Cannot store secrets: connection ${connectionId} does not exist.`);
  }
  await db.table(SECRETS_MAIN_TABLE).update(row.id, {
    [SECRETS_FIELD]: envelope,
    [FINGERPRINT_FIELD]: fingerprints,
    updatedAt: new Date().toISOString(),
  } as never);
  await logAction(
    'MARKETPLACE_SECRETS_SEALED',
    `Credentials sealed for ${connectionId} (${Object.keys(fingerprints).join(', ')})`,
  );
  return fingerprints;
}

/**
 * Open secrets for a connection. Returns plaintext ONLY to callers inside the
 * marketplace gateway/adapters; never displayed or persisted further.
 */
export async function openConnectionSecrets(connectionId: string): Promise<ConnectionSecrets | null> {
  const row = await (db as unknown as {
    marketplaceConnections: {
      where: (k: string) => { equals: (v: string) => { first: () => Promise<Record<string, unknown> | undefined> } };
    };
  }).marketplaceConnections.where('connectionId').equals(connectionId).first();
  const envelope = row?.[SECRETS_FIELD] as VaultEnvelope | undefined;
  if (!envelope) return null;
  const opened = await openEnvelope(envelope);
  return (opened as ConnectionSecrets) ?? null;
}

export async function clearConnectionSecrets(connectionId: string): Promise<void> {
  const row = await (db as unknown as {
    marketplaceConnections: {
      where: (k: string) => { equals: (v: string) => { first: () => Promise<{ id?: number } | undefined> } };
    };
  }).marketplaceConnections.where('connectionId').equals(connectionId).first();
  if (!row?.id) return;
  await db.table(SECRETS_MAIN_TABLE).update(row.id, {
    [SECRETS_FIELD]: undefined,
    [FINGERPRINT_FIELD]: {},
    updatedAt: new Date().toISOString(),
  } as never);
  await logAction('MARKETPLACE_SECRETS_CLEARED', `Credentials wiped for ${connectionId}`);
}
