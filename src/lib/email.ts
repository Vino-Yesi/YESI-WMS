/**
 * E-mail OTP transport (v3.1) — code delivery alongside the Telegram bot.
 *
 * The app is offline-first and runs on $0/month infrastructure, so e-mail
 * delivery is a thin, pluggable relay rather than a bundled SMTP stack:
 *
 *  1. `VITE_OTP_EMAIL_RELAY_URL` — an HTTPS relay (Zapier/Make/Make-receiving
 *     webhook, your own worker, smtp2go HTTP API fronted by a proxy…) receives
 *     `{ to, subject, text, code }` and owns the actual SMTP hand-off.
 *  2. Without a relay the channel stays configurable but refuses to send in
 *     production builds. In DEV builds (or with `VITE_OTP_DEV_ECHO=1` for a
 *     staging deploy) the freshly generated code is echoed back so the flow
 *     can be exercised end-to-end — clearly flagged, audited, and never the
 *     default behaviour.
 *
 * Security:
 * - the relay URL passes the integration SSRF guard (HTTPS-only, no private hosts)
 * - the plaintext code exists only in memory + the delivery payload — never in
 *   IndexedDB or audits (challenge rows carry the SHA-256 hash, per otp.ts)
 * - every send attempt is audit-logged with the masked destination only
 */

import { logAction } from '@/lib/db';
import { validateEndpointUrl } from '@/lib/integrations/secureEndpoints';
import { maskEmail } from './otpChannels';

export interface EmailOtpSendResult {
  sent: boolean;
  message: string;
  /** DEV/staging echo of the code — production builds never set this. */
  devCode?: string;
  /** masked destination for the login hint */
  maskedTo?: string;
}

interface RelayPayload {
  to: string;
  subject: string;
  text: string;
  code: string;
  brand: string;
}

function relayUrl(): string | null {
  const raw = import.meta.env.VITE_OTP_EMAIL_RELAY_URL as string | undefined;
  if (!raw?.trim()) return null;
  try {
    return validateEndpointUrl(raw.trim());
  } catch {
    return null;
  }
}

function devEchoEnabled(): boolean {
  return import.meta.env.DEV || import.meta.env.VITE_OTP_DEV_ECHO === '1';
}

export function emailOtpTransportStatus(): { mode: 'relay' | 'dev-echo' | 'unconfigured'; relayHost?: string } {
  const url = relayUrl();
  if (url) return { mode: 'relay', relayHost: new URL(url).host };
  return { mode: devEchoEnabled() ? 'dev-echo' : 'unconfigured' };
}

/** Build the human e-mail body (kept simple — relay templates own styling). */
export function renderOtpEmail(code: string, displayName?: string, username?: string): { subject: string; text: string } {
  const subject = `YESI-WMS one-time login code: ${code}`;
  const who = displayName || username || 'operator';
  const text =
    `Hello ${who},\n\n` +
    `Your YESI-WMS one-time login code is ${code}.\n` +
    `It is valid for 5 minutes. Never share this code — the YESI-WMS team will never ask for it.\n\n` +
    `If you did not request this code, ignore this e-mail.`;
  return { subject, text };
}

/**
 * Deliver the code. Never throws — failures become `{ sent:false, message }`
 * so the login flow can surface them without a crash.
 */
export async function sendEmailOtpMail(input: {
  to: string;
  code: string;
  displayName?: string;
  username?: string;
}): Promise<EmailOtpSendResult> {
  const maskedTo = maskEmail(input.to);
  const { subject, text } = renderOtpEmail(input.code, input.displayName, input.username);
  const url = relayUrl();

  if (!url) {
    if (devEchoEnabled()) {
      await logAction('EMAIL_OTP_DEV_ECHO', `DEV echo for ${maskedTo} — no relay configured`, input.username);
      return {
        sent: true,
        message: `DEV ECHO — no e-mail relay configured. Code: ${input.code}`,
        devCode: input.code,
        maskedTo,
      };
    }
    await logAction('EMAIL_OTP_SEND_FAILED', `No relay configured for ${maskedTo}`, input.username);
    return {
      sent: false,
      message: 'E-mail delivery is not configured on this deployment. Contact the administrator.',
      maskedTo,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to: input.to,
        subject,
        text,
        code: input.code,
        brand: 'YESI-WMS',
      } satisfies RelayPayload),
      signal: controller.signal,
    });
    if (!resp.ok) {
      const detail = `HTTP ${resp.status}`;
      await logAction('EMAIL_OTP_SEND_FAILED', `Relay ${new URL(url).host} rejected ${maskedTo}: ${detail}`, input.username);
      return { sent: false, message: `E-mail delivery failed (${detail}).`, maskedTo };
    }
    await logAction('EMAIL_OTP_SENT', `One-time login code mailed to ${maskedTo} via ${new URL(url).host}`, input.username);
    return { sent: true, message: `Code sent to ${maskedTo}.`, maskedTo };
  } catch (e) {
    const reason = e instanceof Error ? e.message : 'network error';
    await logAction('EMAIL_OTP_SEND_FAILED', `Relay ${new URL(url).host} unreachable for ${maskedTo}: ${reason}`, input.username);
    return { sent: false, message: `E-mail delivery failed (${reason}).`, maskedTo };
  } finally {
    clearTimeout(timer);
  }
}
