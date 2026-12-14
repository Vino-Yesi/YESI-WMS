import { useState, useEffect, useCallback } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { motion } from 'framer-motion';
import { db, logAction, type MarketplaceConnectionRow, type MarketplaceSyncLogRow, type MarketplaceEventRow } from '@/lib/db';
import { useAuth } from '@/lib/auth';
import { useAppStore } from '@/lib/store';
import {
  Globe, ShoppingCart, Store, RefreshCw, ShieldCheck, KeyRound, Lock,
  CheckCircle, AlertTriangle, Loader2, Plus, Trash2,
  Terminal, Link2, Clock, Fingerprint, EyeOff, CircleDot, DownloadCloud,
  UploadCloud, SearchCode, FileText, FileDown, FileSpreadsheet, CheckSquare, Square,
} from 'lucide-react';
import {
  MARKETPLACE_LABELS,
  MARKETPLACE_AUTH_LABELS,
  type MarketplaceId,
  type PublicConnection,
  type SecretFingerprint,
} from '@/lib/marketplace/types';
import {
  storeConnectionSecrets,
  clearConnectionSecrets,
  openConnectionSecrets,
  vaultPersistenceStatus,
  maskSecret,
} from '@/lib/marketplace/vault';
import {
  startOAuthFlow,
  handleOAuthCallback,
  validateRedirectUri,
} from '@/lib/marketplace/oauth';
import type { ConnectionSecrets } from '@/lib/marketplace/types';
import {
  testMarketplaceConnection,
  pullMarketplaceOrders,
  drainMarketplaceEvents,
  fetchMarketplaceOrder,
} from '@/lib/marketplace/syncEngine';
import { rateLimiter } from '@/lib/marketplace/rateLimiter';
import { circuitBreaker, recentAuditEntries } from '@/lib/marketplace/httpClient';
import {
  generateOrderLabelsPdf,
  generateAssemblyListPdf,
  generatePostingCsv,
  downloadDocument,
} from '@/lib/marketplace/documents';

const MARKETPLACE_ICONS: Record<MarketplaceId, typeof Globe> = {
  ozon: ShoppingCart,
  wildberries: Store,
  yandex: Globe,
};

const STATUS_STYLES: Record<string, { dot: string; text: string; label: string }> = {
  connected: { dot: 'bg-accent-green', text: 'text-accent-green', label: 'Connected' },
  disconnected: { dot: 'bg-text-secondary', text: 'text-text-secondary', label: 'Not linked' },
  error: { dot: 'bg-accent-red', text: 'text-accent-red', label: 'Error' },
  syncing: { dot: 'bg-accent-yellow', text: 'text-accent-yellow', label: 'Syncing' },
};

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export default function MarketplaceHub() {
  const { user } = useAuth();
  const addNotification = useAppStore((s) => s.addNotification);
  const operator = user?.displayName || user?.username || 'System';

  const [tab, setTab] = useState<'connections' | 'oauth' | 'sync' | 'docs' | 'ops'>('connections');
  const [busy, setBusy] = useState<string | null>(null);
  const [vaultStatus, setVaultStatus] = useState<'persisted' | 'memory_only' | 'unknown'>('unknown');

  // new-connection form
  const [showAdd, setShowAdd] = useState(false);
  const [newMarketplace, setNewMarketplace] = useState<MarketplaceId>('ozon');
  const [newName, setNewName] = useState('');
  const [newClientId, setNewClientId] = useState('');
  const [newApiKey, setNewApiKey] = useState('');
  const [newScope, setNewScope] = useState('');
  const [newBaseUrl, setNewBaseUrl] = useState('');

  // oauth form
  const [oauthClientId, setOauthClientId] = useState('');
  const [oauthCallbackUrl, setOauthCallbackUrl] = useState('');
  const redirectUri = `${window.location.origin}/marketplace?oauth=callback`;

  const [fetchOrderId, setFetchOrderId] = useState('');

  // documents tab state
  const [docsConnectionId, setDocsConnectionId] = useState('');
  const [selectedOrderKeys, setSelectedOrderKeys] = useState<Set<string>>(new Set());
  const [docsBusy, setDocsBusy] = useState<string | null>(null);
  const [batchRef, setBatchRef] = useState('');

  const connections = useLiveQuery(async () => db.marketplaceConnections.toArray(), []);
  const logs = useLiveQuery(
    async () => (await db.marketplaceSyncLogs.toArray()).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 40),
    [],
  );
  const pushEvents = useLiveQuery(
    async () => (await db.marketplaceEvents.toArray()).sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 25),
    [],
  );
  const marketOrders = useLiveQuery(
    async () => (await db.marketplaceOrders.toArray())
      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
      .slice(0, 50),
    [],
  );
  const docsOrders = useLiveQuery(
    async () => docsConnectionId
      ? (await db.marketplaceOrders.where('connectionId').equals(docsConnectionId).toArray())
          .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')).slice(0, 100)
      : [],
    [docsConnectionId],
  );

  useEffect(() => {
    vaultPersistenceStatus().then(setVaultStatus).catch(() => setVaultStatus('unknown'));
    logAction('MARKETPLACE_HUB_OPEN', 'Marketplace Hub opened', operator).catch(() => undefined);
  }, [operator]);

  // OAuth callback handling: /marketplace?oauth=callback&code=…&state=…
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('oauth') !== 'callback' || !params.get('code')) return;
    const connectionId = sessionStorage.getItem('yesi_oauth_pending_connection');
    if (!connectionId) return;
    handleOAuthCallback(connectionId, {
      code: params.get('code') ?? undefined,
      state: params.get('state') ?? undefined,
      error: params.get('error') ?? undefined,
      error_description: params.get('error_description') ?? undefined,
    }).then((result) => {
      sessionStorage.removeItem('yesi_oauth_pending_connection');
      window.history.replaceState({}, '', window.location.pathname);
      addNotification({
        title: result.ok ? 'OAuth authorized' : 'OAuth failed',
        message: result.message,
        type: result.ok ? 'success' : 'error',
      });
    }).catch(() => undefined);
  }, [addNotification]);

  const toPublic = useCallback((row: MarketplaceConnectionRow): PublicConnection => ({
    id: row.id ?? 0,
    connectionId: row.connectionId,
    marketplace: row.marketplace,
    authMethod: row.authMethod,
    name: row.name,
    status: row.status,
    lastError: row.lastError,
    lastSync: row.lastSync,
    clientIdentifier: row.clientIdentifier,
    oauthClientId: row.oauthClientId,
    scopes: row.scopes ?? [],
    tenantCode: row.tenantCode,
    warehouseCode: row.warehouseCode,
    autoPull: row.autoPull === 1,
    pullIntervalMinutes: row.pullIntervalMinutes,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    secretFingerprints: row.secretFingerprints ?? {},
  }), []);

  const addConnection = async () => {
    setBusy('add');
    try {
      const row: MarketplaceConnectionRow = {
        connectionId: uid(newMarketplace),
        marketplace: newMarketplace,
        authMethod: newMarketplace === 'yandex' ? 'oauth2' : 'api_key',
        name: newName.trim() || MARKETPLACE_LABELS[newMarketplace],
        status: 'disconnected',
        clientIdentifier: newMarketplace === 'ozon' ? newClientId.trim() || undefined : undefined,
        oauthClientId: newMarketplace === 'yandex' ? oauthClientId.trim() || undefined : undefined,
        scopes: newScope.trim() ? [newScope.trim()] : [],
        tenantCode: 'YESI-FZCO',
        warehouseCode: 'DXB-FC1',
        autoPull: 0,
        pullIntervalMinutes: 15,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        secretFingerprints: {},
      };
      await db.marketplaceConnections.add(row);
      if (newMarketplace !== 'yandex' && newApiKey.trim()) {
        const secrets: ConnectionSecrets = {
          apiKey: newApiKey.trim(),
          clientId: newMarketplace === 'ozon' ? newClientId.trim() : undefined,
          baseUrlOverride: newBaseUrl.trim() || undefined,
        };
        await storeConnectionSecrets(row.connectionId, secrets);
      } else if (newMarketplace === 'yandex' && oauthClientId.trim()) {
        const secrets: ConnectionSecrets = { clientId: oauthClientId.trim() };
        await storeConnectionSecrets(row.connectionId, secrets);
      }
      await logAction('MARKETPLACE_CONNECTION_ADDED', `${row.marketplace}: ${row.name}`, operator);
      addNotification({ title: 'Connection created', message: `${row.name} added — link credentials next.`, type: 'success' });
      setShowAdd(false);
      setNewName(''); setNewClientId(''); setNewApiKey(''); setNewScope(''); setNewBaseUrl('');
    } catch (e) {
      addNotification({ title: 'Add failed', message: e instanceof Error ? e.message : 'error', type: 'error' });
    } finally {
      setBusy(null);
    }
  };

  const saveCredentials = async (conn: PublicConnection) => {
    const apiKey = window.prompt(
      conn.marketplace === 'wildberries'
        ? 'Wildberries API token (Authorization header value):'
        : 'Ozon Api-Key:',
    );
    if (!apiKey) return;
    setBusy(`save-${conn.connectionId}`);
    try {
      const prior = await openConnectionSecrets(conn.connectionId);
      const secrets: ConnectionSecrets = {
        apiKey,
        clientId: conn.clientIdentifier,
        baseUrlOverride: prior?.baseUrlOverride,
      };
      await storeConnectionSecrets(conn.connectionId, secrets);
      addNotification({ title: 'Credentials sealed', message: 'Stored encrypted (AES-GCM-256).', type: 'success' });
    } catch (e) {
      addNotification({ title: 'Vault error', message: e instanceof Error ? e.message : 'error', type: 'error' });
    } finally {
      setBusy(null);
    }
  };

  const testConnection = async (conn: PublicConnection) => {
    setBusy(`test-${conn.connectionId}`);
    try {
      const result = await testMarketplaceConnection(conn.connectionId);
      addNotification({
        title: result.ok ? 'Connection healthy' : 'Connection failed',
        message: result.message,
        type: result.ok ? 'success' : 'error',
      });
    } finally {
      setBusy(null);
    }
  };

  const startOAuth = async (conn: PublicConnection) => {
    if (!oauthClientId.trim() && !conn.oauthClientId) {
      addNotification({ title: 'Client ID required', message: 'Enter your Yandex OAuth client_id first.', type: 'warning' });
      return;
    }
    const clientId = oauthClientId.trim() || conn.oauthClientId || '';
    setBusy(`oauth-${conn.connectionId}`);
    try {
      const result = await startOAuthFlow({ connectionId: conn.connectionId, clientId, redirectUri });
      if (!result.ok || !result.redirectUrl) {
        addNotification({ title: 'OAuth start failed', message: result.message, type: 'error' });
        return;
      }
      if (!validateRedirectUri(redirectUri)) {
        addNotification({ title: 'Redirect URI invalid', message: 'Configure an HTTPS redirect URI first.', type: 'error' });
        return;
      }
      sessionStorage.setItem('yesi_oauth_pending_connection', conn.connectionId);
      await db.marketplaceConnections.update(conn.id, { oauthClientId: clientId, updatedAt: new Date().toISOString() } as never);
      window.open(result.redirectUrl, '_blank', 'noopener');
      addNotification({ title: 'Authorize in the new tab', message: 'Paste the redirected URL back into the callback box.', type: 'info' });
    } finally {
      setBusy(null);
    }
  };

  const completeOAuthManual = async (conn: PublicConnection) => {
    const url = oauthCallbackUrl.trim();
    if (!url) {
      addNotification({ title: 'Paste the callback URL', message: 'Copy the URL the browser landed on after authorization.', type: 'warning' });
      return;
    }
    setBusy(`oauth-${conn.connectionId}`);
    try {
      const params = new URL(url.startsWith('http') ? url : `${window.location.origin}${url.startsWith('?') ? window.location.pathname + url : url}`).searchParams;
      const result = await handleOAuthCallback(conn.connectionId, {
        code: params.get('code') ?? undefined,
        state: params.get('state') ?? undefined,
        error: params.get('error') ?? undefined,
        error_description: params.get('error_description') ?? undefined,
      });
      addNotification({ title: result.ok ? 'OAuth complete' : 'OAuth failed', message: result.message, type: result.ok ? 'success' : 'error' });
      setOauthCallbackUrl('');
    } catch (e) {
      addNotification({ title: 'OAuth parse error', message: e instanceof Error ? e.message : 'invalid callback URL', type: 'error' });
    } finally {
      setBusy(null);
    }
  };

  const pullNow = async (conn: PublicConnection) => {
    setBusy(`pull-${conn.connectionId}`);
    try {
      const outcome = await pullMarketplaceOrders(conn.connectionId, operator);
      addNotification({
        title: `Pull ${outcome.errors.length ? 'with issues' : 'complete'}`,
        message: `${outcome.pulled ?? 0} pulled · +${outcome.imported ?? 0} new · ~${outcome.updated ?? 0} updated${outcome.errors.length ? ` · ${outcome.errors[0]}` : ''}`,
        type: outcome.errors.length ? 'warning' : 'success',
      });
    } finally {
      setBusy(null);
    }
  };

  const pushNow = async (conn: PublicConnection) => {
    setBusy(`push-${conn.connectionId}`);
    try {
      const result = await drainMarketplaceEvents(conn.connectionId, operator);
      addNotification({
        title: 'Push queue drained',
        message: `${result.pushed} pushed · ${result.failed} retrying · ${result.dead} dead-lettered`,
        type: result.dead ? 'warning' : 'success',
      });
    } finally {
      setBusy(null);
    }
  };

  const fetchSingle = async (conn: PublicConnection) => {
    if (!fetchOrderId.trim()) return;
    setBusy(`fetch-${conn.connectionId}`);
    try {
      const result = await fetchMarketplaceOrder(conn.connectionId, fetchOrderId.trim(), operator);
      addNotification({ title: result.ok ? 'Order fetched' : 'Fetch failed', message: result.message, type: result.ok ? 'success' : 'error' });
      if (result.ok) setFetchOrderId('');
    } finally {
      setBusy(null);
    }
  };

  const removeConnection = async (conn: PublicConnection) => {
    if (!window.confirm(`Remove ${conn.name}? Stored credentials will be wiped.`)) return;
    setBusy(`del-${conn.connectionId}`);
    try {
      await clearConnectionSecrets(conn.connectionId).catch(() => undefined);
      const row = await db.marketplaceConnections.where('connectionId').equals(conn.connectionId).first();
      if (row?.id) await db.marketplaceConnections.delete(row.id);
      await logAction('MARKETPLACE_CONNECTION_REMOVED', `${conn.marketplace}: ${conn.name}`, operator);
    } finally {
      setBusy(null);
    }
  };

  const rl = rateLimiter.status('ozon');
  const breaker = circuitBreaker.state('ozon');
  const auditTail = recentAuditEntries().slice(-8).reverse();

  return (
    <div className="p-4 md:p-6 space-y-6 max-w-[1400px] mx-auto">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold flex items-center gap-2">
            <Globe className="text-accent-sky" /> Marketplace API Hub
          </h1>
          <p className="text-text-secondary text-sm mt-1">
            Ozon Seller · Wildberries · Yandex Market — pull, push &amp; fetch orders with encrypted credentials and OAuth 2.0.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className={`text-xs px-2 py-1 rounded border ${vaultStatus === 'persisted' ? 'border-accent-green/40 text-accent-green' : 'border-accent-yellow/40 text-accent-yellow'} flex items-center gap-1`}>
            <Lock className="w-3 h-3" /> vault: {vaultStatus === 'persisted' ? 'persistent' : vaultStatus === 'memory_only' ? 'session-only' : 'checking'}
          </span>
          <button
            onClick={() => setShowAdd(true)}
            className="px-3 py-2 rounded-lg bg-accent-sky/20 text-accent-sky border border-accent-sky/40 hover:bg-accent-sky/30 text-sm font-medium flex items-center gap-1"
          >
            <Plus className="w-4 h-4" /> Add connection
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex gap-2 flex-wrap">
        {([
          ['connections', 'Connections', Globe],
          ['oauth', 'OAuth 2.0 Tokens', KeyRound],
          ['sync', 'Order Sync', RefreshCw],
          ['docs', 'Labels & Documents', FileText],
          ['ops', 'Gateway & Logs', Terminal],
        ] as const).map(([key, label, Icon]) => (
          <button
            key={key}
            onClick={() => setTab(key)}
            className={`px-3 py-1.5 rounded-lg text-sm border flex items-center gap-1.5 transition ${
              tab === key
                ? 'bg-white/10 border-white/20 text-white'
                : 'bg-white/[0.02] border-white/10 text-text-secondary hover:text-white'
            }`}
          >
            <Icon className="w-4 h-4" /> {label}
          </button>
        ))}
      </div>

      {/* Add connection form */}
      {showAdd && (
        <motion.div initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} className="p-4 rounded-xl border border-white/10 bg-white/[0.03] space-y-3">
          <div className="text-sm font-semibold text-white">New marketplace connection</div>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <div>
              <label className="text-xs text-text-secondary block mb-1">Marketplace</label>
              <select value={newMarketplace} onChange={(e) => setNewMarketplace(e.target.value as MarketplaceId)}
                className="w-full bg-black/40 border border-white/15 rounded-lg px-3 py-2 text-sm">
                {(Object.keys(MARKETPLACE_LABELS) as MarketplaceId[]).map((m) => (
                  <option key={m} value={m}>{MARKETPLACE_LABELS[m]} — {MARKETPLACE_AUTH_LABELS[m === 'yandex' ? 'oauth2' : 'api_key']}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="text-xs text-text-secondary block mb-1">Display name</label>
              <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="DXB Ozon FBS"
                className="w-full bg-black/40 border border-white/15 rounded-lg px-3 py-2 text-sm" />
            </div>
            {newMarketplace === 'ozon' && (
              <div>
                <label className="text-xs text-text-secondary block mb-1">Client-Id (numeric, not secret)</label>
                <input value={newClientId} onChange={(e) => setNewClientId(e.target.value)} placeholder="12345"
                  className="w-full bg-black/40 border border-white/15 rounded-lg px-3 py-2 text-sm" />
              </div>
            )}
            {newMarketplace === 'yandex' && (
              <div>
                <label className="text-xs text-text-secondary block mb-1">OAuth client_id (public)</label>
                <input value={oauthClientId} onChange={(e) => setOauthClientId(e.target.value)} placeholder="y0__x…"
                  className="w-full bg-black/40 border border-white/15 rounded-lg px-3 py-2 text-sm" />
              </div>
            )}
            {newMarketplace !== 'yandex' && (
              <div>
                <label className="text-xs text-text-secondary block mb-1">API key / token (stored encrypted)</label>
                <input type="password" value={newApiKey} onChange={(e) => setNewApiKey(e.target.value)} placeholder="••••••••"
                  className="w-full bg-black/40 border border-white/15 rounded-lg px-3 py-2 text-sm" />
              </div>
            )}
            <div>
              <label className="text-xs text-text-secondary block mb-1">
                Scope — campaign id (Yandex) or warehouse id (WB), optional
              </label>
              <input value={newScope} onChange={(e) => setNewScope(e.target.value)} placeholder="e.g. 12345678"
                className="w-full bg-black/40 border border-white/15 rounded-lg px-3 py-2 text-sm" />
            </div>
            <div>
              <label className="text-xs text-text-secondary block mb-1">
                Advanced — gateway base URL override (HTTPS only, optional)
              </label>
              <input value={newBaseUrl} onChange={(e) => setNewBaseUrl(e.target.value)} placeholder="https://gateway.example.com"
                className="w-full bg-black/40 border border-white/15 rounded-lg px-3 py-2 text-sm" />
            </div>
          </div>
          <div className="flex items-center gap-2 text-xs text-text-secondary">
            <ShieldCheck className="w-3.5 h-3.5 text-accent-green" />
            Secrets are sealed with AES-GCM-256 before they touch the database; only masked fingerprints are kept in the clear.
          </div>
          <div className="flex gap-2">
            <button onClick={addConnection} disabled={busy === 'add'}
              className="px-4 py-2 rounded-lg bg-accent-green/20 text-accent-green border border-accent-green/40 text-sm font-medium flex items-center gap-1 disabled:opacity-50">
              {busy === 'add' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />} Create
            </button>
            <button onClick={() => setShowAdd(false)} className="px-4 py-2 rounded-lg bg-white/5 border border-white/10 text-sm">Cancel</button>
          </div>
        </motion.div>
      )}

      {/* ─── Connections tab ─── */}
      {tab === 'connections' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {(connections ?? []).length === 0 && (
            <div className="col-span-full p-8 rounded-xl border border-dashed border-white/15 text-center text-text-secondary">
              <Globe className="w-10 h-10 mx-auto mb-3 opacity-40" />
              No marketplace connections yet. Add one to pull and push orders.
            </div>
          )}
          {(connections ?? []).map((row) => {
            const conn = toPublic(row);
            const Icon = MARKETPLACE_ICONS[conn.marketplace];
            const st = STATUS_STYLES[conn.status] ?? STATUS_STYLES.disconnected;
            return (
              <div key={conn.connectionId} className="p-4 rounded-xl border border-white/10 bg-white/[0.03] space-y-3">
                <div className="flex items-start justify-between">
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-lg bg-white/5 border border-white/10 flex items-center justify-center">
                      <Icon className="w-5 h-5 text-accent-sky" />
                    </div>
                    <div>
                      <div className="font-semibold text-white flex items-center gap-2">
                        {conn.name}
                        <span className={`w-2 h-2 rounded-full ${st.dot}`} />
                      </div>
                      <div className="text-xs text-text-secondary">
                        {MARKETPLACE_LABELS[conn.marketplace]} · {MARKETPLACE_AUTH_LABELS[conn.authMethod]} · {conn.connectionId}
                      </div>
                    </div>
                  </div>
                  <span className={`text-xs ${st.text}`}>{st.label}</span>
                </div>

                <div className="grid grid-cols-2 gap-2 text-xs">
                  {conn.clientIdentifier && (
                    <div className="text-text-secondary">Client-Id: <span className="text-white">{conn.clientIdentifier}</span></div>
                  )}
                  {conn.oauthClientId && (
                    <div className="text-text-secondary">OAuth client: <span className="text-white">{maskSecret(conn.oauthClientId)}</span></div>
                  )}
                  {conn.scopes.length > 0 && (
                    <div className="text-text-secondary">Scope: <span className="text-white">{conn.scopes.join(', ')}</span></div>
                  )}
                  <div className="text-text-secondary">Last sync: <span className="text-white">{conn.lastSync ? new Date(conn.lastSync).toLocaleTimeString() : '—'}</span></div>
                </div>

                {Object.keys(conn.secretFingerprints ?? {}).length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {Object.entries(conn.secretFingerprints as Record<string, SecretFingerprint>).map(([field, fp]) => (
                      <span key={field} className="text-[11px] px-2 py-0.5 rounded bg-black/30 border border-white/10 text-text-secondary flex items-center gap-1">
                        <Fingerprint className="w-3 h-3" /> {field} {fp.masked}
                      </span>
                    ))}
                  </div>
                )}

                {conn.lastError && (
                  <div className="text-xs text-accent-red flex items-start gap-1">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" /> {conn.lastError}
                  </div>
                )}

                <div className="flex flex-wrap gap-2 pt-1">
                  <button onClick={() => testConnection(conn)} disabled={busy === `test-${conn.connectionId}`}
                    className="px-2.5 py-1.5 rounded-lg bg-white/5 border border-white/10 text-xs hover:bg-white/10 flex items-center gap-1">
                    {busy === `test-${conn.connectionId}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ShieldCheck className="w-3.5 h-3.5" />} Test
                  </button>
                  {conn.authMethod === 'api_key' && (
                    <button onClick={() => saveCredentials(conn)} disabled={busy === `save-${conn.connectionId}`}
                      className="px-2.5 py-1.5 rounded-lg bg-white/5 border border-white/10 text-xs hover:bg-white/10 flex items-center gap-1">
                      <KeyRound className="w-3.5 h-3.5" /> Set key
                    </button>
                  )}
                  <button onClick={() => pullNow(conn)} disabled={busy === `pull-${conn.connectionId}`}
                    className="px-2.5 py-1.5 rounded-lg bg-accent-sky/15 border border-accent-sky/30 text-accent-sky text-xs hover:bg-accent-sky/25 flex items-center gap-1">
                    {busy === `pull-${conn.connectionId}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <DownloadCloud className="w-3.5 h-3.5" />} Pull orders
                  </button>
                  <button onClick={() => pushNow(conn)} disabled={busy === `push-${conn.connectionId}`}
                    className="px-2.5 py-1.5 rounded-lg bg-accent-yellow/15 border border-accent-yellow/30 text-accent-yellow text-xs hover:bg-accent-yellow/25 flex items-center gap-1">
                    {busy === `push-${conn.connectionId}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <UploadCloud className="w-3.5 h-3.5" />} Push queue
                  </button>
                  <button onClick={() => setTab('oauth')} className="px-2.5 py-1.5 rounded-lg bg-white/5 border border-white/10 text-xs hover:bg-white/10 flex items-center gap-1">
                    <Link2 className="w-3.5 h-3.5" /> Auth
                  </button>
                  <button onClick={() => removeConnection(conn)} disabled={busy === `del-${conn.connectionId}`}
                    className="px-2.5 py-1.5 rounded-lg bg-accent-red/10 border border-accent-red/30 text-accent-red text-xs hover:bg-accent-red/20 flex items-center gap-1 ml-auto">
                    <Trash2 className="w-3.5 h-3.5" /> Remove
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* ─── OAuth tab ─── */}
      {tab === 'oauth' && (
        <div className="space-y-4">
          <div className="p-4 rounded-xl border border-accent-sky/25 bg-accent-sky/[0.06] text-sm text-text-secondary">
            <div className="font-semibold text-white mb-1 flex items-center gap-2"><KeyRound className="w-4 h-4 text-accent-sky" /> OAuth 2.0 — Yandex Market (Yandex OAuth)</div>
            Flow: authorization code + PKCE (S256). State CSRF protection, 10-minute flow TTL, tokens sealed in the vault, automatic refresh 60 s before expiry.
            Ozon and Wildberries do not use OAuth — their static keys are stored in the same encrypted vault via <span className="text-white">Set key</span> on the Connections tab.
          </div>
          {(connections ?? []).filter((c) => c.authMethod === 'oauth2').length === 0 && (
            <div className="p-6 rounded-xl border border-dashed border-white/15 text-center text-text-secondary text-sm">
              No OAuth connections. Add a Yandex Market connection first.
            </div>
          )}
          {(connections ?? []).filter((c) => c.authMethod === 'oauth2').map((row) => {
            const conn = toPublic(row);
            const busyOauth = busy === `oauth-${conn.connectionId}`;
            return (
              <div key={conn.connectionId} className="p-4 rounded-xl border border-white/10 bg-white/[0.03] space-y-3">
                <div className="flex items-center justify-between">
                  <div className="font-semibold text-white">{conn.name}</div>
                  <span className="text-xs text-text-secondary">{conn.oauthClientId ? `client_id: ${conn.oauthClientId}` : 'client_id not set'}</span>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label className="text-xs text-text-secondary block mb-1">Yandex OAuth client_id (public)</label>
                    <input value={oauthClientId} onChange={(e) => setOauthClientId(e.target.value)} placeholder="y0__x…"
                      className="w-full bg-black/40 border border-white/15 rounded-lg px-3 py-2 text-sm" />
                  </div>
                  <div>
                    <label className="text-xs text-text-secondary block mb-1">Callback (paste the URL you were redirected to)</label>
                    <input value={oauthCallbackUrl} onChange={(e) => setOauthCallbackUrl(e.target.value)} placeholder={`${redirectUri}?code=…&state=…`}
                      className="w-full bg-black/40 border border-white/15 rounded-lg px-3 py-2 text-sm" />
                  </div>
                </div>
                <div className="text-[11px] text-text-secondary font-mono break-all">
                  redirect_uri = {redirectUri} — register this exact URI in your Yandex app settings.
                </div>
                <div className="flex flex-wrap gap-2">
                  <button onClick={() => startOAuth(conn)} disabled={busyOauth}
                    className="px-3 py-1.5 rounded-lg bg-accent-sky/20 border border-accent-sky/40 text-accent-sky text-xs font-medium flex items-center gap-1 disabled:opacity-50">
                    {busyOauth ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Link2 className="w-3.5 h-3.5" />} Authorize
                  </button>
                  <button onClick={() => completeOAuthManual(conn)} disabled={busyOauth}
                    className="px-3 py-1.5 rounded-lg bg-accent-green/20 border border-accent-green/40 text-accent-green text-xs font-medium flex items-center gap-1 disabled:opacity-50">
                    <CheckCircle className="w-3.5 h-3.5" /> Complete with callback
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* ─── Sync tab ─── */}
      {tab === 'sync' && (
        <div className="space-y-4">
          <div className="p-4 rounded-xl border border-white/10 bg-white/[0.03]">
            <div className="font-semibold text-white mb-3 text-sm flex items-center gap-2"><SearchCode className="w-4 h-4 text-accent-sky" /> Fetch single order</div>
            <div className="flex flex-wrap items-end gap-3">
              <div className="flex-1 min-w-[220px]">
                <label className="text-xs text-text-secondary block mb-1">Vendor order id (posting_number / WB id / Yandex order id)</label>
                <input value={fetchOrderId} onChange={(e) => setFetchOrderId(e.target.value)} placeholder="e.g. 47201354-0001-1"
                  className="w-full bg-black/40 border border-white/15 rounded-lg px-3 py-2 text-sm" />
              </div>
              <button
                onClick={() => {
                  const conn = (connections ?? []).map(toPublic).find((c) => c.status === 'connected') ?? (connections ?? []).map(toPublic)[0];
                  if (conn) fetchSingle(conn);
                  else addNotification({ title: 'No connection', message: 'Create and connect a marketplace first.', type: 'warning' });
                }}
                disabled={!fetchOrderId.trim()}
                className="px-4 py-2 rounded-lg bg-accent-sky/20 text-accent-sky border border-accent-sky/40 text-sm font-medium flex items-center gap-1 disabled:opacity-40"
              >
                <SearchCode className="w-4 h-4" /> Fetch
              </button>
            </div>
          </div>

          <div className="overflow-x-auto rounded-xl border border-white/10">
            <table className="w-full text-sm">
              <thead className="bg-white/[0.04] text-text-secondary">
                <tr>
                  <th className="text-left px-3 py-2 font-medium">Marketplace</th>
                  <th className="text-left px-3 py-2 font-medium">Vendor order</th>
                  <th className="text-left px-3 py-2 font-medium">WMS order id</th>
                  <th className="text-left px-3 py-2 font-medium">Status</th>
                  <th className="text-left px-3 py-2 font-medium">Pulled</th>
                </tr>
              </thead>
              <tbody>
                {(marketOrders ?? []).length === 0 ? (
                  <tr><td colSpan={5} className="px-3 py-6 text-center text-text-secondary">No marketplace orders pulled yet.</td></tr>
                ) : (
                  marketOrders!.map((o) => (
                    <tr key={o.recordKey} className="border-t border-white/5 hover:bg-white/[0.02]">
                      <td className="px-3 py-2">{MARKETPLACE_LABELS[o.marketplace]}</td>
                      <td className="px-3 py-2 font-mono text-xs">{o.marketplaceOrderId}</td>
                      <td className="px-3 py-2 font-mono text-xs">{o.marketplace.toUpperCase()}-{o.marketplaceOrderId}</td>
                      <td className="px-3 py-2">{o.status}</td>
                      <td className="px-3 py-2 text-text-secondary text-xs">{new Date(o.pulledAt).toLocaleString()}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ─── Documents tab (labels / assembly / posting CSV) ─── */}
      {tab === 'docs' && (
        <div className="space-y-4">
          <div className="p-4 rounded-xl border border-white/10 bg-white/[0.03] space-y-3">
            <div className="flex flex-wrap items-end gap-3">
              <div className="min-w-[220px]">
                <label className="text-xs text-text-secondary block mb-1">Marketplace connection (API-key sealed client)</label>
                <select
                  value={docsConnectionId}
                  onChange={(e) => { setDocsConnectionId(e.target.value); setSelectedOrderKeys(new Set()); }}
                  className="w-full bg-black/40 border border-white/15 rounded-lg px-3 py-2 text-sm"
                >
                  <option value="">Select connection…</option>
                  {(connections ?? []).map((c) => (
                    <option key={c.connectionId} value={c.connectionId}>
                      {c.name} ({c.marketplace}) — {c.status}
                    </option>
                  ))}
                </select>
              </div>
              <button
                onClick={async () => {
                  if (!docsConnectionId) return;
                  setDocsBusy('pull');
                  try {
                    await pullMarketplaceOrders(docsConnectionId, operator);
                    const fresh = (await db.marketplaceOrders.where('connectionId').equals(docsConnectionId).toArray())
                      .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
                    setSelectedOrderKeys(new Set(fresh.slice(0, 50).map((o) => o.recordKey)));
                    addNotification({ title: 'Orders pulled', message: 'Latest orders fetched via the sealed API key — selection pre-filled.', type: 'success' });
                  } finally {
                    setDocsBusy(null);
                  }
                }}
                disabled={!docsConnectionId || docsBusy === 'pull'}
                className="px-3 py-2 rounded-lg bg-accent-sky/20 text-accent-sky border border-accent-sky/40 text-sm font-medium flex items-center gap-1.5 disabled:opacity-40"
              >
                {docsBusy === 'pull' ? <Loader2 className="w-4 h-4 animate-spin" /> : <DownloadCloud className="w-4 h-4" />}
                Pull fresh orders
              </button>
              <div className="min-w-[160px]">
                <label className="text-xs text-text-secondary block mb-1">Posting batch ref (CSV)</label>
                <input value={batchRef} onChange={(e) => setBatchRef(e.target.value)} placeholder="e.g. POST-2026-1203"
                  className="w-full bg-black/40 border border-white/15 rounded-lg px-3 py-2 text-sm" />
              </div>
            </div>
            <p className="text-[11px] text-text-secondary">
              Pull uses the connection's sealed API key through the hardened gateway (rate limit · retry · breaker). Documents are generated locally — no order data leaves this device except to the marketplace you are connected to.
            </p>
          </div>

          {docsConnectionId && (
            <>
              <div className="overflow-x-auto rounded-xl border border-white/10">
                <table className="w-full text-sm">
                  <thead className="bg-white/[0.04] text-text-secondary">
                    <tr>
                      <th className="px-3 py-2 w-8"></th>
                      <th className="text-left px-3 py-2 font-medium">Vendor order</th>
                      <th className="text-left px-3 py-2 font-medium">Status</th>
                      <th className="text-left px-3 py-2 font-medium">Items</th>
                      <th className="text-left px-3 py-2 font-medium">Updated</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(docsOrders ?? []).map((o) => {
                      const checked = selectedOrderKeys.has(o.recordKey);
                      return (
                        <tr key={o.recordKey} className="border-t border-white/5 hover:bg-white/[0.02]">
                          <td className="px-3 py-2">
                            <button
                              onClick={() => {
                                const next = new Set(selectedOrderKeys);
                                if (checked) next.delete(o.recordKey); else next.add(o.recordKey);
                                setSelectedOrderKeys(next);
                              }}
                              className="text-accent-sky"
                            >
                              {checked ? <CheckSquare className="w-4 h-4" /> : <Square className="w-4 h-4" />}
                            </button>
                          </td>
                          <td className="px-3 py-2 font-mono text-xs">{o.marketplaceOrderId}</td>
                          <td className="px-3 py-2 text-xs">{o.vendorStatus ?? o.status}</td>
                          <td className="px-3 py-2 text-xs text-text-secondary">{o.items.length} line(s)</td>
                          <td className="px-3 py-2 text-xs text-text-secondary">{new Date(o.updatedAt).toLocaleTimeString()}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="flex flex-wrap gap-2">
                <button
                  onClick={async () => {
                    const selected = (await db.marketplaceOrders.where('connectionId').equals(docsConnectionId).toArray())
                      .filter((o) => selectedOrderKeys.has(o.recordKey));
                    if (selected.length === 0) {
                      addNotification({ title: 'No orders selected', message: 'Select at least one pulled order.', type: 'warning' });
                      return;
                    }
                    setDocsBusy('labels');
                    try {
                      const doc = await generateOrderLabelsPdf(selected, { warehouseCode: 'DXB-FC1', tenantCode: 'YESI-FZCO', generatedBy: operator });
                      downloadDocument(doc);
                      addNotification({ title: 'Order labels generated', message: doc.summary, type: 'success' });
                    } catch (e) {
                      addNotification({ title: 'Label generation failed', message: e instanceof Error ? e.message : 'error', type: 'error' });
                    } finally {
                      setDocsBusy(null);
                    }
                  }}
                  disabled={docsBusy !== null || selectedOrderKeys.size === 0}
                  className="px-4 py-2 rounded-lg bg-accent-sky/20 text-accent-sky border border-accent-sky/40 text-sm font-medium flex items-center gap-1.5 disabled:opacity-40"
                >
                  {docsBusy === 'labels' ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileText className="w-4 h-4" />}
                  Order labels PDF ({selectedOrderKeys.size})
                </button>
                <button
                  onClick={async () => {
                    const selected = (await db.marketplaceOrders.where('connectionId').equals(docsConnectionId).toArray())
                      .filter((o) => selectedOrderKeys.has(o.recordKey));
                    if (selected.length === 0) {
                      addNotification({ title: 'No orders selected', message: 'Select at least one pulled order.', type: 'warning' });
                      return;
                    }
                    setDocsBusy('assembly');
                    try {
                      const doc = await generateAssemblyListPdf(selected, { warehouseCode: 'DXB-FC1', tenantCode: 'YESI-FZCO', generatedBy: operator });
                      downloadDocument(doc);
                      addNotification({ title: 'Assembly list generated', message: doc.summary, type: 'success' });
                    } catch (e) {
                      addNotification({ title: 'Assembly list failed', message: e instanceof Error ? e.message : 'error', type: 'error' });
                    } finally {
                      setDocsBusy(null);
                    }
                  }}
                  disabled={docsBusy !== null || selectedOrderKeys.size === 0}
                  className="px-4 py-2 rounded-lg bg-accent-green/20 text-accent-green border border-accent-green/40 text-sm font-medium flex items-center gap-1.5 disabled:opacity-40"
                >
                  {docsBusy === 'assembly' ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileDown className="w-4 h-4" />}
                  Assembly list PDF
                </button>
                <button
                  onClick={async () => {
                    const selected = (await db.marketplaceOrders.where('connectionId').equals(docsConnectionId).toArray())
                      .filter((o) => selectedOrderKeys.has(o.recordKey));
                    if (selected.length === 0) {
                      addNotification({ title: 'No orders selected', message: 'Select at least one pulled order.', type: 'warning' });
                      return;
                    }
                    setDocsBusy('csv');
                    try {
                      const doc = generatePostingCsv(selected, { batchRef: batchRef.trim() || undefined });
                      downloadDocument(doc);
                      addNotification({ title: 'Posting CSV generated', message: doc.summary, type: 'success' });
                    } catch (e) {
                      addNotification({ title: 'CSV generation failed', message: e instanceof Error ? e.message : 'error', type: 'error' });
                    } finally {
                      setDocsBusy(null);
                    }
                  }}
                  disabled={docsBusy !== null || selectedOrderKeys.size === 0}
                  className="px-4 py-2 rounded-lg bg-accent-yellow/20 text-accent-yellow border border-accent-yellow/40 text-sm font-medium flex items-center gap-1.5 disabled:opacity-40"
                >
                  {docsBusy === 'csv' ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileSpreadsheet className="w-4 h-4" />}
                  Posting CSV
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* ─── Ops tab ─── */}
      {tab === 'ops' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="p-4 rounded-xl border border-white/10 bg-white/[0.03] space-y-3">
            <div className="font-semibold text-white text-sm flex items-center gap-2"><CircleDot className="w-4 h-4 text-accent-yellow" /> Gateway posture</div>
            <div className="grid grid-cols-3 gap-2 text-xs">
              {(Object.keys(MARKETPLACE_LABELS) as MarketplaceId[]).map((m) => {
                const s = rateLimiter.status(m);
                const b = circuitBreaker.state(m);
                return (
                  <div key={m} className="p-2 rounded-lg bg-black/30 border border-white/10">
                    <div className="text-white font-medium">{MARKETPLACE_LABELS[m]}</div>
                    <div className="text-text-secondary mt-1">rate: {Math.floor(s.available)}/{s.burst} req</div>
                    <div className={b.state === 'closed' ? 'text-accent-green' : b.state === 'open' ? 'text-accent-red' : 'text-accent-yellow'}>
                      breaker: {b.state}
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="text-[11px] text-text-secondary">
              Ozon sample bucket {Math.floor(rl.available)}/{rl.burst} per {rl.windowMs / 1000}s · breaker failures: {breaker.failures}
            </div>
          </div>

          <div className="p-4 rounded-xl border border-white/10 bg-white/[0.03] space-y-2">
            <div className="font-semibold text-white text-sm flex items-center gap-2"><Clock className="w-4 h-4 text-accent-sky" /> Push queue (outbound, idempotent)</div>
            <div className="max-h-48 overflow-y-auto space-y-1">
              {(pushEvents ?? []).length === 0 && <div className="text-xs text-text-secondary py-4 text-center">Queue empty.</div>}
              {(pushEvents ?? []).map((ev: MarketplaceEventRow) => (
                <div key={ev.eventId} className="flex items-center justify-between text-xs px-2 py-1.5 rounded bg-black/30 border border-white/5">
                  <span className="font-mono truncate max-w-[55%]">{ev.op} · {String(ev.payload.orderId ?? ev.payload.posting_number ?? '')}</span>
                  <span className={ev.status === 'done' ? 'text-accent-green' : ev.status === 'dead' ? 'text-accent-red' : 'text-accent-yellow'}>
                    {ev.status}{ev.attempts ? ` (${ev.attempts})` : ''}
                  </span>
                </div>
              ))}
            </div>
          </div>

          <div className="p-4 rounded-xl border border-white/10 bg-white/[0.03] lg:col-span-2">
            <div className="font-semibold text-white text-sm mb-2 flex items-center gap-2"><Terminal className="w-4 h-4 text-accent-green" /> Sync log</div>
            <div className="max-h-64 overflow-y-auto space-y-1 font-mono text-[11px]">
              {(logs ?? []).length === 0 && <div className="text-text-secondary text-center py-4 font-sans">No sync operations yet.</div>}
              {(logs ?? []).map((l: MarketplaceSyncLogRow, i: number) => (
                <div key={`${l.createdAt}-${i}`} className="flex items-start gap-2 px-2 py-1 rounded bg-black/30 border border-white/5">
                  <span className="text-text-secondary shrink-0">{new Date(l.createdAt).toLocaleTimeString()}</span>
                  <span className={`shrink-0 ${l.status === 'success' ? 'text-accent-green' : l.status === 'partial' ? 'text-accent-yellow' : 'text-accent-red'}`}>
                    {l.direction.toUpperCase()}
                  </span>
                  <span className="text-text-secondary shrink-0">{l.marketplace}</span>
                  <span className="text-white truncate">{l.message}</span>
                </div>
              ))}
            </div>
          </div>

          <div className="p-4 rounded-xl border border-white/10 bg-white/[0.03] lg:col-span-2">
            <div className="font-semibold text-white text-sm mb-2 flex items-center gap-2"><EyeOff className="w-4 h-4 text-accent-sky" /> Gateway audit tail (secrets redacted)</div>
            <div className="space-y-1 font-mono text-[11px]">
              {auditTail.length === 0 && <div className="text-text-secondary text-center py-3 font-sans">No gateway calls recorded yet.</div>}
              {auditTail.map((a, i) => (
                <div key={i} className="flex items-center gap-2 px-2 py-1 rounded bg-black/30 border border-white/5">
                  <span className="text-text-secondary">{a.ts.slice(11, 19)}</span>
                  <span className="text-white">{a.marketplace}</span>
                  <span>{a.method} {a.path}</span>
                  <span className={a.ok ? 'text-accent-green' : 'text-accent-red'}>{a.httpStatus ?? a.outcome}</span>
                  <span className="text-text-secondary">{a.durationMs}ms ×{a.attempt}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
