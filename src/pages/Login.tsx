import { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { useAuth, type BootstrapStatus } from '@/lib/auth';
import { validatePasswordStrength } from '@/lib/db';
import { WMS_DEFAULT_WAREHOUSE, WMS_TENANT_CODE } from '@/lib/supabase';
import { listCloudWarehouses } from '@/lib/supabaseSync';
import { YesiLogo, YesiWordmark } from '@/components/YesiLogo';
import { channelLabel, classifyIdentifier } from '@/lib/otpChannels';
import { Eye, EyeOff, Send, Mail, Phone, KeyRound, UserPlus, ShieldCheck, ArrowLeft, AtSign } from 'lucide-react';
import { Navigate, useNavigate } from 'react-router-dom';

// ─── backdrop recreating the reference art ──────────────────────────────────

function MeshBackdrop() {
  return (
    <>
      {/* low-poly triangle mesh — top-left, like the reference */}
      <svg className="absolute top-0 left-0 w-[460px] h-[420px] opacity-[0.20]" viewBox="0 0 460 420" fill="none" aria-hidden>
        <g stroke="#3ec9a7" strokeWidth="1">
          <path d="M0 60L120 0L90 110L0 60Z" />
          <path d="M90 110L190 40L230 150L90 110Z" />
          <path d="M0 60L90 110L40 200L0 170Z" />
          <path d="M40 200L90 110L230 150L150 240L40 200Z" />
          <path d="M190 40L320 0L230 150" />
          <path d="M230 150L320 90L360 190L150 240" />
        </g>
        <g fill="#7ceccb">
          <circle cx="90" cy="110" r="2.5" />
          <circle cx="230" cy="150" r="2.5" />
          <circle cx="40" cy="200" r="2.5" />
        </g>
      </svg>
      {/* circuit traces — bottom-right */}
      <svg className="absolute bottom-0 right-0 w-[420px] h-[380px] opacity-[0.22]" viewBox="0 0 420 380" fill="none" aria-hidden>
        <g stroke="#3ec9a7" strokeWidth="1">
          <path d="M420 40h-90v50h-60" />
          <path d="M420 120h-50v70h-80v60" />
          <path d="M290 0v60h60" />
          <path d="M420 220h-110" />
          <path d="M250 380v-60h70" />
          <path d="M180 380v-40h-40" />
        </g>
        <g fill="#7ceccb">
          <circle cx="270" cy="90" r="2.5" />
          <circle cx="290" cy="250" r="2.5" />
          <circle cx="310" cy="60" r="2.5" />
          <circle cx="250" cy="320" r="2.5" />
          <circle cx="140" cy="340" r="2.5" />
        </g>
        <path d="M420 300l-60-60" stroke="#3ec9a7" strokeWidth="1" />
      </svg>
    </>
  );
}

function ReferenceBackdrop() {
  const streaks = useMemo(
    () => [
      { top: '12%', left: '-12%', w: '70%', o: 0.06, d: 16 },
      { top: '38%', left: '30%', w: '80%', o: 0.08, d: 20 },
      { top: '70%', left: '-6%', w: '64%', o: 0.05, d: 14 },
    ],
    [],
  );
  return (
    <div className="absolute inset-0 overflow-hidden pointer-events-none" aria-hidden>
      {/* base — the reference's deep teal-slate */}
      <div
        className="absolute inset-0"
        style={{ background: 'linear-gradient(158deg, #1e2f2b 0%, #14241f 42%, #0b1713 100%)' }}
      />
      {/* diagonal light streaks */}
      {streaks.map((s, i) => (
        <motion.div
          key={i}
          className="absolute h-40 -rotate-[24deg]"
          style={{
            top: s.top,
            left: s.left,
            width: s.w,
            background: `linear-gradient(90deg, transparent, rgba(190,242,180,${s.o}) 45%, rgba(45,212,191,${s.o * 0.9}) 60%, transparent)`,
          }}
          animate={{ x: [0, 34, 0], opacity: [0.75, 1, 0.75] }}
          transition={{ duration: s.d, repeat: Infinity, ease: 'easeInOut' }}
        />
      ))}
      {/* lime-green glow — top left */}
      <div
        className="absolute -top-24 left-[4%] w-[30rem] h-[30rem] rounded-full blur-3xl"
        style={{ background: 'radial-gradient(circle, rgba(74,222,128,0.28) 0%, transparent 68%)' }}
      />
      {/* teal glow — bottom right */}
      <div
        className="absolute bottom-[-6rem] right-[-4rem] w-[26rem] h-[26rem] rounded-full blur-3xl"
        style={{ background: 'radial-gradient(circle, rgba(45,212,191,0.20) 0%, transparent 70%)' }}
      />
      <MeshBackdrop />
      {/* vignette */}
      <div
        className="absolute inset-0"
        style={{ background: 'radial-gradient(ellipse at 50% 42%, transparent 0%, rgba(5,12,9,0.55) 78%)' }}
      />
    </div>
  );
}

// ─── segmented one-time-code input ──────────────────────────────────────────

function OtpBoxes({
  value,
  onChange,
  disabled,
  autoFocus = false,
  ariaLabel = 'One-time code',
}: {
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  autoFocus?: boolean;
  ariaLabel?: string;
}) {
  const refs = useRef<Array<HTMLInputElement | null>>([]);
  const digits = useMemo(() => {
    const arr = Array.from({ length: 6 }, (_, i) => value[i] ?? '');
    return arr;
  }, [value]);

  const commit = (index: number, digit: string) => {
    const chars = digits.slice();
    chars[index] = digit;
    onChange(chars.join('').slice(0, 6));
    if (digit && index < 5) refs.current[index + 1]?.focus();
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
              // multi-char insertion (paste, autofill or IME composition) —
              // distribute the chunk across the boxes from this one onward
              const chars = digits.slice();
              for (let k = 0; k < raw.length && i + k < 6; k++) chars[i + k] = raw[k];
              onChange(chars.join('').slice(0, 6));
              refs.current[Math.min(5, i + raw.length)]?.focus();
              return;
            }
            // typing over a filled box replaces it with the last keystroke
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
            const pasted = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6);
            if (pasted) {
              onChange(pasted);
              refs.current[Math.min(5, pasted.length - 1)]?.focus();
            }
          }}
          className="h-[52px] w-full min-w-0 rounded-[10px] bg-[#0a1411]/80 border border-[#2f6b5e]/70 text-center text-xl font-bold text-white placeholder:text-white/20 focus:outline-none focus:border-[#34d399] focus:ring-1 focus:ring-[#34d399]/40 transition-colors font-mono"
        />
      ))}
    </div>
  );
}

// ─── channel detection icon for the identifier field ────────────────────────

function IdentifierIcon({ value }: { value: string }) {
  const classified = classifyIdentifier(value);
  if (!value.trim()) return null;
  if (classified.kind === 'email') return <Mail className="w-4 h-4 text-[#34d399]" />;
  if (classified.kind === 'phone') return <Phone className="w-4 h-4 text-[#34d399]" />;
  if (classified.kind === 'telegram') return <Send className="w-4 h-4 text-[#34d399]" />;
  return <AtSign className="w-4 h-4 text-[#34d399]/60" />;
}

const FEATURES = [
  { icon: Mail, label: 'Instant fulfill' },
  { icon: ShieldCheck, label: 'Scan audit' },
  { icon: Send, label: 'Neural ops' },
  { icon: KeyRound, label: 'Adaptation' },
];

type LoginMode = 'identifier' | 'code' | 'password' | 'twofactor' | 'bootstrap' | 'rotate';

const GREEN_BUTTON =
  'relative w-full py-3.5 rounded-[10px] font-bold text-[13px] uppercase tracking-[0.14em] text-white overflow-hidden disabled:opacity-45 disabled:cursor-not-allowed';
const GREEN_BUTTON_STYLE = {
  background: 'linear-gradient(92deg, #9ccc3d 0%, #10b981 55%, #0d9488 100%)',
  boxShadow: '0 10px 26px rgba(16,185,129,0.38), inset 0 1px 0 rgba(255,255,255,0.28)',
};

const FIELD_CLASS =
  'w-full rounded-[10px] bg-[#0a1411]/80 border border-[#2f6b5e]/70 px-4 py-3 text-[15px] text-white placeholder:text-[#8fb8ab]/70 focus:outline-none focus:border-[#34d399] focus:ring-1 focus:ring-[#34d399]/40 transition-colors';

function FieldLabel({ children }: { children: React.ReactNode }) {
  return (
    <label className="block text-[10px] uppercase tracking-[0.18em] text-white/40 font-medium ml-0.5 mb-1.5">
      {children}
    </label>
  );
}

export default function Login() {
  const {
    loginDetailed,
    user,
    mustChangePassword,
    getBootstrapStatus,
    bootstrapFirstAdmin,
    rotatePassword,
    verifyTelegramOtp,
    resendTelegramOtp,
    requestOtpLogin,
    verifyOtpLogin,
    resendOtpLogin,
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

  // password / bootstrap / rotate state (preserved v1.7 flows)
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [warehouseCode, setWarehouseCode] = useState(WMS_DEFAULT_WAREHOUSE);
  const [bootstrapStatus, setBootstrapStatus] = useState<BootstrapStatus | null>(null);
  const [warehouses, setWarehouses] = useState<Array<{ code: string; name: string }>>([]);
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [rotateUser, setRotateUser] = useState('');

  const otpTickerActive = resendIn > 0;
  useEffect(() => {
    if (!otpTickerActive) return;
    const t = setInterval(() => setResendIn((v) => (v > 0 ? v - 1 : 0)), 1000);
    return () => clearInterval(t);
  }, [otpTickerActive]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const status = await getBootstrapStatus();
      if (cancelled) return;
      setBootstrapStatus(status);
      setMode((m) => (m === 'identifier' && status.bootstrap_required ? 'bootstrap' : m));

      const cloud = await listCloudWarehouses();
      if (cancelled) return;
      if (cloud.length > 0) {
        setWarehouses(cloud.filter((w) => w.status === 'active').map((w) => ({ code: w.code, name: w.name })));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [getBootstrapStatus]);

  useEffect(() => {
    if (mustChangePassword && (mode === 'password' || mode === 'identifier')) {
      setMode('rotate');
      setRotateUser(username.trim() || pendingOtpLogin?.username || '');
      setCurrentPassword(password);
    }
  }, [mustChangePassword, mode, username, password, pendingOtpLogin]);

  const fail = useCallback((message: string) => {
    setError(message);
    setShake(true);
    setTimeout(() => setShake(false), 500);
  }, []);

  const resetFeedback = () => {
    setError('');
    setNotice('');
  };

  if (user) {
    return <Navigate to="/" replace />;
  }

  // ─── OTP-first handlers ────────────────────────────────────────────────────

  const handleGetCode = async (e: React.FormEvent) => {
    e.preventDefault();
    resetFeedback();
    if (!identifier.trim()) {
      fail('Enter your e-mail, Telegram handle, phone number or username.');
      return;
    }
    setLoading(true);
    try {
      const outcome = await requestOtpLogin(identifier.trim());
      if (outcome.ok) {
        setCodeHint(outcome.message);
        setDevCode(outcome.devCode ?? '');
        setCode('');
        setMode('code');
        setResendIn(30);
      } else {
        fail(outcome.message);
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
    if (code.length !== 6) {
      fail('Enter the 6-digit code.');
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

  const backToIdentifier = () => {
    setMode('identifier');
    setCode('');
    setCodeHint('');
    setDevCode('');
    resetFeedback();
  };

  // ─── password path (preserved v1.7 semantics incl. Telegram 2FA hold) ─────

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
      if (outcome.ok) {
        navigate('/', { replace: true });
      } else {
        setCode('');
        setError(outcome.message || 'Verification failed.');
        setShake(true);
        setTimeout(() => setShake(false), 500);
      }
    } catch {
      setError('Verification failed. Please try again.');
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
      setError('Could not resend — try again.');
    } finally {
      setLoading(false);
    }
  };

  // ─── bootstrap / rotate (preserved) ────────────────────────────────────────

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
      if (outcome.ok) {
        navigate('/', { replace: true });
      } else {
        fail(outcome.message || 'Bootstrap was refused.');
      }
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
        currentPassword: currentPassword,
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

  const heading =
    mode === 'bootstrap'
      ? 'First-Run Setup'
      : mode === 'rotate'
        ? 'Credential Rotation'
        : mode === 'code'
          ? 'Enter code'
          : mode === 'twofactor'
            ? 'Two-Factor Check'
            : mode === 'password'
              ? 'Log in'
              : 'Log in';

  const isCodeEntry = mode === 'code' || mode === 'twofactor';

  return (
    <div className="relative min-h-[100dvh] w-full overflow-hidden text-white">
      <ReferenceBackdrop />

      {/* feature chips — reference's top row */}
      <motion.div
        initial={{ opacity: 0, y: -8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ delay: 0.15, duration: 0.5 }}
        className="absolute top-5 left-1/2 -translate-x-1/2 z-10 flex gap-2"
      >
        {FEATURES.map((f) => (
          <div
            key={f.label}
            className="flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-white/10 bg-white/[0.04] backdrop-blur-sm text-[10px] text-white/55"
          >
            <f.icon className="w-3 h-3 text-[#34d399]" />
            {f.label}
          </div>
        ))}
      </motion.div>

      {/* © footer — reference bottom-left */}
      <motion.p
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        transition={{ delay: 0.6, duration: 0.6 }}
        className="absolute bottom-5 left-6 z-10 text-[13px] text-white/40 select-none"
      >
        © 2024 - 2026
      </motion.p>

      {/* centre column */}
      <div className="relative z-10 flex min-h-[100dvh] flex-col items-center justify-center px-4 py-14">
        <motion.div
          initial={{ opacity: 0, y: 18 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.55, ease: [0.22, 1, 0.36, 1] }}
          className="w-full max-w-[400px] flex flex-col items-center"
        >
          {/* brand */}
          <YesiLogo size={116} />
          <YesiWordmark className="text-[42px] leading-tight mt-2" />

          {/* glass card */}
          <motion.div
            animate={shake ? { x: [0, -10, 10, -8, 8, 0] } : { x: 0 }}
            transition={{ duration: 0.45 }}
            className="w-full mt-7 rounded-[20px] border border-[#9ce3c2]/[0.14] backdrop-blur-xl px-6 py-7 sm:px-7"
            style={{
              background: 'linear-gradient(168deg, rgba(22,38,34,0.62) 0%, rgba(13,24,20,0.68) 100%)',
              boxShadow: '0 24px 48px rgba(3,10,7,0.55), inset 0 1px 0 rgba(255,255,255,0.07)',
            }}
          >
            <h1 className="text-[26px] font-semibold tracking-tight text-white mb-5">{heading}</h1>

            {mode === 'identifier' && (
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
                    className={`${FIELD_CLASS} pr-10`}
                  />
                  <div className="absolute right-3.5 top-1/2 -translate-y-1/2">
                    <IdentifierIcon value={identifier} />
                  </div>
                </div>

                <AnimatePresence>
                  {notice && (
                    <motion.p initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/20 rounded-lg px-3 py-2">
                      {notice}
                    </motion.p>
                  )}
                  {error && (
                    <motion.p role="alert" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} className="text-xs text-rose-400 bg-rose-500/10 border border-rose-500/20 rounded-lg px-3 py-2">
                      {error}
                    </motion.p>
                  )}
                </AnimatePresence>

                <motion.button type="submit" disabled={loading} whileHover={{ scale: loading ? 1 : 1.012 }} whileTap={{ scale: 0.985 }} className={GREEN_BUTTON} style={GREEN_BUTTON_STYLE}>
                  <span className="relative flex items-center justify-center gap-2">
                    {loading ? (
                      <>
                        <span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                        Sending code…
                      </>
                    ) : (
                      'Get code'
                    )}
                  </span>
                </motion.button>

                <p className="text-[11px] text-white/35 text-center">
                  We&apos;ll send a one-time code by Telegram bot or e-mail. No password needed.
                </p>

                <div className="flex items-center gap-3 pt-1">
                  <span className="h-px flex-1 bg-white/10" />
                  <span className="text-[10px] uppercase tracking-wider text-white/30">or</span>
                  <span className="h-px flex-1 bg-white/10" />
                </div>

                <button
                  type="button"
                  onClick={() => {
                    resetFeedback();
                    setMode('password');
                  }}
                  className="w-full flex items-center justify-center gap-2 text-xs text-white/55 hover:text-white/85 transition-colors py-1.5"
                >
                  <KeyRound className="w-3.5 h-3.5" />
                  Sign in with username &amp; password
                </button>
              </form>
            )}

            {isCodeEntry && (
              <form onSubmit={mode === 'code' ? handleVerifyCode : handleVerifyTwofactor} className="space-y-4">
                <div className="rounded-xl bg-[#10b981]/[0.08] border border-[#34d399]/25 px-4 py-3">
                  <p className="text-xs text-sky-100/90 font-medium flex items-center gap-2">
                    {pendingOtpLogin?.channel === 'email' ? (
                      <Mail className="w-3.5 h-3.5 text-[#34d399] shrink-0" />
                    ) : (
                      <Send className="w-3.5 h-3.5 text-[#34d399] shrink-0" />
                    )}
                    {mode === 'code'
                      ? `Code sent via ${channelLabel(pendingOtpLogin?.channel ?? 'telegram')}`
                      : 'Telegram one-time code required'}
                  </p>
                  <p className="text-[11px] text-white/50 mt-1">
                    {mode === 'code'
                      ? `Destination: ${pendingOtpLogin?.maskedDestination ?? '—'}`
                      : pendingOtpUser
                        ? `Operator: ${pendingOtpUser.username}`
                        : 'Check your Telegram chat.'}
                  </p>
                </div>

                <OtpBoxes value={code} onChange={setCode} disabled={loading} autoFocus />

                <p className="text-[10px] text-white/30 -mt-1">
                  6 digits · valid 5 minutes · {resendIn > 0 ? `resend in ${resendIn}s` : 'resend available'}
                </p>

                {devCode && (
                  <p role="note" className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200 font-mono">
                    DEV echo — code: {devCode}
                  </p>
                )}

                <AnimatePresence>
                  {notice && (
                    <motion.p initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/20 rounded-lg px-3 py-2">
                      {notice}
                    </motion.p>
                  )}
                  {error && (
                    <motion.p role="alert" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} className="text-xs text-rose-400 bg-rose-500/10 border border-rose-500/20 rounded-lg px-3 py-2">
                      {error}
                    </motion.p>
                  )}
                </AnimatePresence>

                <motion.button type="submit" disabled={loading || code.length !== 6} whileHover={{ scale: loading ? 1 : 1.012 }} whileTap={{ scale: 0.985 }} className={GREEN_BUTTON} style={GREEN_BUTTON_STYLE}>
                  <span className="relative flex items-center justify-center gap-2">
                    {loading ? (
                      <>
                        <span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                        Verifying…
                      </>
                    ) : (
                      <>
                        <ShieldCheck className="w-4 h-4" /> Verify &amp; continue
                      </>
                    )}
                  </span>
                </motion.button>

                <div className="flex items-center justify-between pt-0.5">
                  <button
                    type="button"
                    onClick={mode === 'code' ? handleResendCode : handleResendTwofactor}
                    disabled={resendIn > 0 || loading}
                    className="text-[11px] text-[#34d399] hover:text-[#6ee7b7] disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                  >
                    {resendIn > 0 ? `Resend in ${resendIn}s` : 'Resend code'}
                  </button>
                  <button type="button" onClick={backToIdentifier} className="text-[11px] text-white/40 hover:text-white/70 transition-colors flex items-center gap-1">
                    <ArrowLeft className="w-3 h-3" />
                    {mode === 'twofactor' ? 'Back to sign-in' : 'Use a different account'}
                  </button>
                </div>
              </form>
            )}

            {mode === 'password' && (
              <form onSubmit={handleSubmit} className="space-y-4">
                <div>
                  <FieldLabel>Username</FieldLabel>
                  <input type="text" autoComplete="username" autoFocus value={username} onChange={(e) => setUsername(e.target.value)} placeholder="username" className={`${FIELD_CLASS} font-mono`} />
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
                      className="absolute right-3 top-1/2 -translate-y-1/2 text-white/30 hover:text-white/70 transition-colors p-1"
                      tabIndex={-1}
                      aria-label={showPassword ? 'Hide password' : 'Show password'}
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>
                <div>
                  <FieldLabel>Warehouse Facility Scope</FieldLabel>
                  <select value={warehouseCode} onChange={(e) => setWarehouseCode(e.target.value)} className={`${FIELD_CLASS} text-xs font-mono py-2.5`}>
                    {(warehouses.length > 0 ? warehouses : [{ code: WMS_DEFAULT_WAREHOUSE, name: 'Default facility' }]).map((w) => (
                      <option key={w.code} value={w.code} className="bg-[#0c0c14]">
                        {w.code} — {w.name}
                      </option>
                    ))}
                    {warehouses.length > 0 && !warehouses.some((w) => w.code === warehouseCode) && (
                      <option value={warehouseCode} className="bg-[#0c0c14]">
                        {warehouseCode} — (configured default)
                      </option>
                    )}
                  </select>
                </div>

                <AnimatePresence>
                  {notice && (
                    <motion.p initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/20 rounded-lg px-3 py-2">
                      {notice}
                    </motion.p>
                  )}
                  {error && (
                    <motion.p role="alert" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} className="text-xs text-rose-400 bg-rose-500/10 border border-rose-500/20 rounded-lg px-3 py-2">
                      {error}
                    </motion.p>
                  )}
                </AnimatePresence>

                <motion.button type="submit" disabled={loading || !password || !username} whileHover={{ scale: loading ? 1 : 1.012 }} whileTap={{ scale: 0.985 }} className={GREEN_BUTTON} style={GREEN_BUTTON_STYLE}>
                  <span className="relative flex items-center justify-center gap-2">
                    {loading ? (
                      <>
                        <span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                        Authenticating…
                      </>
                    ) : (
                      'Sign in'
                    )}
                  </span>
                </motion.button>

                <button type="button" onClick={() => { resetFeedback(); setMode('identifier'); }} className="w-full flex items-center justify-center gap-2 text-xs text-white/55 hover:text-white/85 transition-colors pt-1">
                  <ArrowLeft className="w-3.5 h-3.5" />
                  Back to one-time code
                </button>
              </form>
            )}

            {mode === 'bootstrap' && (
              <form onSubmit={handleBootstrap} className="space-y-4">
                <div className="flex items-start gap-3 rounded-xl bg-emerald-500/[0.07] border border-emerald-500/20 px-4 py-3">
                  <UserPlus className="w-4 h-4 text-emerald-400/80 shrink-0 mt-0.5" />
                  <div>
                    <p className="text-xs text-emerald-100/90 font-medium">Create the first administrator for {WMS_TENANT_CODE}</p>
                    <p className="text-[11px] text-white/50 mt-0.5">
                      Tenant <span className="font-mono">{bootstrapStatus?.tenant_code || WMS_TENANT_CODE}</span> ·{' '}
                      {bootstrapStatus?.active_users ?? 0} active account(s). Bootstrap runs once and then closes
                      permanently — the account is written to the audited server registry.
                    </p>
                  </div>
                </div>
                <div>
                  <FieldLabel>New administrator username</FieldLabel>
                  <input type="text" autoComplete="username" autoFocus value={username} onChange={(e) => setUsername(e.target.value)} placeholder="floor.admin" pattern="[A-Za-z0-9._-]{3,32}" className={`${FIELD_CLASS} font-mono`} />
                  <p className="text-[10px] text-white/30 mt-1 ml-0.5">3-32 characters: letters, digits, dot, dash, underscore.</p>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <FieldLabel>Display name</FieldLabel>
                    <input type="text" autoComplete="name" value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="Floor Administrator" className={FIELD_CLASS} />
                  </div>
                  <div>
                    <FieldLabel>
                      <span className="inline-flex items-center gap-1">
                        <Mail className="w-3 h-3 text-[#34d399]" /> Email (enables e-mail codes)
                      </span>
                    </FieldLabel>
                    <input type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="ops@yesi.ae" className={FIELD_CLASS} />
                  </div>
                </div>
                <div>
                  <FieldLabel>New password</FieldLabel>
                  <input type={showPassword ? 'text' : 'password'} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="••••••••" className={`${FIELD_CLASS} pr-11`} />
                  <p className={`text-[10px] mt-1 ml-0.5 ${passwordIssue ? 'text-amber-400/80' : 'text-white/30'}`}>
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
                    className={`${FIELD_CLASS} ${confirmPassword.length > 0 && confirmPassword !== password ? 'border-rose-500/40 focus:border-rose-400/50' : ''}`}
                  />
                  {confirmPassword.length > 0 && confirmPassword !== password && (
                    <p className="text-[10px] text-rose-400/80 mt-1 ml-0.5">Passwords do not match.</p>
                  )}
                </div>
                <div>
                  <FieldLabel>Warehouse Facility Scope</FieldLabel>
                  <select value={warehouseCode} onChange={(e) => setWarehouseCode(e.target.value)} className={`${FIELD_CLASS} text-xs font-mono py-2.5`}>
                    {(warehouses.length > 0 ? warehouses : [{ code: WMS_DEFAULT_WAREHOUSE, name: 'Default facility' }]).map((w) => (
                      <option key={w.code} value={w.code} className="bg-[#0c0c14]">
                        {w.code} — {w.name}
                      </option>
                    ))}
                  </select>
                </div>

                <AnimatePresence>
                  {error && (
                    <motion.p role="alert" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} className="text-xs text-rose-400 bg-rose-500/10 border border-rose-500/20 rounded-lg px-3 py-2">
                      {error}
                    </motion.p>
                  )}
                </AnimatePresence>

                <motion.button type="submit" disabled={loading || !password || !username || password !== confirmPassword || Boolean(passwordIssue)} whileHover={{ scale: loading ? 1 : 1.012 }} whileTap={{ scale: 0.985 }} className={GREEN_BUTTON} style={GREEN_BUTTON_STYLE}>
                  <span className="relative flex items-center justify-center gap-2">
                    {loading ? (
                      <>
                        <span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                        Creating administrator…
                      </>
                    ) : (
                      <>
                        <UserPlus className="w-4 h-4" /> Create first administrator
                      </>
                    )}
                  </span>
                </motion.button>
              </form>
            )}

            {mode === 'rotate' && (
              <form onSubmit={handleRotate} className="space-y-4">
                <div className="flex items-start gap-3 rounded-xl bg-amber-500/[0.07] border border-amber-500/20 px-4 py-3">
                  <KeyRound className="w-4 h-4 text-amber-400/80 shrink-0 mt-0.5" />
                  <div>
                    <p className="text-xs text-amber-100/90 font-medium">Mandatory credential rotation</p>
                    <p className="text-[11px] text-white/50 mt-0.5">
                      This account carries a legacy or first-run credential. Rotating clears the flag and revokes other sessions.
                    </p>
                  </div>
                </div>
                <div>
                  <FieldLabel>Operator</FieldLabel>
                  <input type="text" autoComplete="username" value={rotateUser} onChange={(e) => setRotateUser(e.target.value)} placeholder="username" className={`${FIELD_CLASS} font-mono`} />
                </div>
                <div>
                  <FieldLabel>Current password</FieldLabel>
                  <input type="password" autoComplete="current-password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} placeholder="••••••••" className={FIELD_CLASS} />
                </div>
                <div>
                  <FieldLabel>New password</FieldLabel>
                  <input type={showPassword ? 'text' : 'password'} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="••••••••" className={FIELD_CLASS} />
                  <p className={`text-[10px] mt-1 ml-0.5 ${passwordIssue ? 'text-amber-400/80' : 'text-white/30'}`}>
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
                    className={`${FIELD_CLASS} ${confirmPassword.length > 0 && confirmPassword !== password ? 'border-rose-500/40 focus:border-rose-400/50' : ''}`}
                  />
                  {confirmPassword.length > 0 && confirmPassword !== password && (
                    <p className="text-[10px] text-rose-400/80 mt-1 ml-0.5">Passwords do not match.</p>
                  )}
                </div>

                <AnimatePresence>
                  {notice && (
                    <motion.p initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/20 rounded-lg px-3 py-2">
                      {notice}
                    </motion.p>
                  )}
                  {error && (
                    <motion.p role="alert" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} className="text-xs text-rose-400 bg-rose-500/10 border border-rose-500/20 rounded-lg px-3 py-2">
                      {error}
                    </motion.p>
                  )}
                </AnimatePresence>

                <motion.button type="submit" disabled={loading || !password || !rotateUser || password !== confirmPassword || Boolean(passwordIssue)} whileHover={{ scale: loading ? 1 : 1.012 }} whileTap={{ scale: 0.985 }} className={GREEN_BUTTON} style={GREEN_BUTTON_STYLE}>
                  <span className="relative flex items-center justify-center gap-2">
                    {loading ? (
                      <>
                        <span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                        Rotating credential…
                      </>
                    ) : (
                      <>
                        <KeyRound className="w-4 h-4" /> Set new password
                      </>
                    )}
                  </span>
                </motion.button>

                <button type="button" onClick={() => { resetFeedback(); setMode('identifier'); }} className="w-full flex items-center justify-center gap-2 text-xs text-white/55 hover:text-white/85 transition-colors pt-1">
                  <ArrowLeft className="w-3.5 h-3.5" />
                  Back
                </button>
              </form>
            )}

            <div className="mt-6 pt-4 border-t border-white/[0.07]">
              <p className="text-[10px] text-center text-white/25 font-mono tracking-wide">
                <span className="text-[#34d399]/70">{WMS_TENANT_CODE}</span>
                <span className="mx-2 text-white/15">·</span>
                Warehouse Fulfillment Tool
              </p>
            </div>
          </motion.div>

          {/* codeHint footer (context line under card) */}
          {codeHint && !isCodeEntry && (
            <p className="text-[11px] text-white/35 mt-3 text-center max-w-[360px]">{codeHint}</p>
          )}
        </motion.div>
      </div>
    </div>
  );
}
