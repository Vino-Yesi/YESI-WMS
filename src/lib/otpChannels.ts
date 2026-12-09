/**
 * Identifier classification for OTP-first login (v3.2).
 *
 * The sign-in box accepts three shapes of identifier — an e-mail address, a
 * Telegram handle, or a phone number — and maps each to the delivery channel:
 *
 *   ops@yesi.ae          → email channel (SMTP relay)
 *   @vino / vino         → telegram channel (YESI-WMS bot DM to the linked chat)
 *   +971 50 123 4567     → gateway channel (Telegram Gateway API: the code is
 *                          delivered to the Telegram account registered on that
 *                          number — no prior chat link required), falling back
 *                          to a linked bot chat when Gateway is not configured
 *
 * Everything here is pure so the login policy is trivially unit-testable.
 */

export type OtpChannel = 'telegram' | 'email' | 'gateway';

export type ClassifiedIdentifier =
  | { kind: 'email'; email: string }
  | { kind: 'telegram'; handle: string }
  | { kind: 'phone'; phone: string }
  | { kind: 'username'; name: string };

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
/** E.164-ish: optional +, 7–15 digits, tolerates spaces/dashes/parens inside. */
const PHONE_RE = /^\+?[\d\s\-().]{7,20}$/;
/** Strict E.164: + followed by 8–15 digits (Gateway API requires this shape). */
const E164_RE = /^\+[1-9]\d{7,14}$/;

function stripDiacritics(value: string): string {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
}

/** Trim, strip a leading @, collapse inner whitespace for handles. */
export function normalizeIdentifier(raw: string): string {
  const trimmed = stripDiacritics(raw).trim();
  if (trimmed.startsWith('@')) return '@' + trimmed.slice(1).replace(/\s+/g, '').toLowerCase();
  if (EMAIL_RE.test(trimmed)) return trimmed.toLowerCase();
  return trimmed;
}

/**
 * Classify a raw identifier string. Order matters: e-mail wins over phone
 * (an address like 1234567@yesi.ae is an e-mail), a leading @ or a phone-ish
 * digit blob routes to Telegram, anything else is treated as a plain username
 * (which the Telegram link registry can still resolve).
 */
export function classifyIdentifier(raw: string): ClassifiedIdentifier {
  const value = stripDiacritics(raw).trim();
  if (!value) return { kind: 'username', name: '' };

  if (EMAIL_RE.test(value)) return { kind: 'email', email: value.toLowerCase() };

  const compact = value.replace(/[\s\-().]/g, '');
  if (PHONE_RE.test(value) && /^\+?\d{7,15}$/.test(compact)) {
    return { kind: 'phone', phone: compact.startsWith('+') ? compact : `+${compact}` };
  }

  if (value.startsWith('@')) {
    const handle = value.slice(1).replace(/\s+/g, '').toLowerCase();
    return handle ? { kind: 'telegram', handle } : { kind: 'username', name: '' };
  }

  return { kind: 'username', name: value };
}

/**
 * Strict E.164 normalisation for the Telegram Gateway API.
 *
 * `+971 52 446 8664`, `00971524468664`, `971524468664` all become
 * `+971524468664`. Returns null when the value cannot be a real E.164 number
 * (too short/long, non-digits, leading zero without country code).
 */
export function toE164(raw: string): string | null {
  const compact = raw.replace(/[\s\-().]/g, '');
  if (!/^\+?\d+$/.test(compact)) return null;
  let digits = compact.replace(/^\+/, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0')) return null; // national format — country code required
  const candidate = `+${digits}`;
  return E164_RE.test(candidate) ? candidate : null;
}

/** True when the string is a bare phone number (no e-mail/@handle shape). */
export function isPhoneIdentifier(raw: string): boolean {
  const value = raw.trim();
  if (!value || EMAIL_RE.test(value) || value.startsWith('@')) return false;
  const compact = value.replace(/[\s\-().]/g, '');
  return PHONE_RE.test(value) && /^\+?\d{7,15}$/.test(compact);
}

/** The canonical operator username an identifier may resolve to. */
export function candidateUsernames(classified: ClassifiedIdentifier): string[] {
  switch (classified.kind) {
    case 'email':
      return [];
    case 'telegram':
      return [classified.handle];
    case 'phone':
      return [];
    case 'username':
      return classified.name ? [classified.name.toLowerCase()] : [];
  }
}

// ─── masked destination hints (never leak the raw address to the UI log) ────

export function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at <= 0) return '••••';
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const head = local.slice(0, 1);
  const tail = local.length > 2 ? local.slice(-1) : '';
  return `${head}${'•'.repeat(Math.max(3, Math.min(6, local.length - 1 - tail.length)))}${tail}@${domain}`;
}

export function maskPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  const tail = digits.slice(-3);
  return `+•••••${tail}`;
}

export function maskHandle(handle: string): string {
  const clean = handle.replace(/^@/, '');
  if (!clean) return '@••••';
  return `@${clean.slice(0, 2)}${'•'.repeat(Math.max(3, clean.length - 2))}`;
}

export function maskDestination(channel: OtpChannel, destination: string): string {
  if (channel === 'email') return maskEmail(destination);
  if (channel === 'gateway') return maskPhone(destination);
  return maskHandle(destination.startsWith('@') ? destination : `@${destination}`);
}

/** Human label used on the code-entry step. */
export function channelLabel(channel: OtpChannel): string {
  if (channel === 'email') return 'e-mail';
  if (channel === 'gateway') return 'Telegram Gateway';
  return 'Telegram';
}

/** Where the operator should look for the code (login-screen helper copy). */
export function channelDeliveryHint(channel: OtpChannel): string {
  if (channel === 'email') return 'Check the inbox of the e-mail address on file.';
  if (channel === 'gateway') return 'Telegram will deliver the code to the Telegram account on that number.';
  return 'Check the YESI-WMS bot chat in Telegram.';
}
