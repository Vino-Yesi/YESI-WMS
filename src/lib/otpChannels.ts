/**
 * Identifier classification for OTP-first login (v3.1).
 *
 * The sign-in box accepts three shapes of identifier — an e-mail address, a
 * Telegram handle, or a phone number — and maps each to the delivery channel:
 *
 *   ops@yesi.ae          → email channel (SMTP relay)
 *   @vino / vino         → telegram channel (YESI-WMS bot DM to the linked chat)
 *   +971 50 123 4567     → phone (resolved against linked telegram chats; bots
 *                          cannot discover a chat from a phone number alone,
 *                          so an operator link must exist)
 *
 * Everything here is pure so the login policy is trivially unit-testable.
 */

export type OtpChannel = 'telegram' | 'email';

export type ClassifiedIdentifier =
  | { kind: 'email'; email: string }
  | { kind: 'telegram'; handle: string }
  | { kind: 'phone'; phone: string }
  | { kind: 'username'; name: string };

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
/** E.164-ish: optional +, 7–15 digits, tolerates spaces/dashes/parens inside. */
const PHONE_RE = /^\+?[\d\s\-().]{7,20}$/;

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
  return maskHandle(destination.startsWith('@') ? destination : `@${destination}`);
}

/** Human label used on the code-entry step. */
export function channelLabel(channel: OtpChannel): string {
  return channel === 'email' ? 'e-mail' : 'Telegram';
}
