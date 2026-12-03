import { useState, useRef, useEffect, useCallback } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useNavigate } from 'react-router-dom';
import { useAppStore } from '@/lib/store';
import { useAuth } from '@/lib/auth';
import { processUserMessage, SUGGESTED_PROMPTS, type AssistantAction } from '@/lib/aiAssistant';
import {
  runVortexCapability,
  getCapability,
  vortexPosture,
  VORTEX_CAPABILITIES,
  type AgentStepEvent,
  type VortexCapabilityId,
} from '@/lib/vortexAgent';
import { safeLocalStorage, safeRandomId } from '@/lib/safeStorage';
import {
  Bot, X, Send, Sparkles, Minimize2, Maximize2, ShieldCheck, Play,
  CheckCircle2, XCircle, AlertTriangle, Workflow, RefreshCw, CloudDownload,
  PackageSearch, Truck, Terminal, ListChecks, GripVertical, Store,
} from 'lucide-react';

// ─── capability icons ───────────────────────────────────────────────────────

const CAP_ICONS: Record<VortexCapabilityId, React.ComponentType<{ className?: string }>> = {
  morning_mission: Workflow,
  marketplace_sync_all: Store,
  allocate_pending: Layers2Icon,
  replenish_low_stock: RefreshCw,
  ops_sweep: ShieldCheck,
  drain_outbox: CloudDownload,
  dispatch_report: Truck,
  pick_path_preview: PackageSearch,
};

// local alias to avoid an extra lucide import name clash
function Layers2Icon({ className }: { className?: string }) {
  return <ListChecks className={className} />;
}

// ─── persisted geometry (safe storage) ──────────────────────────────────────

const ORB_POS_KEY = 'yesi_vortex_orb_pos_v1';
const PANEL_POS_KEY = 'yesi_vortex_panel_pos_v1';
const ORB_SIZE = 56;

interface Pt { x: number; y: number; }

function clampPt(p: Pt, w: number, h: number, size: number): Pt {
  return {
    x: Math.min(Math.max(8, p.x), Math.max(8, w - size - 8)),
    y: Math.min(Math.max(8, p.y), Math.max(8, h - size - 8)),
  };
}

function loadPt(key: string, fallback: () => Pt): Pt {
  try {
    const raw = safeLocalStorage.getItem(key);
    if (raw) {
      const parsed = JSON.parse(raw) as Pt;
      if (Number.isFinite(parsed.x) && Number.isFinite(parsed.y)) {
        return clampPt(parsed, window.innerWidth, window.innerHeight, ORB_SIZE);
      }
    }
  } catch {
    // fall through to default
  }
  return fallback();
}

const PANEL_W = 420;
const PANEL_H = 560;

export default function AIAssistant() {
  const navigate = useNavigate();
  const { isAdmin, user } = useAuth();
  const { aiAssistantOpen, setAiAssistantOpen, aiChatHistory, addChatMessage, clearChatHistory } = useAppStore();

  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [tab, setTab] = useState<'chat' | 'missions'>('chat');

  // draggable orb
  const [orbPos, setOrbPos] = useState<Pt>(() =>
    loadPt(ORB_POS_KEY, () => ({
      x: (typeof window !== 'undefined' ? window.innerWidth : 1280) - ORB_SIZE - 24,
      y: (typeof window !== 'undefined' ? window.innerHeight : 800) - ORB_SIZE - 24,
    })),
  );
  const orbDrag = useRef<{ startX: number; startY: number; origX: number; origY: number; moved: boolean } | null>(null);

  // draggable panel
  const [panelPos, setPanelPos] = useState<Pt | null>(() => {
    try {
      const raw = safeLocalStorage.getItem(PANEL_POS_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Pt;
        if (Number.isFinite(parsed.x) && Number.isFinite(parsed.y)) return parsed;
      }
    } catch {
      // default anchoring below
    }
    return null;
  });
  const panelDrag = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  // live posture for the orb badge
  const [posture, setPosture] = useState<Awaited<ReturnType<typeof vortexPosture>> | null>(null);

  // missions console state
  const [selectedCap, setSelectedCap] = useState<VortexCapabilityId | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<VortexCapabilityId | null>(null);
  const [runningCap, setRunningCap] = useState<VortexCapabilityId | null>(null);
  const [liveSteps, setLiveSteps] = useState<AgentStepEvent[]>([]);
  const [lastRun, setLastRun] = useState<{ id: VortexCapabilityId; ok: boolean; summary: string; stats: Record<string, number>; errors: string[]; steps: AgentStepEvent[] } | null>(null);
  const [runError, setRunError] = useState<string | null>(null);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [aiChatHistory, loading]);

  useEffect(() => {
    if (aiAssistantOpen) {
      setTimeout(() => inputRef.current?.focus(), 200);
    }
  }, [aiAssistantOpen]);

  const refreshPosture = useCallback(async () => {
    try {
      setPosture(await vortexPosture());
    } catch {
      // posture badge is cosmetic — never break the orb
    }
  }, []);

  useEffect(() => {
    refreshPosture();
    const t = setInterval(refreshPosture, 60_000);
    return () => clearInterval(t);
  }, [refreshPosture]);

  // re-clamp on resize
  useEffect(() => {
    const onResize = () => {
      setOrbPos((p) => clampPt(p, window.innerWidth, window.innerHeight, ORB_SIZE));
      setPanelPos((p) => (p ? {
        x: Math.min(Math.max(8, p.x), Math.max(8, window.innerWidth - PANEL_W - 8)),
        y: Math.min(Math.max(8, p.y), Math.max(8, window.innerHeight - PANEL_H - 8)),
      } : p));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const operator = user?.displayName || user?.username || 'admin';

  // ── admin gate: fully hidden for non-admin roles ──
  // (placed after every hook so hook order is stable across renders)
  if (!isAdmin) return null;

  // ── orb drag (pointer events; distinguishes drag vs click) ──
  const onOrbPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
    orbDrag.current = { startX: e.clientX, startY: e.clientY, origX: orbPos.x, origY: orbPos.y, moved: false };
  };
  const onOrbPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = orbDrag.current;
    if (!d) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    if (!d.moved && Math.hypot(dx, dy) < 6) return;
    d.moved = true;
    setOrbPos(clampPt({ x: d.origX + dx, y: d.origY + dy }, window.innerWidth, window.innerHeight, ORB_SIZE));
  };
  const onOrbPointerUp = () => {
    const d = orbDrag.current;
    orbDrag.current = null;
    if (d?.moved) {
      safeLocalStorage.setItem(ORB_POS_KEY, JSON.stringify(orbPos));
    } else {
      setAiAssistantOpen(!aiAssistantOpen);
    }
  };

  // ── panel drag by header grip ──
  const anchorPanel = (): Pt => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    const nearOrbRight = orbPos.x + ORB_SIZE / 2 > w / 2;
    const x = nearOrbRight ? Math.max(8, orbPos.x - PANEL_W + ORB_SIZE) : Math.min(w - PANEL_W - 8, orbPos.x);
    const y = Math.min(Math.max(8, orbPos.y - 80), h - PANEL_H - 8);
    return clampPt({ x, y }, w, h, PANEL_W);
  };
  const onPanelPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (expanded) return;
    (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
    const base = panelPos ?? anchorPanel();
    panelDrag.current = { startX: e.clientX, startY: e.clientY, origX: base.x, origY: base.y };
  };
  const onPanelPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = panelDrag.current;
    if (!d || expanded) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    const next = {
      x: Math.min(Math.max(8, d.origX + dx), Math.max(8, window.innerWidth - PANEL_W - 8)),
      y: Math.min(Math.max(8, d.origY + dy), Math.max(8, window.innerHeight - PANEL_H - 8)),
    };
    setPanelPos(next);
    safeLocalStorage.setItem(PANEL_POS_KEY, JSON.stringify(next));
  };
  const onPanelPointerUp = () => {
    panelDrag.current = null;
  };

  const effectivePanelPos = panelPos ?? anchorPanel();

  // ── chat ──
  const handleSend = async (text?: string) => {
    const msg = (text || input).trim();
    if (!msg || loading) return;
    addChatMessage({ id: safeRandomId(), role: 'user', content: msg, timestamp: Date.now() });
    setInput('');
    setLoading(true);
    try {
      const response = await processUserMessage(msg);
      addChatMessage({
        id: safeRandomId(),
        role: 'assistant',
        content: response.content,
        timestamp: Date.now(),
        actions: response.actions,
      });
    } catch {
      addChatMessage({
        id: safeRandomId(),
        role: 'assistant',
        content: 'Sorry, I encountered an error processing your request. Please try again.',
        timestamp: Date.now(),
      });
    } finally {
      setLoading(false);
    }
  };

  const handleAction = (action: AssistantAction) => {
    if (action.type === 'agent' && action.capability) {
      setSelectedCap(action.capability);
      setTab('missions');
      const cap = getCapability(action.capability);
      if (cap.danger === 'read') {
        void startCapability(action.capability, true);
      }
      return;
    }
    if (action.path) navigate(action.path);
  };

  // ── missions engine ──
  const startCapability = async (id: VortexCapabilityId, confirmed: boolean) => {
    setPendingConfirm(null);
    setRunError(null);
    setSelectedCap(id);
    setRunningCap(id);
    setLiveSteps([]);
    setLastRun(null);
    try {
      const result = await runVortexCapability(id, {
        operator,
        role: user?.role ?? 'viewer',
        confirmed,
        onStep: (event) => setLiveSteps((prev) => [...prev, event]),
      });
      setLastRun({ id, ...result, steps: liveStepsRefFor(result) });
      addChatMessage({
        id: safeRandomId(),
        role: 'assistant',
        content: `**Vortex Agent · ${getCapability(id).title}**\n${result.ok ? '✅' : '⚠️'} ${result.summary}\n${Object.entries(result.stats).filter(([, v]) => v > 0).map(([k, v]) => `• ${k}: ${v}`).join('\n')}${result.errors.length ? `\n\n**Issues:**\n${result.errors.slice(0, 4).map((e) => `• ${e}`).join('\n')}` : ''}`,
        timestamp: Date.now(),
        actions: [{ label: 'Review in chat', type: 'navigate', path: '/dashboard' }],
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'Agent run failed';
      setRunError(msg);
    } finally {
      setRunningCap(null);
    }
  };

  // merge final step details into the run record for the results card
  const liveStepsRefFor = (result: { steps: AgentStepEvent[] }): AgentStepEvent[] => {
    const seen = new Map<string, AgentStepEvent>();
    for (const s of [...liveSteps, ...result.steps]) seen.set(s.label, s);
    return [...seen.values()];
  };

  const renderContent = (content: string) => {
    return content.split('\n').map((line, i) => {
      const parts = line.split(/(\*\*[^*]+\*\*)/g);
      return (
        <span key={i}>
          {parts.map((part, j) =>
            part.startsWith('**') && part.endsWith('**')
              ? <strong key={j} className="text-white font-semibold">{part.slice(2, -2)}</strong>
              : <span key={j}>{part}</span>
          )}
          {i < content.split('\n').length - 1 && <br />}
        </span>
      );
    });
  };

  const postureAlert = posture && (posture.deadLetters > 0 || posture.marketplaceAlerts > 0);

  return (
    <>
      {/* ── Draggable floating orb (persisted position) ── */}
      <AnimatePresence>
        {!aiAssistantOpen && (
          <motion.button
            initial={{ scale: 0, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            exit={{ scale: 0, opacity: 0 }}
            onPointerDown={onOrbPointerDown}
            onPointerMove={onOrbPointerMove}
            onPointerUp={onOrbPointerUp}
            onPointerCancel={onOrbPointerUp}
            className="fixed z-[90] w-14 h-14 rounded-2xl flex items-center justify-center shadow-2xl cursor-grab active:cursor-grabbing touch-none select-none"
            style={{
              left: orbPos.x,
              top: orbPos.y,
              background: 'linear-gradient(135deg, #38bdf8 0%, #6366f1 100%)',
              boxShadow: '0 8px 32px rgba(56, 189, 248, 0.35), inset 0 1px 0 rgba(255,255,255,0.2)',
            }}
            title="Vortex AI — drag to move, click to open (admin only)"
          >
            <Bot className="w-6 h-6 text-white pointer-events-none" />
            <span
              className={`absolute -top-1 -right-1 w-3 h-3 rounded-full animate-pulse pointer-events-none ${postureAlert ? 'bg-accent-red' : 'bg-accent-green'}`}
            />
            <GripVertical className="absolute bottom-0.5 right-0.5 w-3 h-3 text-white/40 pointer-events-none" />
          </motion.button>
        )}
      </AnimatePresence>

      {/* ── Panel (draggable by header, persisted) ── */}
      <AnimatePresence>
        {aiAssistantOpen && (
          <motion.div
            ref={panelRef}
            initial={{ opacity: 0, scale: 0.96 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.96 }}
            className={`fixed z-[90] flex flex-col overflow-hidden rounded-2xl border border-white/[0.08] shadow-2xl ${
              expanded
                ? 'bottom-4 right-4 left-4 top-20 lg:left-auto lg:w-[520px]'
                : ''
            }`}
            style={
              expanded
                ? {
                    background: 'linear-gradient(180deg, rgba(16, 16, 22, 0.98) 0%, rgba(8, 8, 14, 0.98) 100%)',
                    backdropFilter: 'blur(24px)',
                  }
                : {
                    left: effectivePanelPos.x,
                    top: effectivePanelPos.y,
                    width: PANEL_W,
                    height: PANEL_H,
                    background: 'linear-gradient(180deg, rgba(16, 16, 22, 0.98) 0%, rgba(8, 8, 14, 0.98) 100%)',
                    backdropFilter: 'blur(24px)',
                  }
            }
          >
            {/* Header — also the drag grip */}
            <div
              onPointerDown={onPanelPointerDown}
              onPointerMove={onPanelPointerMove}
              onPointerUp={onPanelPointerUp}
              className={`flex items-center justify-between px-4 py-3 border-b border-white/[0.06] ${expanded ? '' : 'cursor-grab active:cursor-grabbing touch-none select-none'}`}
            >
              <div className="flex items-center gap-2.5 pointer-events-none">
                <div
                  className="w-8 h-8 rounded-lg flex items-center justify-center"
                  style={{ background: 'linear-gradient(135deg, #38bdf8, #6366f1)' }}
                >
                  <Sparkles className="w-4 h-4 text-white" />
                </div>
                <div>
                  <h3 className="text-sm font-semibold text-white flex items-center gap-1.5">
                    Vortex AI
                    <span className="text-[9px] px-1.5 py-0.5 rounded bg-accent-green/15 text-accent-green border border-accent-green/30 font-medium uppercase tracking-wide">
                      Admin
                    </span>
                  </h3>
                  <p className="text-[10px] text-white/40">Autonomous Warehouse Operations Agent</p>
                </div>
              </div>
              <div className="flex items-center gap-1">
                <button onClick={() => setExpanded(!expanded)} className="p-1.5 text-white/40 hover:text-white rounded-lg hover:bg-white/[0.06]">
                  {expanded ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
                </button>
                <button onClick={() => clearChatHistory()} className="p-1.5 text-white/40 hover:text-white rounded-lg hover:bg-white/[0.06] text-[10px]">
                  Clear
                </button>
                <button onClick={() => setAiAssistantOpen(false)} className="p-1.5 text-white/40 hover:text-white rounded-lg hover:bg-white/[0.06]">
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Tabs */}
            <div className="flex gap-1 px-3 pt-2">
              {([
                ['chat', 'Chat', Sparkles],
                ['missions', 'Missions', Workflow],
              ] as const).map(([key, label, Icon]) => (
                <button
                  key={key}
                  onClick={() => setTab(key)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition ${
                    tab === key
                      ? 'bg-accent-sky/15 text-accent-sky border border-accent-sky/30'
                      : 'text-white/50 hover:text-white border border-transparent hover:bg-white/[0.04]'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" /> {label}
                </button>
              ))}
              <div className="ml-auto flex items-center gap-1 text-[10px] text-white/30 pr-1 pointer-events-none">
                {posture && (
                  <>
                    <span>P{posture.pressureScore}</span>
                    <span>·</span>
                    <span>{posture.pendingOrders} pending</span>
                    {posture.deadLetters > 0 && <span className="text-accent-red">· {posture.deadLetters} DLQ</span>}
                  </>
                )}
              </div>
            </div>

            {/* ── Chat tab ── */}
            {tab === 'chat' && (
              <>
                <div className="flex-1 overflow-y-auto px-4 py-3 space-y-3">
                  {aiChatHistory.length === 0 && (
                    <div className="text-center py-6">
                      <Bot className="w-10 h-10 text-accent-sky/40 mx-auto mb-3" />
                      <p className="text-sm text-white/60 mb-1">Ask anything — or command me to run operations.</p>
                      <p className="text-[11px] text-white/30 mb-4">I can execute workflows autonomously from the Missions tab.</p>
                      <div className="flex flex-wrap gap-2 justify-center">
                        {SUGGESTED_PROMPTS.map((prompt) => (
                          <button
                            key={prompt}
                            onClick={() => handleSend(prompt)}
                            className="px-3 py-1.5 text-xs rounded-full border border-white/[0.08] text-white/60 hover:text-white hover:border-accent-sky/30 hover:bg-accent-sky/5 transition-all"
                          >
                            {prompt}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {aiChatHistory.map((msg) => (
                    <div key={msg.id} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                      <div
                        className={`max-w-[85%] px-3.5 py-2.5 rounded-2xl text-sm leading-relaxed ${
                          msg.role === 'user'
                            ? 'bg-accent-sky/15 text-white border border-accent-sky/20 rounded-br-md'
                            : 'bg-white/[0.04] text-white/80 border border-white/[0.06] rounded-bl-md'
                        }`}
                      >
                        {msg.role === 'assistant' && (
                          <div className="flex items-center gap-1.5 mb-1.5">
                            <Sparkles className="w-3 h-3 text-accent-sky" />
                            <span className="text-[10px] text-accent-sky font-medium uppercase tracking-wider">Vortex AI</span>
                          </div>
                        )}
                        <div>{renderContent(msg.content)}</div>
                        {msg.actions && msg.actions.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 mt-2.5 pt-2 border-t border-white/[0.06]">
                            {msg.actions.map((action, idx) => (
                              <button
                                key={`${action.label}-${idx}`}
                                onClick={() => handleAction(action)}
                                className={`px-2.5 py-1 text-[11px] rounded-lg border transition-colors ${
                                  action.type === 'agent'
                                    ? 'bg-accent-green/10 text-accent-green border-accent-green/30 hover:bg-accent-green/20'
                                    : 'bg-accent-sky/10 text-accent-sky border-accent-sky/20 hover:bg-accent-sky/20'
                                }`}
                              >
                                {action.type === 'agent' && <Play className="w-3 h-3 inline mr-1" />}
                                {action.label} {action.type !== 'agent' ? '→' : ''}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  ))}

                  {loading && (
                    <div className="flex justify-start">
                      <div className="px-4 py-3 rounded-2xl bg-white/[0.04] border border-white/[0.06]">
                        <div className="flex items-center gap-1.5">
                          <div className="w-1.5 h-1.5 bg-accent-sky rounded-full animate-bounce" style={{ animationDelay: '0ms' }} />
                          <div className="w-1.5 h-1.5 bg-accent-sky rounded-full animate-bounce" style={{ animationDelay: '150ms' }} />
                          <div className="w-1.5 h-1.5 bg-accent-sky rounded-full animate-bounce" style={{ animationDelay: '300ms' }} />
                        </div>
                      </div>
                    </div>
                  )}
                  <div ref={messagesEndRef} />
                </div>

                <div className="px-4 py-3 border-t border-white/[0.06]">
                  <form
                    onSubmit={(e) => { e.preventDefault(); handleSend(); }}
                    className="flex items-center gap-2"
                  >
                    <input
                      ref={inputRef}
                      value={input}
                      onChange={(e) => setInput(e.target.value)}
                      placeholder="Command operations or ask about stock, orders…"
                      className="flex-1 bg-white/[0.04] border border-white/[0.08] rounded-xl px-3.5 py-2.5 text-sm text-white placeholder:text-white/30 outline-none focus:border-accent-sky/30 transition-colors"
                      disabled={loading}
                    />
                    <button
                      type="submit"
                      disabled={!input.trim() || loading}
                      className="w-10 h-10 rounded-xl flex items-center justify-center disabled:opacity-30 transition-all"
                      style={{ background: 'linear-gradient(135deg, #38bdf8, #6366f1)' }}
                    >
                      <Send className="w-4 h-4 text-white" />
                    </button>
                  </form>
                </div>
              </>
            )}

            {/* ── Missions tab (autonomous execution console) ── */}
            {tab === 'missions' && (
              <div className="flex-1 overflow-y-auto px-4 py-3 space-y-3">
                <div className="text-[11px] text-white/40 flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-accent-green" />
                  Admin-only execution. Mutating missions require confirmation; every run is audit-logged.
                </div>

                {/* capability grid */}
                <div className="grid grid-cols-1 gap-2">
                  {VORTEX_CAPABILITIES.map((cap) => {
                    const Icon = CAP_ICONS[cap.id];
                    const isRunning = runningCap === cap.id;
                    const isSelected = selectedCap === cap.id;
                    return (
                      <div
                        key={cap.id}
                        className={`rounded-xl border p-3 transition ${
                          isSelected ? 'border-accent-sky/40 bg-accent-sky/[0.06]' : 'border-white/[0.06] bg-white/[0.03]'
                        }`}
                      >
                        <div className="flex items-start gap-2.5">
                          <div className="w-8 h-8 rounded-lg bg-white/[0.05] border border-white/[0.08] flex items-center justify-center shrink-0">
                            <Icon className="w-4 h-4 text-accent-sky" />
                          </div>
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-sm font-semibold text-white">{cap.title}</span>
                              <span className={`text-[9px] px-1.5 py-0.5 rounded border font-medium uppercase tracking-wide ${
                                cap.danger === 'mutate'
                                  ? 'bg-accent-yellow/10 text-accent-yellow border-accent-yellow/30'
                                  : 'bg-accent-green/10 text-accent-green border-accent-green/30'
                              }`}>
                                {cap.danger === 'mutate' ? 'mutating' : 'read-only'}
                              </span>
                            </div>
                            <p className="text-[11px] text-white/50 mt-1 leading-snug">{cap.description}</p>
                          </div>
                        </div>

                        {/* plan preview when selected */}
                        {isSelected && (
                          <div className="mt-2.5 pl-10 space-y-1">
                            {cap.plan.map((step) => (
                              <div key={step} className="text-[11px] text-white/40 flex items-start gap-1.5">
                                <span className="text-accent-sky/60 mt-0.5">›</span> {step}
                              </div>
                            ))}
                          </div>
                        )}

                        {/* live step log */}
                        {isRunning && (
                          <div className="mt-2.5 pl-10 space-y-1 font-mono text-[11px]">
                            {liveSteps.map((s, i) => (
                              <div key={`${s.label}-${i}`} className="flex items-center gap-2">
                                <span className={
                                  s.status === 'error' ? 'text-accent-red' :
                                  s.status === 'warn' ? 'text-accent-yellow' :
                                  s.status === 'skipped' ? 'text-white/30' : 'text-accent-green'
                                }>
                                  {s.status === 'error' ? '✗' : s.status === 'skipped' ? '○' : s.status === 'ok' ? '✓' : '◌'}
                                </span>
                                <span className="text-white/60">{s.label}</span>
                                {s.detail && <span className="text-white/30 truncate max-w-[180px]">{s.detail}</span>}
                              </div>
                            ))}
                            {liveSteps.filter((s) => !s.status).length > 0 && (
                              <div className="text-accent-sky animate-pulse">◌ working…</div>
                            )}
                          </div>
                        )}

                        {/* results */}
                        {!isRunning && lastRun?.id === cap.id && (
                          <div className="mt-2.5 pl-10">
                            <div className={`text-[11px] flex items-center gap-1.5 ${lastRun.ok ? 'text-accent-green' : 'text-accent-yellow'}`}>
                              {lastRun.ok ? <CheckCircle2 className="w-3.5 h-3.5" /> : <AlertTriangle className="w-3.5 h-3.5" />}
                              {lastRun.summary}
                            </div>
                            {Object.keys(lastRun.stats).length > 0 && (
                              <div className="flex flex-wrap gap-1 mt-1.5">
                                {Object.entries(lastRun.stats).filter(([, v]) => v > 0).map(([k, v]) => (
                                  <span key={k} className="text-[10px] px-1.5 py-0.5 rounded bg-black/30 border border-white/10 text-white/50">
                                    {k}: {v}
                                  </span>
                                ))}
                              </div>
                            )}
                            {lastRun.errors.length > 0 && (
                              <div className="mt-1.5 space-y-0.5">
                                {lastRun.errors.slice(0, 3).map((e, i) => (
                                  <div key={i} className="text-[10px] text-accent-red/80 truncate">• {e}</div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}

                        {/* error */}
                        {!isRunning && runError && isSelected && (
                          <div className="mt-2.5 pl-10 text-[11px] text-accent-red flex items-start gap-1.5">
                            <XCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" /> {runError}
                          </div>
                        )}

                        {/* confirm dialog */}
                        {pendingConfirm === cap.id && (
                          <div className="mt-2.5 pl-10 p-2.5 rounded-lg bg-accent-yellow/[0.06] border border-accent-yellow/30">
                            <div className="text-[11px] text-accent-yellow flex items-center gap-1.5 font-medium">
                              <AlertTriangle className="w-3.5 h-3.5" /> This mission mutates warehouse state
                            </div>
                            <p className="text-[11px] text-white/50 mt-1">
                              Execute {cap.plan.length} step(s) now as <span className="text-white">{operator}</span>? The run is audit-logged.
                            </p>
                            <div className="flex gap-2 mt-2">
                              <button
                                onClick={() => void startCapability(cap.id, true)}
                                className="px-2.5 py-1 rounded-lg bg-accent-green/20 text-accent-green border border-accent-green/40 text-[11px] font-medium flex items-center gap-1"
                              >
                                <Play className="w-3 h-3" /> Confirm &amp; run
                              </button>
                              <button
                                onClick={() => setPendingConfirm(null)}
                                className="px-2.5 py-1 rounded-lg bg-white/5 border border-white/10 text-[11px] text-white/60"
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        )}

                        {/* run button */}
                        {!isRunning && pendingConfirm !== cap.id && (
                          <div className="mt-2.5 pl-10">
                            <button
                              onClick={() => {
                                setSelectedCap(cap.id);
                                setRunError(null);
                                if (cap.danger === 'mutate') setPendingConfirm(cap.id);
                                else void startCapability(cap.id, true);
                              }}
                              className="px-3 py-1.5 rounded-lg bg-accent-sky/15 text-accent-sky border border-accent-sky/30 text-[11px] font-medium flex items-center gap-1.5 hover:bg-accent-sky/25 transition"
                            >
                              <Play className="w-3 h-3" />
                              {cap.danger === 'mutate' ? 'Run with confirmation' : 'Run now'}
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {lastRun && (
                  <div className="text-[11px] text-white/30 flex items-center gap-1.5 pt-1">
                    <Terminal className="w-3.5 h-3.5" /> Last run summary was copied into the chat history.
                  </div>
                )}
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}
