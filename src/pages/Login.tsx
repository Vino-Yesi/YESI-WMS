import { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useAuth, type BootstrapStatus } from '@/lib/auth';
import { validatePasswordStrength } from '@/lib/db';
import { WMS_DEFAULT_WAREHOUSE, WMS_TENANT_CODE } from '@/lib/supabase';
import { listCloudWarehouses } from '@/lib/supabaseSync';
import {
  channelLabel,
  classifyIdentifier,
  isPhoneIdentifier,
  toE164,
} from '@/lib/otpChannels';
import { getTelegramGatewayStatus, isGatewayAvailable } from '@/lib/telegram/gateway';
import { getTelegramBotConfigStatus } from '@/lib/telegram/bot';
import {
  ArrowLeft,
  AtSign,
  Eye,
  EyeOff,
  KeyRound,
  Mail,
  Phone,
  Send,
  ShieldCheck,
  Smartphone,
  UserPlus,
} from 'lucide-react';
import { Navigate, useNavigate } from 'react-router-dom';

/* ────────────────────────────────────────────────────────────────────────────
 * YESI-WMS sign-in (v3.2)
 *
 * Pixel-faithful rebuild of the approved reference: full-bleed deep-forest
 * canvas, isometric 3D mark, gradient "YESI-WMS" wordmark, and one dark glass
 * card that carries a single identifier field, one primary action and a quiet
 * password escape hatch.
 *
 * Behind that surface every channel the platform supports is still reachable and
 * unchanged in behaviour:
 *   identifier → one-time code (Telegram bot DM, e-mail relay or Telegram
 *                Gateway for a phone number)
 *   password   → credential + optional Telegram second factor
 *   bootstrap  → first-run administrator creation
 *   rotate     → mandatory credential rotation
 * ──────────────────────────────────────────────────────────────────────────── */

// ─── backdrop ───────────────────────────────────────────────────────────────

function MeshTop() {
  return (
    <svg
      className="absolute -top-10 -left-24 w-[560px] h-[520px] opacity-[0.22]"
      viewBox="0 0 560 520"
      fill="none"
      aria-hidden
    >
      <g stroke="#5eead4" strokeWidth="1">
        <path d="M0 90L150 10L110 160L0 90Z" />
        <path d="M110 160L250 60L300 210L110 160Z" />
        <path d="M0 90L110 160L50 290L0 240Z" />
        <path d="M50 290L110 160L300 210L190 340L50 290Z" />
        <path d="M250 60L430 0L300 210" />
        <path d="M300 210L430 130L480 280L190 340" />
        <path d="M430 0L560 70L430 130" />
      </g>
      <g fill="#a7f3d0">
        <circle cx="110" cy="160" r="2.6" />
        <circle cx="300" cy="210" r="2.6" />
        <circle cx="50" cy="290" r="2.6" />
        <circle cx="430" cy="130" r="2.6" />
      </g>
    </svg>
  );
}

function CircuitBottom() {
  return (
    <svg
      className="absolute -bottom-10 -right-20 w-[520px] h-[480px] opacity-[0.24]"
      viewBox="0 0 520 480"
      fill="none"
      aria-hidden
    >
      <g stroke="#5eead4" strokeWidth="1">
        <path d="M520 40h-110v70h-70" />
        <path d="M520 150h-60v90h-110v70" />
        <path d="M360 0v80h80" />
        <path d="M520 280h-140" />
        <path d="M310 480v-80h90" />
        <path d="M220 480v-50h-60" />
        <path d="M520 370l-80-80" />
        <path d="M120 480l40-40" />
      </g>
      <g fill="#a7f3d0">
        <circle cx="340" cy="110" r="2.6" />
        <circle cx="350" cy="310" r="2.6" />
        <circle cx="400" cy="80" r="2.6" />
        <circle cx="310" cy="400" r="2.6" />
        <circle cx="160" cy="430" r="2.6" />
      </g>
    </svg>
  );
}

function Backdrop() {
  const streaks = useMemo(
    () => [
      { top: '8%', left: '-14%', w: '78%', o: 0.05, d: 18 },
      { top: '40%', left: '24%', w: '86%', o: 0.07, d: 22 },
      { top: '74%', left: '-8%', w: '70%', o: 0.045, d: 15 },
    ],
    [],
  );
  return (
    <div className="absolute inset-0 overflow-hidden pointer-events-none" aria-hidden>
      <div
        className="absolute inset-0"
        style={{ background: 'linear-gradient(163deg, #1b302b 0%, #122520 38%, #08130f 100%)' }}
      />
      {streaks.map((s, i) => (
        <motion.div
          key={i}
          className="absolute h-36 -rotate-[26deg]"
          style={{
            top: s.top,
            left: s.left,
            width: s.w,
            background: `linear-gradient(90deg, transparent, rgba(186,240,170,${s.o}) 45%, rgba(45,212,191,${s.o * 0.85}) 62%, transparent)`,
          }}
          animate={{ x: [0, 30, 0], opacity: [0.7, 1, 0.7] }}
          transition={{ duration: s.d, repeat: Infinity, ease: 'easeInOut' }}
        />
      ))}
      <div
        className="absolute -top-32 left-[6%] w-[34rem] h-[34rem] rounded-full blur-3xl"
        style={{ background: 'radial-gradient(circle, rgba(74,222,128,0.24) 0%, transparent 66%)' }}
      />
      <div
        className="absolute bottom-[-8rem] right-[-6rem] w-[30rem] h-[30rem] rounded-full blur-3xl"
        style={{ background: 'radial-gradient(circle, rgba(45,212,191,0.18) 0%, transparent 70%)' }}
      />
      <MeshTop />
      <CircuitBottom />
      <div
        className="absolute inset-0"
        style={{ background: 'radial-gradient(ellipse at 50% 40%, transparent 0%, rgba(4,11,8,0.62) 80%)' }}
      />
    </div>
  );
}

// ─── brand lockup ───────────────────────────────────────────────────────────

function BrandMark() {
  const [imgOk, setImgOk] = useState(true);
  return (
    <div className="relative flex flex-col items-center">
      <div
        className="absolute top-4 w-56 h-56 rounded-full blur-2xl"
        style={{ background: 'radial-gradient(circle, rgba(74,222,128,0.42) 0%, transparent 70%)' }}
        aria-hidden
      />
      {imgOk ? (
        <motion.img
          src="/brand/yesi-mark-3d.png"
          alt="YESI-WMS isometric mark"
          width={188}
          height={188}
          initial={{ opacity: 0, scale: 0.94 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ duration: 0.7, ease: [0.22, 1, 0.36, 1] }}
          onError={() => setImgOk(false)}
          className="relative h-[152px] w-[152px] object-contain select-none sm:h-[188px] sm:w-[188px]"
          style={{
            filter: 'drop-shadow(0 0 34px rgba(52,211,153,0.55)) drop-shadow(0 0 84px rgba(16,185,129,0.3))',
          }}
          draggable={false}
        />
      ) : (
        <div className="relative grid h-[152px] w-[152px] place-items-center sm:h-[188px] sm:w-[188px]">
          <ShieldCheck className="w-16 h-16 text-emerald-300" />
        </div>
      )}

      <h1
        className="relative mt-1 text-[36px] font-extrabold leading-none tracking-[0.06em] sm:text-[46px]"
        style={{
          backgroundImage: 'linear-gradient(92deg, #c6f76a 0%, #86efac 34%, #67e8d5 68%, #5eead4 100%)',
          WebkitBackgroundClip: 'text',
          backgroundClip: 'text',
          color: 'transparent',
          filter: 'drop-shadow(0 0 10px rgba(163,230,53,0.45)) drop-shadow(0 0 30px rgba(45,212,191,0.35))',
        }}
      >
        YESI-WMS
      </h1>
    </div>
  );
}

// ─── shared primitives ──────────────────────────────────────────────────────

const CARD_STYLE = {
  background: 'linear-gradient(170deg, rgba(17,32,27,0.94) 0%, rgba(9,19,15,0.96) 100%)',
  border: '1px solid rgba(140,231,196,0.20)',
  boxShadow:
    '0 26px 60px rgba(2,8,5,0.62), inset 0 1px 0 rgba(255,255,255,0.06), 0 0 60px rgba(16,185,129,0.10)',
} as const;

const FIELD_CLASS =
  'w-full rounded-[11px] bg-[#07110d]/80 border border-white/[0.10] px-4 py-[15px] text-[15px] text-white placeholder:text-[#8aa79b]/70 outline-none transition-all focus:border-[#34d399]/70 focus:ring-2 focus:ring-[#34d399]/20';

const PRIMARY_STYLE = {
  background: 'linear-gradient(94deg, #b6e94a 0%, #4ade80 42%, #17c08a 100%)',
  boxShadow: '0 12px 30px rgba(16,185,129,0.34), inset 0 1px 0 rgba(255,255,255,0.34)',
} as const;

function PrimaryButton({
  children,
  loading,
  disabled,
  type = 'submit',
}: {
  children: React.ReactNode;
  loading?: boolean;
  disabled?: boolean;
  type?: 'submit' | 'button';
}) {
  return (
    <motion.button
      type={type}
      disabled={disabled || loading}
      whileHover={{ scale: disabled || loading ? 1 : 1.012 }}
      whileTap={{ scale: 0.985 }}
      className="relative w-full h-[50px] rounded-[11px] font-bold text-[12.5px] uppercase tracking-[0.16em] text-[#052117] disabled:opacity-50 disabled:cursor-not-allowed transition-opacity"
      style={PRIMARY_STYLE}
    >
      <span className="flex items-center justify-center gap-2">
        {loading ? (
          <>
            <span className="w-4 h-4 border-2 border-[#052117]/30 border-t-[#052117] rounded-full animate-spin" />
            {children}
          </>
        ) : (
          children
        )}
      </span>
    </motion.button>
  );
}

function FieldLabel({ children }: { children: React.ReactNode }) {
  return (
    <label className="block text-[10px] uppercase tracking-[0.18em] text-white/40 font-medium ml-0.5 mb-1.5">
      {children}
    </label>
  );
}

function Feedback({ notice, error }: { notice?: string; error?: string }) {
  return (
    <AnimatePresence initial={false}>
      {notice && (
        <motion.p
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: 'auto' }}
          exit={{ opacity: 0, height: 0 }}
          className="text-[12px] text-amber-200 bg-amber-400/10 border border-amber-400/20 rounded-lg px-3 py-2 overflow-hidden"
        >
          {notice}
        </motion.p>
      )}
      {error && (
        <motion.p
          role="alert"
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: 'auto' }}
          exit={{ opacity: 0, height: 0 }}
          className="text-[12px] text-rose-300 bg-rose-500/10 border border-rose-500/25 rounded-lg px-3 py-2 overflow-hidden"
        >
          {error}
        </motion.p>
      )}
    </AnimatePresence>
  );
}

// ─── segmented one-time-code input ──────────────────────────────────────────

function OtpBoxes({
  value,
  onChange,
  disabled,
  autoFocus = false,
  ariaLabel = 'One-time code',
  length = 6,
}: {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  autoFocus?: boolean;
  ariaLabel?: string;
  length?: number;
}) {
  const refs = useRef<Array<HTMLInputElement | null>>([]);
  const digits = useMemo(
    () => Array.from({ length }, (_, i) => value[i] ?? ''),
    [value, length],
  );

  const commit = (index: number, digit: string) => {
    const chars = digits.slice();
    chars[index] = digit;
    onChange(chars.join('').slice(0, length));
    if (digit && index < length - 1) refs.current[index + 1]?.focus();
  };

  return (
    <div className="flex justify-between gap-2" role="group" aria-label={ariaLabel}>
      {digits.map((d, i) => (
        <input
          key={i}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="text"
          inputMode="numeric"
          autoComplete={i === 0 ? 'one-time-code' : 'off'}
          maxLength={1}
          disabled={disabled}
          autoFocus={autoFocus && i === 0}
          value={d}
          aria-label={`${ariaLabel} digit ${i + 1}`}
          onChange={(e) => {
            const raw = e.target.value.replace(/\D/g, '');
            if (!raw) {
              commit(i, '');
              return;
            }
            if (raw.length > 1) {
              const chars = digits.slice();
              for (let k = 0; k < raw.length && i + k < length; k++) chars[i + k] = raw[k];
              onChange(chars.join('').slice(0, length));
              refs.current[Math.min(length - 1, i + raw.length)]?.focus();
              return;
            }
            commit(i, raw);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Backspace' && !digits[i] && i > 0) {
              refs.current[i - 1]?.focus();
              const chars = digits.slice();
              chars[i - 1] = '';
              onChange(chars.join(''));
            }
          }}
          onPaste={(e) => {
            e.preventDefault();
            const pasted = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, length);
            if (pasted) {
              onChange(pasted);
              refs.current[Math.min(length - 1, pasted.length - 1)]?.focus();
            }
          }}
          className="h-[54px] w-full min-w-0 rounded-[11px] bg-[#07110d]/85 border border-white/[0.10] text-center text-[22px] font-bold text-white caret-[#34d399] focus:outline-none focus:border-[#34d399]/80 focus:ring-2 focus:ring-[#34d399]/20 transition-all font-mono"
        />
      ))}
    </div>
  );
}

// ─── identifier adornment ───────────────────────────────────────────────────

function IdentifierIcon({ value }: { value: string }) {
  const kind = classifyIdentifier(value).kind;
  if (!value.trim()) return null;
  if (kind === 'email') return <Mail className="w-4 h-4 text-[#4ade80]" />;
  if (kind === 'phone') return <Smartphone className="w-4 h-4 text-[#4ade80]" />;
  if (kind === 'telegram') return <Send className="w-4 h-4 text-[#4ade80]" />;
  return <AtSign className="w-4 h-4 text-[#4ade80]/60" />;
}

type LoginMode = 'identifier' | 'code' | 'password' | 'twofactor' | 'bootstrap' | 'rotate';

const DEFAULT_ADMIN_USERNAME = 'vinoth';
const DEFAULT_ADMIN_EMAIL = 'vinoth@yesi.ae';

const HEADINGS: Record<LoginMode, string> = {
  identifier: 'Log in',
  code: 'Enter code',
  password: 'Log in',
  twofactor: 'Two-factor',
  bootstrap: 'First-run setup',
  rotate: 'New password',
};

export default function Login() {
  const {
    loginDetailed,
    user,
    getBootstrapStatus,
    bootstrapFirstAdmin,
    rotatePassword,
    verifyTelegramOtp,
    resendTelegramOtp,
    requestOtpLogin,
    verifyOtpLogin,
    resendOtpLogin,
    cancelOtpLogin,
    pendingOtpLogin,
    pendingOtpUser,
  } = useAuth();
  const navigate = useNavigate();

  const [mode, setMode] = useState<LoginMode>('identifier');
  const [identifier, setIdentifier] = useState('');
  const [code, setCode] = useState('');
  const [devCode, setDevCode] = useState('');
  const [resendIn, setResendIn] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [shake, setShake] = useState(false);
  const [codeHint, setCodeHint] = useState('');

  // password / bootstrap / rotate state
  const [username, setUsername] = useState(DEFAULT_ADMIN_USERNAME);
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [warehouseCode, setWarehouseCode] = useState(WMS_DEFAULT_WAREHOUSE);
  const [bootstrapStatus, setBootstrapStatus] = useState<BootstrapStatus | null>(null);
  const [bootstrapLoadError, setBootstrapLoadError] = useState('');
  const [bootstrapRetry, setBootstrapRetry] = useState(0);
  const [warehouses, setWarehouses] = useState<Array<{ code: string; name: string }>>([]);
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState(DEFAULT_ADMIN_EMAIL);
  const [confirmPassword, setConfirmPassword] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [rotateUser, setRotateUser] = useState('');

  // channel posture (what the platform can actually deliver right now)
  const [gatewayReady, setGatewayReady] = useState(false);
  const [gatewaySender, setGatewaySender] = useState<string | undefined>();
  const [botUsername, setBotUsername] = useState<string | undefined>();

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const [gateway, bot, available] = await Promise.all([
        getTelegramGatewayStatus(),
        getTelegramBotConfigStatus(),
        isGatewayAvailable(),
      ]);
      if (cancelled) return;
      // `available` also covers the cloud deployment, where the token lives in
      // Edge secrets and this device has nothing sealed locally.
      setGatewayReady(available);
      setGatewaySender(gateway.senderUsername);
      setBotUsername(bot.botUsername);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!(resendIn > 0)) return;
    const t = setInterval(() => setResendIn((v) => (v > 0 ? v - 1 : 0)), 1000);
    return () => clearInterval(t);
  }, [resendIn]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setBootstrapStatus(null);
      setBootstrapLoadError('');
      try {
        const status = await getBootstrapStatus();
        if (cancelled) return;
        setBootstrapStatus(status);
        setMode((m) => (m === 'identifier' && status.bootstrap_required ? 'bootstrap' : m));
      } catch {
        if (!cancelled) setBootstrapLoadError('Could not verify account setup. Check your connection and retry.');
        return;
      }

      try {
        const cloud = await listCloudWarehouses();
        if (cancelled) return;
        if (cloud.length > 0) {
          setWarehouses(cloud.filter((w) => w.status === 'active').map((w) => ({ code: w.code, name: w.name })));
        }
      } catch {
        if (!cancelled) setWarehouses([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [getBootstrapStatus, bootstrapRetry]);

  const fail = useCallback((message: string) => {
    setError(message);
    setShake(true);
    setTimeout(() => setShake(false), 520);
  }, []);

  const resetFeedback = () => {
    setError('');
    setNotice('');
  };

  const failOrNotice = useCallback(
    (message: string) => {
      fail(message);
    },
    [fail],
  );

  const isCodeEntry = mode === 'code' || mode === 'twofactor';
  const codeLength = 6;

  // ─── one-time code handlers ───────────────────────────────────────────────

  const handleGetCode = async (e: React.FormEvent) => {
    e.preventDefault();
    resetFeedback();
    const clean = identifier.trim();
    if (!clean) {
      fail('Enter your e-mail, Telegram handle or phone number.');
      return;
    }
    if (isPhoneIdentifier(clean) && !toE164(clean)) {
      fail('That phone number is not a valid international number — include the country code, e.g. +971 52 446 8664.');
      return;
    }
    setLoading(true);
    try {
      const outcome = await requestOtpLogin(clean);
      if (outcome.ok) {
        setCodeHint(outcome.message);
        setDevCode(outcome.devCode ?? '');
        setCode('');
        setMode('code');
        setResendIn(30);
      } else {
        failOrNotice(outcome.message);
      }
    } catch {
      fail('Could not request a code. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyCode = async (e?: React.FormEvent) => {
    e?.preventDefault();
    resetFeedback();
    if (code.length !== codeLength) {
      fail(`Enter the ${codeLength}-digit code.`);
      return;
    }
    setLoading(true);
    try {
      const outcome = await verifyOtpLogin(code, warehouseCode);
      if (outcome.ok) {
        navigate('/', { replace: true });
        return;
      }
      if (outcome.code === 'PASSWORD_CHANGE_REQUIRED') {
        setRotateUser(outcome.pendingUser?.username || pendingOtpLogin?.username || identifier.trim());
        setCurrentPassword('');
        setPassword('');
        setConfirmPassword('');
        setNotice(outcome.message || 'Code verified — set a new password to continue.');
        setMode('rotate');
        return;
      }
      setCode('');
      fail(outcome.message || 'Verification failed.');
    } catch {
      fail('Verification failed. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const handleResendCode = async () => {
    if (resendIn > 0 || loading) return;
    resetFeedback();
    setLoading(true);
    try {
      const outcome = await resendOtpLogin();
      if (outcome.code === 'OTP_REQUIRED') {
        setCodeHint(outcome.message || 'A new code was sent.');
        setResendIn(30);
        setDevCode('');
      } else {
        fail(outcome.message || 'Could not resend.');
      }
    } catch {
      fail('Could not resend — try again.');
    } finally {
      setLoading(false);
    }
  };

  const backToIdentifier = async () => {
    if (isCodeEntry) await cancelOtpLogin().catch(() => undefined);
    setMode('identifier');
    setCode('');
    setCodeHint('');
    setDevCode('');
    resetFeedback();
  };

  // ─── password path ────────────────────────────────────────────────────────

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    resetFeedback();
    setLoading(true);
    try {
      const outcome = await loginDetailed(username.trim(), password, warehouseCode);
      if (!outcome.ok) {
        if (outcome.code === 'PASSWORD_CHANGE_REQUIRED') {
          setRotateUser(outcome.pendingUser?.username || username.trim());
          setCurrentPassword(password);
          setPassword('');
          setConfirmPassword('');
          setMode('rotate');
          setNotice(outcome.message || 'This credential must be rotated before use.');
          return;
        }
        if (outcome.code === 'OTP_REQUIRED') {
          setMode('twofactor');
          setCode('');
          setCodeHint(outcome.message || 'A one-time code was sent to your Telegram.');
          setDevCode('');
          setResendIn(30);
          setPassword('');
          return;
        }
        fail(outcome.message || 'Invalid credentials. Check username and password.');
      } else {
        navigate('/', { replace: true });
      }
    } catch {
      fail('Login failed. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyTwofactor = async (e?: React.FormEvent) => {
    e?.preventDefault();
    resetFeedback();
    setLoading(true);
    try {
      const outcome = await verifyTelegramOtp(code);
      if (outcome.ok) navigate('/', { replace: true });
      else {
        setCode('');
        fail(outcome.message || 'Verification failed.');
      }
    } catch {
      fail('Verification failed. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const handleResendTwofactor = async () => {
    if (resendIn > 0 || loading) return;
    resetFeedback();
    setLoading(true);
    try {
      const outcome = await resendTelegramOtp();
      setCodeHint(outcome.message || 'A new code was sent.');
      setResendIn(30);
    } catch {
      fail('Could not resend — try again.');
    } finally {
      setLoading(false);
    }
  };

  // ─── bootstrap / rotate ───────────────────────────────────────────────────

  const handleBootstrap = async (e: React.FormEvent) => {
    e.preventDefault();
    resetFeedback();
    if (password !== confirmPassword) {
      fail('Passwords do not match.');
      return;
    }
    const strength = validatePasswordStrength(password, username.trim());
    if (!strength.ok) {
      fail(strength.error);
      return;
    }
    setLoading(true);
    try {
      const outcome = await bootstrapFirstAdmin({
        username: username.trim(),
        password,
        displayName: displayName.trim() || undefined,
        email: email.trim() || undefined,
        warehouseCode,
      });
      if (outcome.ok) navigate('/', { replace: true });
      else fail(outcome.message || 'Bootstrap was refused.');
    } catch (err) {
      fail(err instanceof Error ? err.message : 'Bootstrap failed.');
    } finally {
      setLoading(false);
    }
  };

  const handleRotate = async (e: React.FormEvent) => {
    e.preventDefault();
    resetFeedback();
    if (password !== confirmPassword) {
      fail('New passwords do not match.');
      return;
    }
    const strength = validatePasswordStrength(password, rotateUser.trim() || username.trim());
    if (!strength.ok) {
      fail(strength.error);
      return;
    }
    setLoading(true);
    try {
      const result = await rotatePassword({
        username: rotateUser.trim() || username.trim(),
        currentPassword,
        newPassword: password,
      });
      if (result.ok) {
        setMode('identifier');
        setPassword('');
        setConfirmPassword('');
        setCurrentPassword('');
        setIdentifier(rotateUser.trim() || username.trim());
        setNotice(`${result.message} Sign in with the new credential.`);
      } else {
        fail(result.message);
      }
    } catch (err) {
      fail(err instanceof Error ? err.message : 'Rotation failed.');
    } finally {
      setLoading(false);
    }
  };

  const passwordIssue =
    password.length > 0
      ? (() => {
          const check = validatePasswordStrength(password, username.trim() || rotateUser.trim());
          return check.ok ? '' : check.error;
        })()
      : '';

  if (user) return <Navigate to="/" replace />;

  const warehouseOptions =
    warehouses.length > 0 ? warehouses : [{ code: WMS_DEFAULT_WAREHOUSE, name: 'Default facility' }];

  // Delivery caption for the identifier step, derived from what is configured.
  const phoneTyped = isPhoneIdentifier(identifier);
  const deliveryCaption = phoneTyped
    ? gatewayReady
      ? `Telegram Gateway will deliver the code to the Telegram account on that number${gatewaySender ? `, signed by @${gatewaySender}` : ''}.`
      : 'Phone sign-in needs Telegram Gateway configured by an administrator — use your e-mail or Telegram handle instead.'
    : `One-time code from ${botUsername ? `@${botUsername}` : '@Yesi_WMSBot'} on Telegram or by e-mail. No password needed.`;

  return (
    <div className="relative min-h-[100dvh] w-full overflow-x-hidden overflow-y-auto bg-[#08130f]">
      <Backdrop />

      <div className="relative z-10 flex min-h-[100dvh] flex-col items-center justify-center px-4 pb-16 pt-10">
        <motion.div
          initial={{ opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.55, ease: [0.22, 1, 0.36, 1] }}
          className="flex w-full max-w-[404px] flex-col items-center"
        >
          <BrandMark />

          {/* card */}
          <motion.div
            animate={shake ? { x: [0, -9, 9, -7, 7, 0] } : { x: 0 }}
            transition={{ duration: 0.45 }}
            className="mt-6 w-full rounded-[18px] px-5 py-6 sm:px-6"
            style={CARD_STYLE}
          >
            <div className="mb-5 flex items-baseline justify-between gap-3">
              <h2 className="text-[23px] font-semibold tracking-tight text-white">{HEADINGS[mode]}</h2>
              {mode !== 'identifier' && (
                <span className="text-[10px] uppercase tracking-[0.16em] text-[#4ade80]/70 font-mono">
                  {WMS_TENANT_CODE}
                </span>
              )}
            </div>

            {/* ── identifier ─────────────────────────────────────────────── */}
            {mode === 'identifier' && (
              bootstrapStatus ? (
                <form onSubmit={handleGetCode} className="space-y-4">
                  <div className="relative">
                    <input
                      type="text"
                      autoComplete="username"
                      autoFocus
                      value={identifier}
                      onChange={(e) => setIdentifier(e.target.value)}
                      placeholder="Email, Telegram or phone number"
                      aria-label="Email, Telegram or phone number"
                      className={`${FIELD_CLASS} pr-11`}
                    />
                    <div className="absolute right-3.5 top-1/2 -translate-y-1/2">
                      <IdentifierIcon value={identifier} />
                    </div>
                  </div>

                  <Feedback notice={notice} error={error} />

                  <PrimaryButton loading={loading}>{loading ? 'Sending code…' : 'Get code'}</PrimaryButton>

                  <p className="text-[12px] leading-relaxed text-center text-white/40 px-1">
                    {deliveryCaption}
                  </p>

                  <div className="pt-1">
                    <button
                      type="button"
                      onClick={() => {
                        resetFeedback();
                        setMode('password');
                      }}
                      className="mx-auto flex items-center justify-center gap-2 text-[12.5px] text-white/70 hover:text-white transition-colors py-1"
                    >
                      <KeyRound className="w-3.5 h-3.5" />
                      Sign in with username &amp; password
                    </button>
                  </div>
                </form>
              ) : (
                <div className="space-y-3 text-center" role={bootstrapLoadError ? 'alert' : 'status'}>
                  {bootstrapLoadError ? (
                    <>
                      <p className="text-sm text-rose-200">{bootstrapLoadError}</p>
                      <button
                        type="button"
                        onClick={() => setBootstrapRetry((attempt) => attempt + 1)}
                        className="text-xs font-medium text-emerald-300 hover:text-emerald-200"
                      >
                        Retry setup check
                      </button>
                    </>
                  ) : (
                    <>
                      <span className="mx-auto block h-5 w-5 rounded-full border-2 border-emerald-200/30 border-t-emerald-300 animate-spin" />
                      <p className="text-xs text-white/55">Checking secure sign-in setup…</p>
                    </>
                  )}
                </div>
              )
            )}

            {/* ── code entry ─────────────────────────────────────────────── */}
            {isCodeEntry && (
              <form
                onSubmit={mode === 'code' ? handleVerifyCode : handleVerifyTwofactor}
                className="space-y-4"
              >
                <div className="rounded-xl border border-[#34d399]/20 bg-[#10b981]/[0.07] px-4 py-3">
                  <p className="flex items-center gap-2 text-[12px] font-medium text-[#d8fbe9]">
                    {pendingOtpLogin?.channel === 'email' ? (
                      <Mail className="w-3.5 h-3.5 shrink-0 text-[#4ade80]" />
                    ) : pendingOtpLogin?.channel === 'gateway' ? (
                      <Smartphone className="w-3.5 h-3.5 shrink-0 text-[#4ade80]" />
                    ) : (
                      <Send className="w-3.5 h-3.5 shrink-0 text-[#4ade80]" />
                    )}
                    {mode === 'code'
                      ? `Code sent via ${channelLabel(pendingOtpLogin?.channel ?? 'telegram')}`
                      : 'Telegram one-time code required'}
                  </p>
                  <p className="mt-1 text-[11px] text-white/50">
                    {mode === 'code'
                      ? `Destination: ${pendingOtpLogin?.maskedDestination ?? '—'}`
                      : pendingOtpUser
                        ? `Operator: ${pendingOtpUser.username}`
                        : 'Check your Telegram chat.'}
                  </p>
                  {codeHint && <p className="mt-1.5 text-[11px] text-white/35">{codeHint}</p>}
                </div>

                <OtpBoxes
                  value={code}
                  onChange={setCode}
                  disabled={loading}
                  autoFocus
                  length={codeLength}
                  ariaLabel="One-time code"
                />

                <div className="flex items-center justify-between text-[10px] text-white/30">
                  <span>{codeLength} digits · valid 5 minutes</span>
                  <button
                    type="button"
                    onClick={mode === 'code' ? handleResendCode : handleResendTwofactor}
                    disabled={resendIn > 0 || loading}
                    className="text-[#4ade80] hover:text-[#86efac] disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                  >
                    {resendIn > 0 ? `Resend in ${resendIn}s` : 'Resend code'}
                  </button>
                </div>

                {devCode && (
                  <p role="note" className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200 font-mono">
                    DEV echo — code: {devCode}
                  </p>
                )}

                <Feedback notice={notice} error={error} />

                <PrimaryButton loading={loading} disabled={code.length !== codeLength}>
                  {loading ? 'Verifying…' : (
                    <>
                      <ShieldCheck className="w-4 h-4" />
                      Verify &amp; continue
                    </>
                  )}
                </PrimaryButton>

                <button
                  type="button"
                  onClick={backToIdentifier}
                  className="mx-auto flex items-center gap-1.5 text-[11.5px] text-white/45 hover:text-white/80 transition-colors"
                >
                  <ArrowLeft className="w-3 h-3" />
                  {mode === 'twofactor' ? 'Back to sign-in' : 'Use a different account'}
                </button>
              </form>
            )}

            {/* ── password ───────────────────────────────────────────────── */}
            {mode === 'password' && (
              <form onSubmit={handleSubmit} className="space-y-4">
                <div>
                  <FieldLabel>Username or email</FieldLabel>
                  <input
                    type="text"
                    autoComplete="username"
                    autoFocus
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="Username or email"
                    className={`${FIELD_CLASS} font-mono`}
                  />
                </div>
                <div>
                  <FieldLabel>Password</FieldLabel>
                  <div className="relative">
                    <input
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="current-password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="••••••••"
                      className={`${FIELD_CLASS} pr-11`}
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      className="absolute right-3 top-1/2 -translate-y-1/2 p-1 text-white/30 hover:text-white/70 transition-colors"
                      tabIndex={-1}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>
                <div>
                  <FieldLabel>Warehouse facility</FieldLabel>
                  <select
                    value={warehouseCode}
                    onChange={(e) => setWarehouseCode(e.target.value)}
                    className={`${FIELD_CLASS} py-3 text-xs font-mono`}
                  >
                    {warehouseOptions.map((w) => (
                      <option key={w.code} value={w.code} className="bg-[#0a1712]">
                        {w.code} — {w.name}
                      </option>
                    ))}
                    {warehouses.length > 0 && !warehouses.some((w) => w.code === warehouseCode) && (
                      <option value={warehouseCode} className="bg-[#0a1712]">
                        {warehouseCode} — (configured default)
                      </option>
                    )}
                  </select>
                </div>

                <Feedback notice={notice} error={error} />

                <PrimaryButton loading={loading} disabled={!password || !username}>
                  {loading ? 'Authenticating…' : 'Sign in'}
                </PrimaryButton>

                <button
                  type="button"
                  onClick={() => {
                    resetFeedback();
                    setMode('identifier');
                  }}
                  className="mx-auto flex items-center gap-1.5 text-[11.5px] text-white/45 hover:text-white/80 transition-colors"
                >
                  <ArrowLeft className="w-3 h-3" />
                  Back to one-time code
                </button>
              </form>
            )}

            {/* ── bootstrap ──────────────────────────────────────────────── */}
            {mode === 'bootstrap' && (
              <form onSubmit={handleBootstrap} className="space-y-4">
                <div className="flex items-start gap-3 rounded-xl border border-emerald-500/20 bg-emerald-500/[0.07] px-4 py-3">
                  <UserPlus className="mt-0.5 w-4 h-4 shrink-0 text-emerald-400/80" />
                  <div>
                    <p className="text-[12px] font-medium text-emerald-100/90">
                      Create the first administrator for {WMS_TENANT_CODE}
                    </p>
                    <p className="mt-0.5 text-[11px] text-white/50">
                      Tenant{' '}
                      <span className="font-mono">{bootstrapStatus?.tenant_code || WMS_TENANT_CODE}</span> ·{' '}
                      {bootstrapStatus?.active_users ?? 0} active account(s). Bootstrap runs once and then
                      closes permanently.
                    </p>
                  </div>
                </div>
                <div>
                  <FieldLabel>New administrator username</FieldLabel>
                  <input
                    type="text"
                    autoComplete="username"
                    autoFocus
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="floor.admin"
                    pattern="[A-Za-z0-9._-]{3,32}"
                    className={`${FIELD_CLASS} font-mono`}
                  />
                  <p className="ml-0.5 mt-1 text-[10px] text-white/30">
                    3–32 characters: letters, digits, dot, dash, underscore.
                  </p>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div>
                    <FieldLabel>Display name</FieldLabel>
                    <input
                      type="text"
                      autoComplete="name"
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                      placeholder="Floor Administrator"
                      className={FIELD_CLASS}
                    />
                  </div>
                  <div>
                    <FieldLabel>
                      <span className="inline-flex items-center gap-1">
                        <Mail className="w-3 h-3 text-[#4ade80]" /> Email (enables codes)
                      </span>
                    </FieldLabel>
                    <input
                      type="email"
                      autoComplete="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="ops@yesi.ae"
                      className={FIELD_CLASS}
                    />
                  </div>
                </div>
                <div>
                  <FieldLabel>New password</FieldLabel>
                  <input
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="••••••••"
                    className={FIELD_CLASS}
                  />
                  <p className={`ml-0.5 mt-1 text-[10px] ${passwordIssue ? 'text-amber-400/80' : 'text-white/30'}`}>
                    {passwordIssue || 'Minimum 10 characters with at least 3 of: lowercase, uppercase, digit, symbol.'}
                  </p>
                </div>
                <div>
                  <FieldLabel>Confirm new password</FieldLabel>
                  <input
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="••••••••"
                    className={`${FIELD_CLASS} ${
                      confirmPassword.length > 0 && confirmPassword !== password
                        ? 'border-rose-500/40 focus:border-rose-400/50'
                        : ''
                    }`}
                  />
                  {confirmPassword.length > 0 && confirmPassword !== password && (
                    <p className="ml-0.5 mt-1 text-[10px] text-rose-400/80">Passwords do not match.</p>
                  )}
                </div>
                <div>
                  <FieldLabel>Warehouse facility</FieldLabel>
                  <select
                    value={warehouseCode}
                    onChange={(e) => setWarehouseCode(e.target.value)}
                    className={`${FIELD_CLASS} py-3 text-xs font-mono`}
                  >
                    {warehouseOptions.map((w) => (
                      <option key={w.code} value={w.code} className="bg-[#0a1712]">
                        {w.code} — {w.name}
                      </option>
                    ))}
                  </select>
                </div>

                <Feedback notice={notice} error={error} />

                <PrimaryButton
                  loading={loading}
                  disabled={!password || !username || password !== confirmPassword || Boolean(passwordIssue)}
                >
                  {loading ? 'Creating administrator…' : (
                    <>
                      <UserPlus className="w-4 h-4" /> Create administrator
                    </>
                  )}
                </PrimaryButton>
              </form>
            )}

            {/* ── rotate ─────────────────────────────────────────────────── */}
            {mode === 'rotate' && (
              <form onSubmit={handleRotate} className="space-y-4">
                <div className="flex items-start gap-3 rounded-xl border border-amber-500/20 bg-amber-500/[0.07] px-4 py-3">
                  <KeyRound className="mt-0.5 w-4 h-4 shrink-0 text-amber-400/80" />
                  <div>
                    <p className="text-[12px] font-medium text-amber-100/90">Mandatory credential rotation</p>
                    <p className="mt-0.5 text-[11px] text-white/50">
                      This account carries a legacy or first-run credential. Rotating clears the flag and revokes
                      other sessions.
                    </p>
                  </div>
                </div>
                <div>
                  <FieldLabel>Operator</FieldLabel>
                  <input
                    type="text"
                    autoComplete="username"
                    value={rotateUser}
                    onChange={(e) => setRotateUser(e.target.value)}
                    placeholder="username"
                    className={`${FIELD_CLASS} font-mono`}
                  />
                </div>
                <div>
                  <FieldLabel>Current password</FieldLabel>
                  <input
                    type="password"
                    autoComplete="current-password"
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                    placeholder="••••••••"
                    className={FIELD_CLASS}
                  />
                </div>
                <div>
                  <FieldLabel>New password</FieldLabel>
                  <input
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="••••••••"
                    className={FIELD_CLASS}
                  />
                  <p className={`ml-0.5 mt-1 text-[10px] ${passwordIssue ? 'text-amber-400/80' : 'text-white/30'}`}>
                    {passwordIssue || 'Minimum 10 characters with at least 3 of: lowercase, uppercase, digit, symbol.'}
                  </p>
                </div>
                <div>
                  <FieldLabel>Confirm new password</FieldLabel>
                  <input
                    type={showPassword ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="••••••••"
                    className={`${FIELD_CLASS} ${
                      confirmPassword.length > 0 && confirmPassword !== password
                        ? 'border-rose-500/40 focus:border-rose-400/50'
                        : ''
                    }`}
                  />
                  {confirmPassword.length > 0 && confirmPassword !== password && (
                    <p className="ml-0.5 mt-1 text-[10px] text-rose-400/80">Passwords do not match.</p>
                  )}
                </div>

                <Feedback notice={notice} error={error} />

                <PrimaryButton
                  loading={loading}
                  disabled={!password || !rotateUser || password !== confirmPassword || Boolean(passwordIssue)}
                >
                  {loading ? 'Rotating credential…' : (
                    <>
                      <KeyRound className="w-4 h-4" /> Set new password
                    </>
                  )}
                </PrimaryButton>

                <button
                  type="button"
                  onClick={() => {
                    resetFeedback();
                    setMode('identifier');
                  }}
                  className="mx-auto flex items-center gap-1.5 text-[11.5px] text-white/45 hover:text-white/80 transition-colors"
                >
                  <ArrowLeft className="w-3 h-3" /> Back
                </button>
              </form>
            )}
          </motion.div>

          {/* hint under the card */}
          <AnimatePresence>
            {(codeHint || notice) && !isCodeEntry && (
              <motion.p
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                className="mt-3 max-w-[360px] text-center text-[11px] text-white/35"
              >
                {codeHint || notice}
              </motion.p>
            )}
          </AnimatePresence>
        </motion.div>
      </div>

      {/* footer brand */}
      <div className="absolute bottom-5 left-1/2 z-10 -translate-x-1/2 sm:left-6 sm:translate-x-0">
        <span className="flex items-center gap-1.5 text-[15px] font-semibold tracking-tight">
          <span className="grid h-[17px] w-[17px] place-items-center rounded-full border border-white/30 text-[9px] leading-none text-white/40">
            ©
          </span>
          <span className="lowercase">
            <span className="bg-gradient-to-r from-[#a3e635] to-[#2dd4bf] bg-clip-text text-transparent">
              yesi
            </span>
            <span className="text-white/60">.ae</span>
          </span>
        </span>
      </div>

      {/* gateway posture chip — only when a phone path is live */}
      {gatewayReady && mode === 'identifier' && (
        <div className="pointer-events-none absolute right-5 top-5 z-10 hidden sm:flex items-center gap-1.5 rounded-full border border-[#34d399]/25 bg-[#0b1f18]/80 px-3 py-1 text-[10px] font-medium text-[#86efac]/80">
          <Phone className="h-3 w-3" />
          Telegram Gateway live
        </div>
      )}
    </div>
  );
}
