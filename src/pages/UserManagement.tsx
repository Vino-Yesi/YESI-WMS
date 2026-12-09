import { useState, useEffect, useCallback, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { db, logAction } from '@/lib/db';
import { useAuth } from '@/lib/auth';
import { hashPasswordLocal } from '@/lib/security';
import { supabase, WMS_TENANT_CODE } from '@/lib/supabase';
import {
  Users, Plus, Shield, User, Trash2, X, UserCog, ScrollText, Clock, Pencil, KeyRound, Check,
  Send, Link2, Unlink, Bot, Loader2, Phone, Smartphone, ShieldCheck, Wallet,
} from 'lucide-react';
import {
  saveTelegramBotConfig,
  clearTelegramBotConfig,
  getTelegramBotConfigStatus,
  testTelegramBot,
  generateTelegramLinkCode,
  pollTelegramLink,
  unlinkTelegramChat,
  listTelegramLinks,
} from '@/lib/telegram/bot';
import {
  getTelegramGatewayStatus,
  saveTelegramGatewayConfig,
  clearTelegramGatewayConfig,
  probeGatewayAbility,
  revokeGatewayRequest,
} from '@/lib/telegram/gateway';
import { db as wmsDb } from '@/lib/db';
import { getActiveServerSessionToken } from '@/lib/supabase';
import type { TelegramLinkRow } from '@/lib/db';
import type { User as UserType, AuditLog } from '@/lib/db';

type Role = 'admin' | 'operator' | 'supervisor';

export default function UserManagement() {
  const { isAdmin, user: currentUser } = useAuth();
  const [tab, setTab] = useState<'users' | 'logs' | 'telegram' | 'gateway'>('users');
  const [users, setUsers] = useState<UserType[]>([]);
  const [logs, setLogs] = useState<AuditLog[]>([]);
  const [showAddForm, setShowAddForm] = useState(false);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editForm, setEditForm] = useState({ displayName: '', role: 'operator' as Role, password: '' });
  const [newUser, setNewUser] = useState({
    username: '',
    password: '',
    displayName: '',
    role: 'operator' as Role,
  });
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const operatorName = currentUser?.displayName || currentUser?.username || 'admin';

  const loadUsers = useCallback(async () => {
    const items = await db.users.toArray();
    setUsers(items.sort((a, b) => a.username.localeCompare(b.username)));
  }, []);

  const loadLogs = useCallback(async () => {
    const items = await db.auditLogs.reverse().limit(150).toArray();
    setLogs(items);
  }, []);

  useEffect(() => {
    loadUsers();
    loadLogs();
  }, [loadUsers, loadLogs]);

  useEffect(() => {
    if (!message) return;
    const t = setTimeout(() => setMessage(null), 4000);
    return () => clearTimeout(t);
  }, [message]);

  const handleAddUser = async () => {
    if (!newUser.username.trim() || !newUser.password.trim()) {
      setMessage({ type: 'error', text: 'Username and password are required' });
      return;
    }
    if (newUser.password.trim().length < 4) {
      setMessage({ type: 'error', text: 'Password must be at least 4 characters' });
      return;
    }

    const existing = await db.users.where({ username: newUser.username.trim() }).first();
    if (existing) {
      setMessage({ type: 'error', text: 'Username already exists' });
      return;
    }

    try {
      const hashedPassword = await hashPasswordLocal(newUser.password);
      await db.users.add({
        username: newUser.username.trim(),
        password: hashedPassword,
        role: newUser.role,
        displayName: newUser.displayName.trim() || newUser.username.trim(),
        createdAt: new Date().toISOString(),
      });
      void supabase.rpc('wms_upsert_user_secure', {
        p_username: newUser.username.trim(),
        p_display_name: newUser.displayName.trim() || newUser.username.trim(),
        p_role: newUser.role,
        p_password: newUser.password,
        p_operator: operatorName,
        p_tenant_code: WMS_TENANT_CODE,
      });
      await logAction(
        'USER_CREATE',
        `Created ${newUser.username} (${newUser.role})`,
        operatorName,
      );
      setMessage({ type: 'success', text: `User ${newUser.username} created` });
      setNewUser({ username: '', password: '', displayName: '', role: 'operator' });
      setShowAddForm(false);
      loadUsers();
      loadLogs();
    } catch {
      setMessage({ type: 'error', text: 'Failed to create user' });
    }
  };

  const startEdit = (u: UserType) => {
    if (u.id == null) return;
    setEditingId(u.id);
    setEditForm({
      displayName: u.displayName || u.username,
      role: u.role,
      password: '',
    });
    setShowAddForm(false);
  };

  const handleSaveEdit = async () => {
    if (editingId == null) return;
    const target = users.find((u) => u.id === editingId);
    if (!target) return;

    const updates: Partial<UserType> = {
      displayName: editForm.displayName.trim() || target.username,
      role: editForm.role,
    };
    if (editForm.password.trim()) {
      if (editForm.password.trim().length < 4) {
        setMessage({ type: 'error', text: 'Password must be at least 4 characters' });
        return;
      }
      updates.password = await hashPasswordLocal(editForm.password.trim());
    }

    // Prevent locking yourself out of admin
    if (
      target.username === currentUser?.username &&
      target.role === 'admin' &&
      editForm.role !== 'admin'
    ) {
      setMessage({ type: 'error', text: 'You cannot remove your own admin role' });
      return;
    }

    try {
      await db.users.update(editingId, updates);
      void supabase.rpc('wms_upsert_user_secure', {
        p_username: target.username,
        p_display_name: editForm.displayName.trim() || target.username,
        p_role: editForm.role,
        p_password: editForm.password.trim() || null,
        p_operator: operatorName,
        p_tenant_code: WMS_TENANT_CODE,
      });
      await logAction(
        'USER_UPDATE',
        `Updated ${target.username}: role=${editForm.role}${editForm.password ? ', password reset' : ''}`,
        operatorName,
      );
      setMessage({ type: 'success', text: `User ${target.username} updated` });
      setEditingId(null);
      loadUsers();
      loadLogs();
    } catch {
      setMessage({ type: 'error', text: 'Failed to update user' });
    }
  };

  const handleDeleteUser = async (id: number | undefined, username: string) => {
    if (!id) return;
    if (username === 'admin') {
      setMessage({ type: 'error', text: 'Cannot delete the default admin account' });
      return;
    }
    if (username === currentUser?.username) {
      setMessage({ type: 'error', text: 'Cannot delete your own account' });
      return;
    }
    if (!window.confirm(`Delete user “${username}”? This cannot be undone.`)) return;

    try {
      await db.users.delete(id);
      await logAction('USER_DELETE', `Deleted user ${username}`, operatorName);
      setMessage({ type: 'success', text: `User ${username} deleted` });
      if (editingId === id) setEditingId(null);
      loadUsers();
      loadLogs();
    } catch {
      setMessage({ type: 'error', text: 'Failed to delete user' });
    }
  };

  const getRoleIcon = (role: string) => {
    if (role === 'admin') return <Shield className="w-4 h-4 text-accent-sky" />;
    if (role === 'supervisor') return <UserCog className="w-4 h-4 text-accent-yellow" />;
    return <User className="w-4 h-4 text-text-secondary" />;
  };

  const getRoleBg = (role: string) => {
    if (role === 'admin') return 'bg-accent-sky/20';
    if (role === 'supervisor') return 'bg-accent-yellow/20';
    return 'bg-white/[0.05]';
  };

  const getRoleBadgeStyle = (role: string) => {
    if (role === 'admin') return 'bg-accent-sky/20 text-accent-sky';
    if (role === 'supervisor') return 'bg-accent-yellow/20 text-accent-yellow';
    return 'bg-white/[0.05] text-text-secondary';
  };

  // ─── Telegram 2FA (bot-delivered login codes) ─────────────────────────────
  const [tgToken, setTgToken] = useState('');
  const [tgEnforce, setTgEnforce] = useState(false);
  const [tgApiBase, setTgApiBase] = useState('');
  const [tgStatus, setTgStatus] = useState<{ configured: boolean; fingerprintMasked?: string; enforce?: boolean; apiBaseUrl?: string } | null>(null);
  const [tgMsg, setTgMsg] = useState<{ kind: 'ok' | 'err' | 'info'; text: string } | null>(null);
  const [tgBusy, setTgBusy] = useState(false);
  const [tgLinks, setTgLinks] = useState<TelegramLinkRow[]>([]);
  const [tgLinking, setTgLinking] = useState<{ username: string; code: string } | null>(null);

  const loadTelegram = useCallback(async () => {
    setTgStatus(await getTelegramBotConfigStatus());
    setTgLinks(await listTelegramLinks());
  }, []);

  useEffect(() => {
    if (isAdmin) void loadTelegram();
  }, [isAdmin, loadTelegram]);

  const handleSaveBotConfig = async () => {
    if (!tgToken.trim()) {
      setTgMsg({ kind: 'err', text: 'Paste the BotFather token first.' });
      return;
    }
    setTgBusy(true);
    try {
      const probe = await testTelegramBot({ token: tgToken.trim(), apiBaseUrl: tgApiBase.trim() || undefined });
      if (!probe.ok) {
        setTgMsg({ kind: 'err', text: `Probe failed: ${probe.message}` });
        return;
      }
      const { fingerprintMasked } = await saveTelegramBotConfig({
        token: tgToken.trim(),
        enforce: tgEnforce,
        apiBaseUrl: tgApiBase.trim() || undefined,
        botUsername: probe.botUsername,
        operator: currentUser?.username || 'admin',
      });
      setTgMsg({ kind: 'ok', text: `Sealed ${fingerprintMasked} — bot @${probe.botUsername} verified.` });
      setTgToken('');
      await loadTelegram();
    } catch (e) {
      setTgMsg({ kind: 'err', text: e instanceof Error ? e.message : 'Save failed.' });
    } finally {
      setTgBusy(false);
    }
  };

  const handleClearBotConfig = async () => {
    setTgBusy(true);
    try {
      await clearTelegramBotConfig(currentUser?.username || 'admin');
      setTgMsg({ kind: 'info', text: 'Bot token wiped.' });
      await loadTelegram();
    } finally {
      setTgBusy(false);
    }
  };

  const handleLinkChat = async (username: string) => {
    setTgBusy(true);
    setTgMsg(null);
    // hoisted so catch/finally can reference the attempt's code — `code` is
    // try-block-scoped and referencing it there throws ReferenceError
    // (surfaced as UNHANDLED_REJECTION and left tgBusy stuck).
    let attemptCode: string | null = null;
    try {
      const code = await generateTelegramLinkCode(username, currentUser?.username || 'admin');
      attemptCode = code;
      setTgLinking({ username, code });
      const row = await pollTelegramLink(username, currentUser?.username || 'admin', {
        deadlineMs: 90_000,
        // v3.2 fix: cancel by the attempt's unique code, not the username —
        // the old username-based check never fired for the same operator, so
        // re-clicks stacked concurrent poll loops that stole each other's
        // Bot API updates (first reader pops the batch) and the fresh
        // /start code was silently discarded by a zombie loop.
        isCancelled: () => tgLinkingRef.current?.code !== code,
      });
      const stale = tgLinkingRef.current?.code !== code;
      if (stale) return; // a newer attempt owns the UI — don't clobber its state
      if (row) {
        setTgMsg({ kind: 'ok', text: `Linked “${row.chatName}” for ${username}.` });
      } else {
        setTgMsg({ kind: 'err', text: `No /start ${code} message arrived within 90 s — try again.` });
      }
      setTgLinking(null);
      await loadTelegram();
    } catch (e) {
      if (tgLinkingRef.current?.code === attemptCode) {
        setTgMsg({ kind: 'err', text: e instanceof Error ? e.message : 'Link failed.' });
        setTgLinking(null);
      }
    } finally {
      if (tgLinkingRef.current?.code === attemptCode) setTgBusy(false);
    }
  };

  const tgLinkingRef = useRef<{ username: string; code: string } | null>(null);
  useEffect(() => {
    tgLinkingRef.current = tgLinking;
  }, [tgLinking]);

  const handleUnlinkChat = async (username: string) => {
    await unlinkTelegramChat(username, currentUser?.username || 'admin');
    await loadTelegram();
    setTgMsg({ kind: 'info', text: `Unlinked Telegram chat for ${username}.` });
  };

  // ─── Telegram Gateway (phone-number sign-in) ───────────────────────────────
  const [gwToken, setGwToken] = useState('');
  const [gwApiBase, setGwApiBase] = useState('');
  const [gwSender, setGwSender] = useState('');
  const [gwStatus, setGwStatus] = useState<{
    configured: boolean;
    fingerprintMasked?: string;
    apiBaseUrl?: string;
    senderUsername?: string;
    configuredAt?: string;
    configuredBy?: string;
  } | null>(null);
  const [gwProbePhone, setGwProbePhone] = useState('');
  const [gwMsg, setGwMsg] = useState<{ kind: 'ok' | 'err' | 'info'; text: string } | null>(null);
  const [gwBusy, setGwBusy] = useState(false);
  const [phoneDraft, setPhoneDraft] = useState<Record<string, string>>({});
  const [phoneMsg, setPhoneMsg] = useState<{ username: string; kind: 'ok' | 'err'; text: string } | null>(null);
  const [gatewayPilot, setGatewayPilot] = useState<{ username: string; phone_number: string } | null>(null);

  const loadGateway = useCallback(async () => {
    setGwStatus(await getTelegramGatewayStatus());
  }, []);

  useEffect(() => {
    if (!isAdmin) return;
    void loadGateway();
    void (async () => {
      try {
        const { data } = await supabase.rpc('wms_provision_gateway_pilot', {
          p_tenant_code: WMS_TENANT_CODE,
          p_phone: '+971 52 446 8664',
        });
        const row = data as { ok?: boolean; username?: string; phone_number?: string } | null;
        if (row?.ok && row.username && row.phone_number) {
          setGatewayPilot({ username: row.username, phone_number: row.phone_number });
        }
      } catch {
        // offline / unconfigured — the panel simply shows nothing to report
      }
    })();
  }, [isAdmin, loadGateway]);

  const handleSaveGateway = async () => {
    if (!gwToken.trim()) {
      setGwMsg({ kind: 'err', text: 'Paste the Gateway access token from core.telegram.org/gateway first.' });
      return;
    }
    setGwBusy(true);
    try {
      const { fingerprintMasked } = await saveTelegramGatewayConfig({
        token: gwToken.trim(),
        apiBaseUrl: gwApiBase.trim() || undefined,
        senderUsername: gwSender.trim() || undefined,
        operator: currentUser?.username || 'admin',
      });
      setGwMsg({ kind: 'ok', text: `Sealed ${fingerprintMasked}. Phone sign-in is now available on this device.` });
      setGwToken('');
      await loadGateway();
    } catch (e) {
      setGwMsg({ kind: 'err', text: e instanceof Error ? e.message : 'Seal failed.' });
    } finally {
      setGwBusy(false);
    }
  };

  const handleClearGateway = async () => {
    setGwBusy(true);
    try {
      await clearTelegramGatewayConfig(currentUser?.username || 'admin');
      setGwMsg({ kind: 'info', text: 'Gateway token wiped. Phone sign-in is disabled on this device.' });
      await loadGateway();
    } finally {
      setGwBusy(false);
    }
  };

  const handleProbeGateway = async () => {
    if (!gwProbePhone.trim()) {
      setGwMsg({ kind: 'err', text: 'Enter a number to probe, e.g. +971 52 446 8664.' });
      return;
    }
    setGwBusy(true);
    try {
      const probe = await probeGatewayAbility({
        phone: gwProbePhone,
        token: gwToken.trim() || undefined,
        apiBaseUrl: gwApiBase.trim() || undefined,
      });
      setGwMsg({
        kind: probe.ok ? 'ok' : 'err',
        text: probe.requestCost
          ? `${probe.message} Reported cost: ${probe.requestCost}.`
          : probe.message,
      });
    } catch (e) {
      setGwMsg({ kind: 'err', text: e instanceof Error ? e.message : 'Probe failed.' });
    } finally {
      setGwBusy(false);
    }
  };

  /**
   * Enrol (or clear) an operator's phone number. Cloud RPC first — it normalises
   * to E.164, enforces one-number-per-operator and writes the audit row. The
   * local mirror is updated so an offline device shows the binding too.
   */
  const handleSavePhone = async (username: string) => {
    const raw = (phoneDraft[username] ?? '').trim();
    setPhoneMsg(null);
    if (!raw) {
      setPhoneMsg({ username, kind: 'err', text: 'Enter a number, e.g. +971 52 446 8664.' });
      return;
    }
    setGwBusy(true);
    try {
      const { data, error } = await supabase.rpc('wms_enrol_user_phone', {
        p_session_token: getActiveServerSessionToken() ?? '',
        p_tenant_code: WMS_TENANT_CODE,
        p_username: username,
        p_phone: raw,
        p_warehouse_code: null,
        p_device_id: null,
      });
      const row = data as { ok?: boolean; phone_number?: string; error?: string } | null;
      if (error || !row?.ok) {
        setPhoneMsg({
          username,
          kind: 'err',
          text: row?.error ?? error?.message ?? 'Enrolment refused.',
        });
        return;
      }
      const e164 = row.phone_number ?? raw;
      const local = await wmsDb.users.where('username').equals(username.toLowerCase()).first();
      if (local?.id != null) await wmsDb.users.update(local.id, { phone: e164 });
      setPhoneMsg({ username, kind: 'ok', text: `Enrolled ${e164} — Telegram Gateway login enabled.` });
      setPhoneDraft((s) => ({ ...s, [username]: '' }));
    } catch (e) {
      setPhoneMsg({ username, kind: 'err', text: e instanceof Error ? e.message : 'Enrolment failed.' });
    } finally {
      setGwBusy(false);
    }
  };

  const handleClearPhone = async (username: string) => {
    setGwBusy(true);
    try {
      const { data } = await supabase.rpc('wms_enrol_user_phone', {
        p_session_token: getActiveServerSessionToken() ?? '',
        p_tenant_code: WMS_TENANT_CODE,
        p_username: username,
        p_phone: '',
        p_warehouse_code: null,
        p_device_id: null,
      });
      const row = data as { ok?: boolean; error?: string } | null;
      const local = await wmsDb.users.where('username').equals(username.toLowerCase()).first();
      if (local?.id != null) await wmsDb.users.update(local.id, { phone: null });
      setPhoneMsg({
        username,
        kind: row?.ok ? 'ok' : 'err',
        text: row?.ok ? 'Phone number cleared.' : row?.error ?? 'Could not clear the number.',
      });
    } finally {
      setGwBusy(false);
    }
  };

  if (!isAdmin) {
    return (
      <div className="glass-panel rounded-lg p-8 text-center max-w-md mx-auto mt-12">
        <Shield className="w-10 h-10 text-accent-red mx-auto mb-3" />
        <h2 className="text-lg font-semibold text-text-primary">Access Denied</h2>
        <p className="text-sm text-text-secondary mt-1">
          Admin privileges are required to manage users.
        </p>
      </div>
    );
  }

  return (
    <div className="max-w-5xl mx-auto">
      <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-text-primary flex items-center gap-2">
            <Users className="w-6 h-6 text-accent-sky" />
            User Management
          </h1>
          <p className="text-sm text-text-secondary mt-1">
            Create operators, assign roles, reset passwords, review audit logs
          </p>
        </div>
        {tab === 'users' && (
          <button
            type="button"
            onClick={() => {
              setShowAddForm((v) => !v);
              setEditingId(null);
            }}
            className="px-3 py-2 rounded-lg text-xs font-semibold bg-accent-sky text-void flex items-center gap-1.5"
          >
            <Plus className="w-3.5 h-3.5" />
            Add user
          </button>
        )}
      </div>

      {message && (
        <div
          className={`mb-4 text-xs rounded-md px-3 py-2 border ${
            message.type === 'success'
              ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-400'
              : 'bg-rose-500/10 border-rose-500/20 text-rose-400'
          }`}
        >
          {message.text}
        </div>
      )}

      <div className="flex gap-2 mb-4">
        <button
          type="button"
          onClick={() => setTab('users')}
          className={`px-4 py-2 rounded-md text-xs font-semibold transition-all flex items-center gap-1.5 ${
            tab === 'users'
              ? 'bg-accent-sky/20 text-accent-sky border border-accent-sky/30'
              : 'bg-white/[0.02] text-text-secondary border border-white/[0.06]'
          }`}
        >
          <Users className="w-3.5 h-3.5" />
          Users ({users.length})
        </button>
        <button
          type="button"
          onClick={() => {
            setTab('logs');
            loadLogs();
          }}
          className={`px-4 py-2 rounded-md text-xs font-semibold transition-all flex items-center gap-1.5 ${
            tab === 'logs'
              ? 'bg-accent-sky/20 text-accent-sky border border-accent-sky/30'
              : 'bg-white/[0.02] text-text-secondary border border-white/[0.06]'
          }`}
        >
          <ScrollText className="w-3.5 h-3.5" />
          Audit logs
        </button>
        <button
          type="button"
          onClick={() => {
            setTab('telegram');
            void loadTelegram();
          }}
          className={`px-4 py-2 rounded-md text-xs font-semibold transition-all flex items-center gap-1.5 ${
            tab === 'telegram'
              ? 'bg-accent-sky/20 text-accent-sky border border-accent-sky/30'
              : 'bg-white/[0.02] text-text-secondary border border-white/[0.06]'
          }`}
        >
          <Send className="w-3.5 h-3.5" />
          Telegram 2FA
        </button>
        <button
          type="button"
          onClick={() => {
            setTab('gateway');
            void loadGateway();
          }}
          className={`px-4 py-2 rounded-md text-xs font-semibold transition-all flex items-center gap-1.5 ${
            tab === 'gateway'
              ? 'bg-accent-green/20 text-accent-green border border-accent-green/30'
              : 'bg-white/[0.02] text-text-secondary border border-white/[0.06]'
          }`}
        >
          <Smartphone className="w-3.5 h-3.5" />
          Phone sign-in
        </button>
      </div>

      <AnimatePresence mode="wait">
        {tab === 'users' && (
          <motion.div
            key="users"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            className="space-y-4"
          >
            {showAddForm && (
              <div className="glass-panel rounded-xl p-4 border border-accent-sky/20 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-white">New user</h3>
                  <button type="button" onClick={() => setShowAddForm(false)} className="p-1 hover:bg-white/5 rounded">
                    <X className="w-4 h-4 text-text-secondary" />
                  </button>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="text-[10px] uppercase text-text-secondary">Username</label>
                    <input
                      className="mt-1 w-full rounded-lg bg-white/[0.04] border border-white/10 px-3 py-2 text-sm text-white"
                      value={newUser.username}
                      onChange={(e) => setNewUser((s) => ({ ...s, username: e.target.value }))}
                      autoComplete="off"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] uppercase text-text-secondary">Password</label>
                    <input
                      type="password"
                      className="mt-1 w-full rounded-lg bg-white/[0.04] border border-white/10 px-3 py-2 text-sm text-white"
                      value={newUser.password}
                      onChange={(e) => setNewUser((s) => ({ ...s, password: e.target.value }))}
                      autoComplete="new-password"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] uppercase text-text-secondary">Display name</label>
                    <input
                      className="mt-1 w-full rounded-lg bg-white/[0.04] border border-white/10 px-3 py-2 text-sm text-white"
                      value={newUser.displayName}
                      onChange={(e) => setNewUser((s) => ({ ...s, displayName: e.target.value }))}
                    />
                  </div>
                  <div>
                    <label className="text-[10px] uppercase text-text-secondary">Role</label>
                    <select
                      className="mt-1 w-full rounded-lg bg-white/[0.04] border border-white/10 px-3 py-2 text-sm text-white"
                      value={newUser.role}
                      onChange={(e) => setNewUser((s) => ({ ...s, role: e.target.value as Role }))}
                    >
                      <option value="operator">Operator</option>
                      <option value="supervisor">Supervisor</option>
                      <option value="admin">Admin</option>
                    </select>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleAddUser}
                  className="px-4 py-2 rounded-lg bg-accent-sky text-void text-xs font-semibold"
                >
                  Create user
                </button>
              </div>
            )}

            <div className="glass-panel rounded-xl overflow-hidden border border-white/[0.06]">
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-text-secondary uppercase tracking-wider border-b border-white/[0.06] text-[10px]">
                      <th className="text-left py-2.5 px-3">User</th>
                      <th className="text-left py-2.5 px-3">Role</th>
                      <th className="text-left py-2.5 px-3 hidden sm:table-cell">Created</th>
                      <th className="text-right py-2.5 px-3">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {users.map((u) => (
                      <tr key={u.id} className="border-b border-white/[0.04] hover:bg-white/[0.02] align-top">
                        <td className="py-2.5 px-3">
                          <div className="flex items-center gap-2">
                            <div className={`w-8 h-8 rounded-lg flex items-center justify-center ${getRoleBg(u.role)}`}>
                              {getRoleIcon(u.role)}
                            </div>
                            <div>
                              <div className="font-medium text-white">{u.displayName}</div>
                              <div className="font-mono text-[10px] text-text-secondary">@{u.username}</div>
                            </div>
                          </div>
                          {editingId === u.id && (
                            <div className="mt-3 space-y-2 max-w-sm rounded-lg border border-white/10 bg-white/[0.03] p-3">
                              <div>
                                <label className="text-[10px] text-text-secondary">Display name</label>
                                <input
                                  className="mt-0.5 w-full rounded-md bg-black/30 border border-white/10 px-2 py-1.5 text-xs text-white"
                                  value={editForm.displayName}
                                  onChange={(e) => setEditForm((s) => ({ ...s, displayName: e.target.value }))}
                                />
                              </div>
                              <div>
                                <label className="text-[10px] text-text-secondary">Role</label>
                                <select
                                  className="mt-0.5 w-full rounded-md bg-black/30 border border-white/10 px-2 py-1.5 text-xs text-white"
                                  value={editForm.role}
                                  onChange={(e) => setEditForm((s) => ({ ...s, role: e.target.value as Role }))}
                                >
                                  <option value="operator">Operator</option>
                                  <option value="supervisor">Supervisor</option>
                                  <option value="admin">Admin</option>
                                </select>
                              </div>
                              <div>
                                <label className="text-[10px] text-text-secondary flex items-center gap-1">
                                  <KeyRound className="w-3 h-3" /> New password (optional)
                                </label>
                                <input
                                  type="password"
                                  className="mt-0.5 w-full rounded-md bg-black/30 border border-white/10 px-2 py-1.5 text-xs text-white"
                                  value={editForm.password}
                                  onChange={(e) => setEditForm((s) => ({ ...s, password: e.target.value }))}
                                  placeholder="Leave blank to keep"
                                  autoComplete="new-password"
                                />
                              </div>
                              <div className="flex gap-2 pt-1">
                                <button
                                  type="button"
                                  onClick={handleSaveEdit}
                                  className="px-2.5 py-1.5 rounded-md bg-accent-sky text-void text-[10px] font-semibold flex items-center gap-1"
                                >
                                  <Check className="w-3 h-3" /> Save
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setEditingId(null)}
                                  className="px-2.5 py-1.5 rounded-md border border-white/10 text-[10px] text-text-secondary"
                                >
                                  Cancel
                                </button>
                              </div>
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 px-3">
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold capitalize ${getRoleBadgeStyle(u.role)}`}>
                            {u.role}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 text-text-secondary hidden sm:table-cell whitespace-nowrap">
                          {u.createdAt ? new Date(u.createdAt).toLocaleDateString() : '—'}
                        </td>
                        <td className="py-2.5 px-3 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => startEdit(u)}
                            className="inline-flex p-1.5 rounded-md hover:bg-white/5 text-text-secondary hover:text-accent-sky"
                            title="Edit"
                          >
                            <Pencil className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteUser(u.id, u.username)}
                            className="inline-flex p-1.5 rounded-md hover:bg-white/5 text-text-secondary hover:text-rose-400"
                            title="Delete"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {users.length === 0 && (
                <p className="text-xs text-text-secondary text-center py-8">No users yet</p>
              )}
            </div>

            <p className="text-[10px] text-text-secondary">
              Roles: <strong className="text-white/70">admin</strong> — full access including this page ·{' '}
              <strong className="text-white/70">supervisor</strong> — operations oversight ·{' '}
              <strong className="text-white/70">operator</strong> — floor workflows
            </p>
          </motion.div>
        )}

        {tab === 'telegram' && (
          <motion.div
            key="telegram"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            className="glass-panel rounded-xl border border-white/[0.06] p-4 space-y-4"
          >
            <div className="flex items-center gap-2">
              <Send className="w-4 h-4 text-accent-sky" />
              <h3 className="text-sm font-semibold text-text-primary">Telegram bot 2FA — one-time login codes</h3>
              {tgStatus?.configured && (
                <span className="ml-auto text-[10px] px-2 py-0.5 rounded-full bg-accent-green/15 text-accent-green font-mono">
                  token {tgStatus.fingerprintMasked} {tgStatus.enforce ? '· enforce' : '· fail-open'}
                </span>
              )}
            </div>

            <p className="text-[11px] text-text-secondary">
              Operators with a linked chat receive a 6-digit code from the bot after their password verifies —
              exactly like a TS-WMS code bot. Uses the free Bot API from the browser (long polling, no webhook,
              no server) — $0/month. The token is sealed AES-GCM-256 and only a masked fingerprint is kept.
              Delivery failure fails open (audited) unless <strong className="text-white/70">enforce</strong> is set.
            </p>

            <div className="grid grid-cols-1 md:grid-cols-[2fr_1fr_auto_auto] gap-2 items-end">
              <div>
                <label className="text-[10px] uppercase tracking-widest text-text-secondary block mb-1">BotFather token (sealed on save)</label>
                <input
                  type="password"
                  value={tgToken}
                  onChange={(e) => setTgToken(e.target.value)}
                  placeholder="123456:AAEx…"
                  className="w-full bg-black/40 border border-white/15 rounded-lg px-3 py-2 text-sm font-mono"
                />
              </div>
              <div>
                <label className="text-[10px] uppercase tracking-widest text-text-secondary block mb-1">API base override (optional)</label>
                <input
                  value={tgApiBase}
                  onChange={(e) => setTgApiBase(e.target.value)}
                  placeholder="https://api.telegram.org"
                  className="w-full bg-black/40 border border-white/15 rounded-lg px-3 py-2 text-sm font-mono"
                />
              </div>
              <label className="flex items-center gap-1.5 text-xs text-text-secondary pb-2">
                <input type="checkbox" checked={tgEnforce} onChange={(e) => setTgEnforce(e.target.checked)} className="accent-sky-400" />
                enforce
              </label>
              <div className="flex gap-2 pb-0.5">
                <button
                  type="button"
                  onClick={handleSaveBotConfig}
                  disabled={tgBusy}
                  className="px-3 py-2 rounded-lg text-xs font-semibold bg-accent-sky/20 text-accent-sky border border-accent-sky/30 hover:bg-accent-sky/30 disabled:opacity-40 flex items-center gap-1.5"
                >
                  {tgBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
                  Probe &amp; seal
                </button>
                {tgStatus?.configured && (
                  <button
                    type="button"
                    onClick={handleClearBotConfig}
                    disabled={tgBusy}
                    className="px-3 py-2 rounded-lg text-xs font-semibold bg-accent-red/15 text-accent-red border border-accent-red/30 hover:bg-accent-red/25 disabled:opacity-40"
                  >
                    Wipe
                  </button>
                )}
              </div>
            </div>

            {tgMsg && (
              <p className={`text-[11px] ${tgMsg.kind === 'ok' ? 'text-accent-green' : tgMsg.kind === 'err' ? 'text-accent-red' : 'text-text-secondary'}`}>
                {tgMsg.text}
              </p>
            )}

            <div className="border border-white/[0.06] rounded-xl overflow-hidden">
              <div className="px-3 py-2 border-b border-white/[0.06] flex items-center gap-2 bg-white/[0.02]">
                <Bot className="w-3.5 h-3.5 text-accent-sky" />
                <span className="text-xs font-semibold text-text-primary">Operator chats ({tgLinks.length} linked)</span>
              </div>
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-text-secondary border-b border-white/[0.06]">
                    <th className="px-3 py-2 font-medium">Operator</th>
                    <th className="px-3 py-2 font-medium">Linked chat</th>
                    <th className="px-3 py-2 font-medium">Since</th>
                    <th className="px-3 py-2 font-medium text-right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {users.map((u) => {
                    const link = tgLinks.find((l) => l.username === u.username.toLowerCase());
                    const linking = tgLinking?.username === u.username;
                    return (
                      <tr key={String(u.id)} className="border-b border-white/[0.04] last:border-0">
                        <td className="px-3 py-2 text-text-primary font-mono">{u.username}</td>
                        <td className="px-3 py-2 text-text-secondary">
                          {linking ? (
                            <span className="inline-flex items-center gap-2 text-accent-sky">
                              <Loader2 className="w-3 h-3 animate-spin" />
                              send <span className="font-mono text-white">/start {tgLinking?.code}</span> to the bot in Telegram (90 s)…
                            </span>
                          ) : link ? (
                            <>
                              {link.chatName} <span className="font-mono text-white/40">({link.chatId})</span>
                            </>
                          ) : (
                            '—'
                          )}
                        </td>
                        <td className="px-3 py-2 text-text-secondary">{link ? link.linkedAt.slice(0, 16).replace('T', ' ') : '—'}</td>
                        <td className="px-3 py-2 text-right">
                          {linking ? null : link ? (
                            <button
                              type="button"
                              onClick={() => void handleUnlinkChat(u.username)}
                              className="inline-flex items-center gap-1 text-accent-red/80 hover:text-accent-red"
                            >
                              <Unlink className="w-3 h-3" /> Unlink
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => void handleLinkChat(u.username)}
                              disabled={tgBusy}
                              className="inline-flex items-center gap-1 text-accent-sky hover:text-accent-sky/80 disabled:opacity-40"
                            >
                              <Link2 className="w-3 h-3" /> Link chat
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {users.length === 0 && <p className="text-xs text-text-secondary text-center py-6">Create operators first.</p>}
            </div>
          </motion.div>
        )}

        {tab === 'gateway' && (
          <motion.div
            key="gateway"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            className="space-y-4"
          >
            <div className="glass-panel rounded-xl border border-white/[0.06] p-4 space-y-4">
              <div className="flex items-center gap-2">
                <Smartphone className="w-4 h-4 text-accent-green" />
                <h3 className="text-sm font-semibold text-text-primary">
                  Telegram Gateway — phone-number sign-in
                </h3>
                {gwStatus?.configured && (
                  <span className="ml-auto text-[10px] px-2 py-0.5 rounded-full bg-accent-green/15 text-accent-green font-mono">
                    token {gwStatus.fingerprintMasked}
                  </span>
                )}
              </div>

              <p className="text-[11px] text-text-secondary">
                Operators type a phone number on the login screen; Telegram delivers the code to the
                Telegram account registered on that number (gatewayapi.telegram.org). No bot chat link and no
                SMS gateway is involved. The code is <strong className="text-white/70">generated and verified by
                Telegram</strong> — the WMS never sees it. Seal the access token here for offline/edge
                deployments, or set <code className="font-mono text-white/70">TELEGRAM_GATEWAY_TOKEN</code> as a
                Supabase Edge secret to keep it server-side.
              </p>

              <div className="grid grid-cols-1 md:grid-cols-[1.4fr_1fr_1fr_auto] gap-2 items-end">
                <div>
                  <label className="text-[10px] uppercase tracking-widest text-text-secondary block mb-1">
                    Gateway access token (sealed on save)
                  </label>
                  <input
                    type="password"
                    value={gwToken}
                    onChange={(e) => setGwToken(e.target.value)}
                    placeholder="AAEFAAAA…"
                    className="w-full bg-black/40 border border-white/15 rounded-lg px-3 py-2 text-sm font-mono"
                  />
                </div>
                <div>
                  <label className="text-[10px] uppercase tracking-widest text-text-secondary block mb-1">
                    API base (optional)
                  </label>
                  <input
                    value={gwApiBase}
                    onChange={(e) => setGwApiBase(e.target.value)}
                    placeholder="https://gatewayapi.telegram.org"
                    className="w-full bg-black/40 border border-white/15 rounded-lg px-3 py-2 text-sm font-mono"
                  />
                </div>
                <div>
                  <label className="text-[10px] uppercase tracking-widest text-text-secondary block mb-1">
                    Sender channel (optional)
                  </label>
                  <input
                    value={gwSender}
                    onChange={(e) => setGwSender(e.target.value)}
                    placeholder="yesi_ae"
                    className="w-full bg-black/40 border border-white/15 rounded-lg px-3 py-2 text-sm font-mono"
                  />
                </div>
                <div className="flex gap-2 pb-0.5">
                  <button
                    type="button"
                    onClick={handleSaveGateway}
                    disabled={gwBusy}
                    className="px-3 py-2 rounded-lg text-xs font-semibold bg-accent-green/20 text-accent-green border border-accent-green/30 hover:bg-accent-green/30 disabled:opacity-40 flex items-center gap-1.5"
                  >
                    {gwBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ShieldCheck className="w-3.5 h-3.5" />}
                    Seal token
                  </button>
                  {gwStatus?.configured && (
                    <button
                      type="button"
                      onClick={handleClearGateway}
                      disabled={gwBusy}
                      className="px-3 py-2 rounded-lg text-xs font-semibold bg-accent-red/15 text-accent-red border border-accent-red/30 hover:bg-accent-red/25 disabled:opacity-40"
                    >
                      Wipe
                    </button>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-[1fr_auto] gap-2 items-end">
                <div>
                  <label className="text-[10px] uppercase tracking-widest text-text-secondary block mb-1">
                    Delivery ability probe (checkSendAbility — charged only when the number is reachable)
                  </label>
                  <input
                    value={gwProbePhone}
                    onChange={(e) => setGwProbePhone(e.target.value)}
                    placeholder="+971 52 446 8664"
                    className="w-full bg-black/40 border border-white/15 rounded-lg px-3 py-2 text-sm font-mono"
                  />
                </div>
                <button
                  type="button"
                  onClick={handleProbeGateway}
                  disabled={gwBusy}
                  className="px-3 py-2 rounded-lg text-xs font-semibold bg-accent-sky/20 text-accent-sky border border-accent-sky/30 hover:bg-accent-sky/30 disabled:opacity-40 flex items-center gap-1.5"
                >
                  <Phone className="w-3.5 h-3.5" />
                  Probe number
                </button>
              </div>

              {gwMsg && (
                <p
                  className={`text-[11px] ${
                    gwMsg.kind === 'ok'
                      ? 'text-accent-green'
                      : gwMsg.kind === 'err'
                        ? 'text-accent-red'
                        : 'text-text-secondary'
                  }`}
                >
                  {gwMsg.text}
                </p>
              )}

              {gatewayPilot && (
                <div className="rounded-lg border border-accent-green/20 bg-accent-green/[0.06] px-3 py-2 text-[11px] text-text-secondary">
                  <span className="text-accent-green font-semibold">Pilot enrolment active</span> —{' '}
                  <span className="font-mono text-white/80">{gatewayPilot.phone_number}</span> signs in as{' '}
                  <span className="font-mono text-white/80">{gatewayPilot.username}</span>. Enter that number on
                  the login screen to receive a Telegram code.
                </div>
              )}
            </div>

            <div className="glass-panel rounded-xl border border-white/[0.06] overflow-hidden">
              <div className="px-3 py-2 border-b border-white/[0.06] flex items-center gap-2 bg-white/[0.02]">
                <Phone className="w-3.5 h-3.5 text-accent-green" />
                <span className="text-xs font-semibold text-text-primary">
                  Enrolled numbers ({users.filter((u) => Boolean(u.phone)).length} of {users.length})
                </span>
              </div>
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-text-secondary border-b border-white/[0.06]">
                    <th className="px-3 py-2 font-medium">Operator</th>
                    <th className="px-3 py-2 font-medium">Telegram Gateway number</th>
                    <th className="px-3 py-2 font-medium">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {users.map((u) => (
                    <tr key={String(u.id)} className="border-b border-white/[0.04] last:border-0 align-top">
                      <td className="px-3 py-2 text-text-primary font-mono">{u.username}</td>
                      <td className="px-3 py-2">
                        {u.phone ? (
                          <span className="font-mono text-white/80">{u.phone}</span>
                        ) : (
                          <div className="flex gap-2">
                            <input
                              value={phoneDraft[u.username] ?? ''}
                              onChange={(e) => setPhoneDraft((s) => ({ ...s, [u.username]: e.target.value }))}
                              placeholder="+971 52 446 8664"
                              className="w-44 bg-black/40 border border-white/15 rounded-md px-2 py-1 text-[11px] font-mono"
                            />
                            <button
                              type="button"
                              onClick={() => void handleSavePhone(u.username)}
                              disabled={gwBusy}
                              className="px-2 py-1 rounded-md text-[10px] font-semibold bg-accent-green/15 text-accent-green border border-accent-green/30 hover:bg-accent-green/25 disabled:opacity-40"
                            >
                              Enrol
                            </button>
                          </div>
                        )}
                        {phoneMsg?.username === u.username && (
                          <p
                            className={`mt-1 text-[10px] ${
                              phoneMsg.kind === 'ok' ? 'text-accent-green' : 'text-accent-red'
                            }`}
                          >
                            {phoneMsg.text}
                          </p>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        {u.phone ? (
                          <div className="flex gap-3">
                            <button
                              type="button"
                              onClick={() => void handleClearPhone(u.username)}
                              disabled={gwBusy}
                              className="inline-flex items-center gap-1 text-accent-red/80 hover:text-accent-red disabled:opacity-40"
                            >
                              <Unlink className="w-3 h-3" /> Remove
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                void (async () => {
                                  const { db: localDb } = await import('@/lib/db');
                                  const row = await localDb.otpChallenges.where('username').equals(u.username.toLowerCase()).first();
                                  const rid = row?.codeHash?.startsWith('gateway:') ? row.codeHash.slice(8) : '';
                                  if (!rid) {
                                    setPhoneMsg({ username: u.username, kind: 'err', text: 'No live Gateway request.' });
                                    return;
                                  }
                                  const ok = await revokeGatewayRequest(rid);
                                  setPhoneMsg({
                                    username: u.username,
                                    kind: ok ? 'ok' : 'err',
                                    text: ok ? 'Live Gateway code revoked.' : 'Revoke failed.',
                                  });
                                })();
                              }}
                              className="inline-flex items-center gap-1 text-accent-yellow/90 hover:text-accent-yellow"
                            >
                              <Wallet className="w-3 h-3" /> Revoke live code
                            </button>
                          </div>
                        ) : (
                          <span className="text-text-secondary">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {users.length === 0 && (
                <p className="text-xs text-text-secondary text-center py-6">Create operators first.</p>
              )}
            </div>

            <p className="text-[10px] text-text-secondary">
              Enrolment calls <code className="font-mono text-white/70">wms_enrol_user_phone</code>, which
              normalises the number to E.164, allows one number per operator per tenant, and writes a
              <code className="font-mono text-white/70"> USER_PHONE_ENROLLED</code> audit row. Clear a number with
              an empty value — the operator then falls back to Telegram bot, e-mail or password.
            </p>
          </motion.div>
        )}

        {tab === 'logs' && (
          <motion.div
            key="logs"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            className="glass-panel rounded-xl border border-white/[0.06] overflow-hidden"
          >
            <div className="px-3 py-2 border-b border-white/[0.06] flex items-center gap-2">
              <ScrollText className="w-4 h-4 text-accent-sky" />
              <h3 className="text-sm font-semibold text-text-primary">System audit logs</h3>
              <span className="ml-auto text-[10px] text-text-secondary">{logs.length} records</span>
            </div>
            <div className="overflow-x-auto max-h-[520px] overflow-y-auto">
              <table className="w-full text-[10px]">
                <thead className="sticky top-0 bg-void/95">
                  <tr className="text-text-secondary uppercase tracking-widest border-b border-white/[0.06]">
                    <th className="text-left py-2 px-2">Time</th>
                    <th className="text-left py-2 px-2">User</th>
                    <th className="text-left py-2 px-2">Action</th>
                    <th className="text-left py-2 px-2">Details</th>
                  </tr>
                </thead>
                <tbody>
                  {logs.map((log) => (
                    <tr key={log.id} className="border-b border-white/[0.04] hover:bg-white/[0.02]">
                      <td className="py-2 px-2 text-text-secondary whitespace-nowrap">
                        <div className="flex items-center gap-1">
                          <Clock className="w-3 h-3" />
                          {new Date(log.timestamp).toLocaleString()}
                        </div>
                      </td>
                      <td className="py-2 px-2 font-mono text-text-primary">{log.operator}</td>
                      <td className="py-2 px-2">
                        <span
                          className={`px-1.5 py-0.5 rounded-full font-semibold ${
                            log.action.includes('LOGIN')
                              ? 'bg-accent-green/20 text-accent-green'
                              : log.action.includes('FAIL') || log.action.includes('DELETE')
                                ? 'bg-accent-red/20 text-accent-red'
                                : 'bg-accent-sky/20 text-accent-sky'
                          }`}
                        >
                          {log.action}
                        </span>
                      </td>
                      <td className="py-2 px-2 text-text-secondary max-w-[300px] truncate">{log.details}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {logs.length === 0 && (
              <p className="text-xs text-text-secondary text-center py-6">No audit logs found</p>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
