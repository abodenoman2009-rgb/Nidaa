import type { CallStatus } from './types';

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
const USERNAME_REGEX = /^[a-z0-9_]{3,24}$/;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function isValidEmail(email: string): boolean {
  const normalized = normalizeEmail(email);
  return normalized.length >= 5 && normalized.length <= 254 && EMAIL_REGEX.test(normalized);
}

export function validatePasswordStrength(password: string): { valid: boolean; reason?: 'too_short' | 'too_long' | 'weak' } {
  if (typeof password !== 'string' || password.length < 8) {
    return { valid: false, reason: 'too_short' };
  }
  if (password.length > 128) {
    return { valid: false, reason: 'too_long' };
  }
  const hasLetter = /[a-zA-Z]/.test(password);
  const hasNumber = /\d/.test(password);
  if (!hasLetter || !hasNumber) {
    return { valid: false, reason: 'weak' };
  }
  return { valid: true };
}

export function validateDisplayName(name: string): string | null {
  const cleaned = name.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (cleaned.length < 2 || cleaned.length > 80) {
    return null;
  }
  return cleaned;
}

export function isValidSafeId(id: string): boolean {
  return typeof id === 'string' && SAFE_ID_REGEX.test(id);
}

export function normalizeUsername(input: string): string {
  return input.trim().replace(/^@+/, '').toLowerCase();
}

export function isValidUsername(input: string): boolean {
  return USERNAME_REGEX.test(normalizeUsername(input));
}

export function validateUsername(input: string): string | null {
  const normalized = normalizeUsername(input);
  return USERNAME_REGEX.test(normalized) ? normalized : null;
}

export function deriveFallbackUsername(seed: string, suffix = ''): string {
  const cleaned = seed
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_');
  const cleanSuffix = suffix.toLowerCase().replace(/[^a-z0-9_]/g, '');
  const base = cleaned.length >= 3 ? cleaned : `user_${cleaned || 'nidaa'}`;
  const maxBaseLen = Math.max(3, 24 - cleanSuffix.length);
  const candidate = `${base.slice(0, maxBaseLen)}${cleanSuffix}`.slice(0, 24);
  return USERNAME_REGEX.test(candidate) ? candidate : `user_${Date.now().toString().slice(-6)}`;
}

export function makePairId(uidA: string, uidB: string): string {
  return uidA < uidB ? `${uidA}__${uidB}` : `${uidB}__${uidA}`;
}

export function isSafeMediaUrl(url: string | undefined | null): boolean {
  if (!url) return false;
  if (url.startsWith('/api/uploads/') || url.startsWith('/src/assets/images/')) {
    return !url.includes('..');
  }
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

const TERMINAL_CALL_STATUSES: ReadonlySet<CallStatus> = new Set(['ended', 'rejected', 'missed']);

export function canTransitionCallStatus(
  from: CallStatus,
  to: CallStatus,
  actorRole: 'caller' | 'callee'
): boolean {
  if (TERMINAL_CALL_STATUSES.has(from)) {
    return false;
  }
  if (from === 'ringing') {
    if (actorRole === 'callee' && (to === 'active' || to === 'rejected')) {
      return true;
    }
    if (actorRole === 'caller' && (to === 'ended' || to === 'missed')) {
      return true;
    }
    return false;
  }
  if (from === 'active') {
    return to === 'ended';
  }
  return false;
}

export function formatCallDuration(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  if (hrs > 0) {
    return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
  }
  return `${pad(mins)}:${pad(secs)}`;
}
