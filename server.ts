import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { WebSocket, WebSocketServer } from 'ws';
import { closePgPool } from './src/db/pool.ts';
import {
  isValidEmail,
  isValidSafeId,
  isValidUsername,
  normalizeEmail,
  deriveFallbackUsername,
  normalizeUsername,
  validateDisplayName,
  validatePasswordStrength,
  validateUsername,
} from './src/shared/validation.ts';
import type { CallType, MessageType, PresenceStatus } from './src/shared/types.ts';
import {
  SlidingWindowRateLimiter,
  confinePath,
  generateNumericCode,
  generateOpaqueToken,
  hashPassword,
  hashToken,
  logSecurityEvent,
  verifyPassword,
} from './src/server/security.ts';
import { DomainError, dbStore, isPostgresMode } from './src/server/store.ts';
import {
  createLiveKitRoomToken,
  getIceServers,
  isLiveKitConfigured,
  isTurnConfigured,
} from './src/server/livekit.ts';
import { getVapidPublicKey, sendWebPushNotification } from './src/server/push.ts';
import { isSmtpConfigured, sendAccountEmail } from './src/server/email.ts';

const PORT = process.env.NODE_ENV === 'production' ? Number(process.env.PORT || 3000) : 3000;
const SESSION_COOKIE_NAME = 'nidaa_session';
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 30; // 30 days
const UPLOAD_DIR = path.resolve(process.cwd(), '.data', 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const DEFAULT_AVATARS = [
  '/src/assets/images/avatar_portrait_one_1795988447085.jpg',
  '/src/assets/images/avatar_portrait_two_1795988445658.jpg',
  '/src/assets/images/avatar_portrait_three_1795988447605.jpg',
];

const authLimiter = new SlidingWindowRateLimiter(12, 60_000);
const searchLimiter = new SlidingWindowRateLimiter(30, 60_000);

interface AuthedRequest extends Request {
  authUid?: string;
  authSessionId?: string;
}

function getClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0]!.trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function setSessionCookie(res: Response, rawToken: string): void {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    'Path=/',
    'HttpOnly',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    'SameSite=None',
    'Secure',
    'Partitioned',
  ];
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res: Response): void {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'Max-Age=0',
    'SameSite=None',
    'Secure',
    'Partitioned',
  ];
  res.setHeader('Set-Cookie', parts.join('; '));
}

function extractRawToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  const cookies = parseCookies(req.headers.cookie);
  return cookies[SESSION_COOKIE_NAME] || null;
}

function verifyCsrfForCookieMutations(req: Request, res: Response, next: NextFunction): void {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    next();
    return;
  }
  const hasBearer = Boolean(req.headers.authorization?.startsWith('Bearer '));
  if (hasBearer) {
    next();
    return;
  }
  const hasCookie = Boolean(parseCookies(req.headers.cookie)[SESSION_COOKIE_NAME]);
  if (!hasCookie) {
    next();
    return;
  }
  const customHeader = req.headers['x-requested-with'];
  if (customHeader === 'XMLHttpRequest') {
    next();
    return;
  }
  const origin = req.headers.origin;
  const host = (req.headers['x-forwarded-host'] as string) || req.headers.host;
  if (origin && host) {
    try {
      const parsed = new URL(origin);
      if (parsed.host === host) {
        next();
        return;
      }
    } catch {
      // fall through to 403
    }
  }
  res.status(403).json({ error: 'CSRF_VALIDATION_FAILED' });
}

function handleDomainError(res: Response, err: unknown): boolean {
  if (!(err instanceof DomainError)) return false;
  switch (err.code) {
    case 'EMAIL_ALREADY_EXISTS':
    case 'USERNAME_ALREADY_EXISTS':
    case 'CALL_ALREADY_FINALIZED':
    case 'CALL_NOT_ACTIVE':
      res.status(409).json({ error: err.code });
      return true;
    case 'USER_BLOCKED':
    case 'FORBIDDEN':
    case 'CALLS_RESTRICTED_TO_FRIENDS':
      res.status(403).json({ error: err.code });
      return true;
    case 'USER_NOT_FOUND':
    case 'REQUEST_NOT_FOUND':
    case 'CALL_NOT_FOUND':
      res.status(404).json({ error: err.code });
      return true;
    case 'INVALID_DISPLAY_NAME':
    case 'INVALID_USERNAME':
    case 'CANNOT_ADD_SELF':
      res.status(400).json({ error: err.code });
      return true;
    default:
      res.status(400).json({ error: err.code });
      return true;
  }
}

function respondUnexpectedError(res: Response, err: unknown): void {
  if (handleDomainError(res, err)) return;
  console.error('Server route error:', err instanceof Error ? err.message : 'UNKNOWN_ERROR');
  res.status(500).json({ error: 'INTERNAL_SERVER_ERROR' });
}

async function resolveSession(rawToken: string | null) {
  if (!rawToken) return null;
  return dbStore.resolveSession(hashToken(rawToken));
}

async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const resolved = await resolveSession(extractRawToken(req));
    if (!resolved) {
      res.status(401).json({ error: 'UNAUTHORIZED' });
      return;
    }
    req.authUid = resolved.user.uid;
    req.authSessionId = resolved.session.id;
    next();
  } catch (err) {
    respondUnexpectedError(res, err);
  }
}

function detectPlatformLabel(userAgent: string): { platform: string; label: string } {
  const ua = userAgent.toLowerCase();
  if (/iphone|ipad|ipod/.test(ua)) return { platform: 'iOS', label: 'iPhone / iPad Safari' };
  if (/android/.test(ua)) return { platform: 'Android', label: 'Android Browser / PWA' };
  if (/macintosh|mac os/.test(ua)) return { platform: 'macOS', label: 'Mac Browser' };
  if (/windows/.test(ua)) return { platform: 'Windows', label: 'Windows Browser' };
  if (/linux/.test(ua)) return { platform: 'Linux', label: 'Linux Browser' };
  return { platform: 'Web', label: 'Web Browser' };
}

async function createSessionForUser(uid: string, req: Request) {
  const rawToken = generateOpaqueToken(32);
  const tokenHash = hashToken(rawToken);
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();
  const userAgent = String(req.headers['user-agent'] || 'Web Client').slice(0, 240);
  const ipAddress = getClientIp(req);
  const sessionId = `sess_${crypto.randomUUID()}`;
  const { platform, label } = detectPlatformLabel(userAgent);
  const deviceId = `dev_${crypto.createHash('sha256').update(`${uid}:${userAgent}`).digest('hex').slice(0, 16)}`;

  await dbStore.createSessionAndUpsertDevice({
    sessionId,
    uid,
    tokenHash,
    userAgent,
    ipAddress,
    expiresAt,
    deviceId,
    platform,
    label,
    now,
  });

  return { rawToken, sessionId };
}

const connectionsByUid = new Map<string, Set<WebSocket>>();

function sendWsToUser(uid: string, payload: Record<string, unknown>): void {
  const sockets = connectionsByUid.get(uid);
  if (!sockets) return;
  const serialized = JSON.stringify(payload);
  for (const ws of sockets) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(serialized);
    }
  }
}

async function broadcastPresence(uid: string, presence: PresenceStatus): Promise<void> {
  const targets = await dbStore.getPresenceBroadcastTargets(uid);
  if (!targets) return;
  const visiblePresence: PresenceStatus = targets.showOnlineStatus ? presence : 'offline';

  for (const friendUid of targets.friendUids) {
    sendWsToUser(friendUid, {
      type: 'presence:update',
      uid,
      presence: visiblePresence,
    });
  }
}

async function dispatchWebPushToUser(
  recipientUid: string,
  payload: { title: string; body: string; tag: string; url?: string; callId?: string }
): Promise<void> {
  const subs = await dbStore.getPushSubscriptions(recipientUid);
  if (subs.length === 0) return;

  const expiredIds: string[] = [];
  await Promise.all(
    subs.map(async (sub) => {
      const res = await sendWebPushNotification(
        {
          endpoint: sub.endpoint,
          keys: { p256dh: sub.p256dh, auth: sub.auth },
        },
        payload
      );
      if (res.expired) {
        expiredIds.push(sub.id);
      }
    })
  );

  if (expiredIds.length > 0) {
    await dbStore.deletePushSubscriptions(expiredIds);
  }
}

const uploadMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
});

const ALLOWED_UPLOAD_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'application/pdf',
  'text/plain',
  'application/zip',
]);

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use(express.json({ limit: '1mb' }));
  app.use('/api', verifyCsrfForCookieMutations);

  // Health & non-secret capabilities
  app.get('/api/health', async (_req, res) => {
    try {
      const dbHealth = await dbStore.checkDatabaseHealth();
      res.json({
        ok: dbHealth.ok,
        capabilities: {
          livekitConfigured: isLiveKitConfigured(),
          turnConfigured: isTurnConfigured(),
          smtpConfigured: isSmtpConfigured(),
          webPushConfigured: true,
          databaseMode: dbHealth.mode,
        },
      });
    } catch {
      res.status(503).json({
        ok: false,
        error: 'DATABASE_UNAVAILABLE',
        capabilities: {
          livekitConfigured: isLiveKitConfigured(),
          turnConfigured: isTurnConfigured(),
          smtpConfigured: isSmtpConfigured(),
          webPushConfigured: true,
          databaseMode: isPostgresMode() ? 'postgres' : 'local',
        },
      });
    }
  });

  // --- Auth Routes ---
  app.post('/api/auth/register', async (req, res) => {
    try {
      const ip = getClientIp(req);
      const rate = authLimiter.consume(`reg:${ip}`);
      if (!rate.allowed) {
        res.status(429).json({ error: 'RATE_LIMITED', retryAfterSeconds: rate.retryAfterSeconds });
        return;
      }

      const fullName = validateDisplayName(String(req.body?.fullName || ''));
      const email = normalizeEmail(String(req.body?.email || ''));
      const password = String(req.body?.password || '');

      if (!fullName) {
        res.status(400).json({ error: 'INVALID_FULL_NAME' });
        return;
      }
      if (!isValidEmail(email)) {
        res.status(400).json({ error: 'INVALID_EMAIL' });
        return;
      }
      const strength = validatePasswordStrength(password);
      if (!strength.valid) {
        res.status(400).json({ error: 'WEAK_PASSWORD', reason: strength.reason });
        return;
      }

      const existing = await dbStore.findUserForLogin(email);
      if (existing) {
        res.status(409).json({ error: 'EMAIL_ALREADY_EXISTS' });
        return;
      }

      // A username is generated from the email; users can change it later in settings.
      const requested = validateUsername(String(req.body?.username || ''));
      const seed = email.split('@')[0] || 'user';
      let username = requested || deriveFallbackUsername(seed);
      for (let n = 1; !(await dbStore.checkUsernameAvailability(username, null)); n += 1) {
        if (requested) {
          res.status(409).json({ error: 'USERNAME_ALREADY_EXISTS' });
          return;
        }
        username = deriveFallbackUsername(seed, `_${crypto.randomInt(100, 99999)}`);
        if (n > 20) {
          res.status(500).json({ error: 'INTERNAL_ERROR' });
          return;
        }
      }

      const passwordHash = await hashPassword(password);
      const uid = `u_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
      const now = new Date().toISOString();
      const avatarUrl = DEFAULT_AVATARS[crypto.randomInt(0, DEFAULT_AVATARS.length)]!;

      await dbStore.registerPasswordUser({
        uid,
        email,
        username,
        displayName: fullName,
        passwordHash,
        avatarUrl,
        now,
      });

      const found = await dbStore.findUserForLogin(email);
      if (!found) {
        res.status(500).json({ error: 'INTERNAL_ERROR' });
        return;
      }
      const { rawToken } = await createSessionForUser(uid, req);
      setSessionCookie(res, rawToken);
      logSecurityEvent('auth_register', { uid, emailDomain: email.split('@')[1] });

      res.status(201).json({
        token: rawToken,
        user: dbStore.toUserAccount(found.user, found.profile),
      });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  app.post('/api/auth/login', async (req, res) => {
    try {
      const ip = getClientIp(req);
      const rate = authLimiter.consume(`login:${ip}`);
      if (!rate.allowed) {
        logSecurityEvent('auth_rate_limited', { ip });
        res.status(429).json({ error: 'RATE_LIMITED', retryAfterSeconds: rate.retryAfterSeconds });
        return;
      }

      const email = normalizeEmail(String(req.body?.email || ''));
      const password = String(req.body?.password || '');

      if (!isValidEmail(email) || !password) {
        res.status(400).json({ error: 'INVALID_CREDENTIALS' });
        return;
      }

      const found = await dbStore.findUserForLogin(email);
      if (!found || !found.user.passwordHash) {
        logSecurityEvent('auth_login_rejected', { ip, reason: 'not_found' });
        res.status(401).json({ error: 'INVALID_CREDENTIALS' });
        return;
      }

      const valid = await verifyPassword(found.user.passwordHash, password);
      if (!valid) {
        logSecurityEvent('auth_login_rejected', {
          ip,
          uid: found.user.uid,
          reason: 'bad_password',
        });
        res.status(401).json({ error: 'INVALID_CREDENTIALS' });
        return;
      }

      const { rawToken } = await createSessionForUser(found.user.uid, req);
      setSessionCookie(res, rawToken);
      logSecurityEvent('auth_login_success', { uid: found.user.uid });

      res.json({
        token: rawToken,
        user: dbStore.toUserAccount(found.user, found.profile),
      });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  // --- Google OAuth 2.0 (authorization code flow, server-side) ---
  const googleConfigured = () =>
    Boolean(process.env.GOOGLE_CLIENT_ID?.trim() && process.env.GOOGLE_CLIENT_SECRET?.trim());
  const googleCallbackUrl = (req: Request): string => {
    const explicit = process.env.GOOGLE_CALLBACK_URL?.trim();
    if (explicit) return explicit;
    const proto = String(req.headers['x-forwarded-proto'] || req.protocol).split(',')[0]!.trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host).split(',')[0]!.trim();
    return `${proto}://${host}/api/auth/google/callback`;
  };
  const GOOGLE_STATE_COOKIE = 'nidaa_oauth_state';
  const googleFail = (res: Response, code: string): void => {
    res.setHeader(
      'Set-Cookie',
      `${GOOGLE_STATE_COOKIE}=; Path=/; HttpOnly; Max-Age=0; SameSite=Lax; Secure`
    );
    res.redirect(`/?auth_error=${encodeURIComponent(code)}`);
  };

  app.get('/api/auth/google', (req, res) => {
    if (!googleConfigured()) {
      googleFail(res, 'GOOGLE_NOT_CONFIGURED');
      return;
    }
    const state = crypto.randomBytes(24).toString('hex');
    const params = new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID!.trim(),
      redirect_uri: googleCallbackUrl(req),
      response_type: 'code',
      scope: 'openid email profile',
      state,
      prompt: 'select_account',
    });
    res.setHeader(
      'Set-Cookie',
      `${GOOGLE_STATE_COOKIE}=${state}; Path=/; HttpOnly; Max-Age=600; SameSite=Lax; Secure`
    );
    res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`);
  });

  app.get('/api/auth/google/callback', async (req, res) => {
    const ip = getClientIp(req);
    try {
      const rate = authLimiter.consume(`google:${ip}`);
      if (!rate.allowed) {
        googleFail(res, 'RATE_LIMITED');
        return;
      }
      if (!googleConfigured()) {
        googleFail(res, 'GOOGLE_NOT_CONFIGURED');
        return;
      }
      const code = String(req.query.code || '');
      const state = String(req.query.state || '');
      const cookieState = parseCookies(req.headers.cookie)[GOOGLE_STATE_COOKIE];
      if (req.query.error || !code || !state || !cookieState || state !== cookieState) {
        logSecurityEvent('auth_google_invalid', { ip, reason: String(req.query.error || 'state') });
        googleFail(res, 'GOOGLE_FAILED');
        return;
      }

      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: process.env.GOOGLE_CLIENT_ID!.trim(),
          client_secret: process.env.GOOGLE_CLIENT_SECRET!.trim(),
          redirect_uri: googleCallbackUrl(req),
          grant_type: 'authorization_code',
        }),
      });
      if (!tokenRes.ok) {
        console.error('Google token exchange failed:', tokenRes.status);
        googleFail(res, 'GOOGLE_FAILED');
        return;
      }
      const tokenJson = (await tokenRes.json()) as { id_token?: string; access_token?: string };
      // The id_token came straight from Google over TLS in exchange for our client secret.
      const payloadPart = tokenJson.id_token?.split('.')[1];
      if (!payloadPart) {
        googleFail(res, 'GOOGLE_FAILED');
        return;
      }
      const claims = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8')) as {
        iss?: string;
        aud?: string;
        sub?: string;
        email?: string;
        email_verified?: boolean;
        name?: string;
        picture?: string;
        exp?: number;
      };
      const issOk = claims.iss === 'https://accounts.google.com' || claims.iss === 'accounts.google.com';
      if (
        !issOk ||
        claims.aud !== process.env.GOOGLE_CLIENT_ID!.trim() ||
        !claims.sub ||
        !claims.exp ||
        claims.exp * 1000 < Date.now()
      ) {
        googleFail(res, 'GOOGLE_FAILED');
        return;
      }
      const email = normalizeEmail(claims.email || '');
      if (!isValidEmail(email) || claims.email_verified !== true) {
        googleFail(res, 'GOOGLE_EMAIL_UNVERIFIED');
        return;
      }

      // Never merge into a password account: its email was never proven to belong to its owner.
      const existing = await dbStore.findUserForLogin(email);
      if (existing && existing.user.authProvider !== 'google') {
        logSecurityEvent('auth_google_conflict', { ip, uid: existing.user.uid });
        googleFail(res, 'EMAIL_USES_PASSWORD');
        return;
      }

      const displayName =
        validateDisplayName(String(claims.name || email.split('@')[0] || 'User')) || 'Nidaa User';
      const account = await dbStore.findOrCreateGoogleUser({
        uid: `g_${claims.sub}`,
        email,
        displayName,
        avatarUrl: claims.picture || DEFAULT_AVATARS[0]!,
        now: new Date().toISOString(),
      });
      const { rawToken } = await createSessionForUser(account.uid, req);
      res.setHeader('Set-Cookie', [
        `${GOOGLE_STATE_COOKIE}=; Path=/; HttpOnly; Max-Age=0; SameSite=Lax; Secure`,
      ]);
      setSessionCookie(res, rawToken);
      logSecurityEvent('auth_google_login', { uid: account.uid });
      res.redirect('/');
    } catch (err) {
      console.error('Google callback error:', err instanceof Error ? err.message : err);
      googleFail(res, 'GOOGLE_FAILED');
    }
  });

  app.post('/api/auth/forgot-password', async (req, res) => {
    try {
      const ip = getClientIp(req);
      const rate = authLimiter.consume(`forgot:${ip}`);
      if (!rate.allowed) {
        res.status(429).json({ error: 'RATE_LIMITED', retryAfterSeconds: rate.retryAfterSeconds });
        return;
      }

      const email = normalizeEmail(String(req.body?.email || ''));
      if (!isValidEmail(email)) {
        res.status(400).json({ error: 'INVALID_EMAIL' });
        return;
      }

      const resetCode = generateNumericCode(6);
      const codeHash = hashToken(`${email}:${resetCode}`);
      const now = new Date().toISOString();

      const userFound = await dbStore.issueVerificationToken({
        email,
        purpose: 'reset_password',
        onlyUnverified: false,
        codeHash,
        expiresAt: new Date(Date.now() + 1000 * 60 * 20).toISOString(),
        now,
      });

      if (!userFound) {
        res.json({ ok: true, smtpConfigured: isSmtpConfigured() });
        return;
      }

      const mailResult = await sendAccountEmail({
        to: email,
        subject: 'Nidaa — Password reset code',
        text: `Your password recovery code is: ${resetCode}`,
        html: `<p>Your password recovery code is: <strong>${resetCode}</strong></p>`,
      });

      logSecurityEvent('auth_forgot_password', { emailDomain: email.split('@')[1] });

      res.json({
        ok: true,
        smtpConfigured: mailResult.deliveredViaSmtp,
        previewResetCode:
          !mailResult.deliveredViaSmtp && process.env.NODE_ENV !== 'production' ? resetCode : undefined,
      });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  app.post('/api/auth/reset-password', async (req, res) => {
    try {
      const ip = getClientIp(req);
      const rate = authLimiter.consume(`reset:${ip}`);
      if (!rate.allowed) {
        res.status(429).json({ error: 'RATE_LIMITED', retryAfterSeconds: rate.retryAfterSeconds });
        return;
      }

      const email = normalizeEmail(String(req.body?.email || ''));
      const code = String(req.body?.code || '').trim();
      const newPassword = String(req.body?.newPassword || '');

      if (!isValidEmail(email) || !code) {
        res.status(400).json({ error: 'INVALID_RESET_INPUT' });
        return;
      }
      const strength = validatePasswordStrength(newPassword);
      if (!strength.valid) {
        res.status(400).json({ error: 'WEAK_PASSWORD', reason: strength.reason });
        return;
      }

      const expectedHash = hashToken(`${email}:${code}`);
      const newHash = await hashPassword(newPassword);
      const now = new Date().toISOString();

      const uid = await dbStore.resetPasswordWithCode(email, expectedHash, newHash, now);
      if (!uid) {
        res.status(400).json({ error: 'INVALID_OR_EXPIRED_CODE' });
        return;
      }

      sendWsToUser(uid, { type: 'session:revoked' });
      logSecurityEvent('auth_password_reset', { uid });
      res.json({ ok: true });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  app.post('/api/auth/logout', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const uid = req.authUid!;
      const sessionId = req.authSessionId!;
      await dbStore.revokeSessionById(uid, sessionId);
      clearSessionCookie(res);
      res.json({ ok: true });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  app.post('/api/auth/logout-all', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const uid = req.authUid!;
      await dbStore.revokeAllUserSessions(uid);
      sendWsToUser(uid, { type: 'session:revoked' });
      await broadcastPresence(uid, 'offline');
      clearSessionCookie(res);
      logSecurityEvent('auth_logout_all', { uid });
      res.json({ ok: true });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  app.get('/api/auth/session', async (req, res) => {
    try {
      const resolved = await resolveSession(extractRawToken(req));
      if (!resolved) {
        res.json({ authenticated: false });
        return;
      }
      const summary = await dbStore.getAccountSummary(resolved.user.uid, resolved.session.id);
      if (!summary) {
        res.json({ authenticated: false });
        return;
      }
      res.json({
        authenticated: true,
        user: summary.user,
        sessions: summary.sessions,
        devices: summary.devices,
        notifications: summary.notifications,
      });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  app.get('/api/auth/me', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const summary = await dbStore.getAccountSummary(req.authUid!, req.authSessionId!);
      if (!summary) {
        res.status(404).json({ error: 'USER_NOT_FOUND' });
        return;
      }
      res.json(summary);
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  app.delete('/api/sessions/:sessionId', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const uid = req.authUid!;
      const targetSessionId = String(req.params.sessionId || '');
      if (!isValidSafeId(targetSessionId)) {
        res.status(400).json({ error: 'INVALID_SESSION_ID' });
        return;
      }
      const revoked = await dbStore.revokeSessionById(uid, targetSessionId);
      if (!revoked) {
        res.status(404).json({ error: 'SESSION_NOT_FOUND' });
        return;
      }
      if (targetSessionId === req.authSessionId) {
        clearSessionCookie(res);
      }
      res.json({ ok: true });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  // --- Profile & Privacy ---
  app.patch('/api/profile', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const uid = req.authUid!;
      const now = new Date().toISOString();

      const outcome = await dbStore.updateUserProfile(
        uid,
        {
          displayName: typeof req.body?.displayName === 'string' ? req.body.displayName : undefined,
          username: typeof req.body?.username === 'string' ? req.body.username : undefined,
          avatarUrl: typeof req.body?.avatarUrl === 'string' ? req.body.avatarUrl : undefined,
          allowCallsFrom:
            req.body?.allowCallsFrom === 'everyone' || req.body?.allowCallsFrom === 'friends'
              ? req.body.allowCallsFrom
              : undefined,
          showOnlineStatus:
            typeof req.body?.showOnlineStatus === 'boolean' ? req.body.showOnlineStatus : undefined,
        },
        now
      );

      if (!outcome) {
        res.status(404).json({ error: 'USER_NOT_FOUND' });
        return;
      }

      await broadcastPresence(uid, outcome.user.presence);
      for (const peerUid of outcome.peerUidsToNotify) {
        sendWsToUser(peerUid, { type: 'friends:updated' });
      }
      res.json({ user: outcome.user });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  // --- Discovery & Friends ---
  app.get('/api/users/check-username', async (req, res) => {
    try {
      const ip = getClientIp(req);
      const rate = searchLimiter.consume(`check_username:${ip}`);
      if (!rate.allowed) {
        res.status(429).json({ error: 'RATE_LIMITED', retryAfterSeconds: rate.retryAfterSeconds });
        return;
      }

      const candidate = validateUsername(String(req.query.username || ''));
      if (!candidate) {
        res.json({ valid: false, available: false });
        return;
      }

      const currentSession = await resolveSession(extractRawToken(req));
      const currentUid = currentSession?.user.uid || null;
      const available = await dbStore.checkUsernameAvailability(candidate, currentUid);
      res.json({ valid: true, available, normalized: candidate });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  app.get('/api/users/search', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const uid = req.authUid!;
      const rate = searchLimiter.consume(`search:${uid}`);
      if (!rate.allowed) {
        res.status(429).json({ error: 'RATE_LIMITED', retryAfterSeconds: rate.retryAfterSeconds });
        return;
      }

      const query = normalizeUsername(String(req.query.username || ''));
      if (!query || !isValidUsername(query)) {
        res.json({ results: [] });
        return;
      }

      const results = await dbStore.searchUsersByUsername(uid, query);
      res.json({ results });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  app.get('/api/friends', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const data = await dbStore.getFriendsAndBlocked(req.authUid!);
      res.json(data);
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  app.post('/api/friends/request', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const uid = req.authUid!;
      const targetUsername = req.body?.username ? normalizeUsername(String(req.body.username)) : null;
      const targetUidInput = req.body?.targetUid ? String(req.body.targetUid).trim() : null;

      if (targetUidInput && !isValidSafeId(targetUidInput)) {
        res.status(400).json({ error: 'INVALID_UID' });
        return;
      }

      const outcome = await dbStore.sendFriendRequest(
        uid,
        { username: targetUsername, targetUid: targetUidInput },
        new Date().toISOString()
      );

      sendWsToUser(outcome.targetUid, {
        type: 'friends:updated',
        friendship: outcome.friendship,
        fromName: outcome.myProfile?.displayName,
        fromUsername: outcome.myProfile?.username,
      });

      if (outcome.createdNotification) {
        sendWsToUser(outcome.targetUid, {
          type: 'notification:new',
          notification: outcome.createdNotification,
        });
        void dispatchWebPushToUser(outcome.targetUid, {
          title: outcome.myProfile?.displayName || 'Nidaa',
          body: `@${outcome.myProfile?.username || ''} sent you a friend request`,
          tag: `friend_${outcome.friendship.id}`,
          url: '/',
        });
      }

      res.status(201).json({ friendship: outcome.friendship });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  app.post('/api/friends/respond', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const uid = req.authUid!;
      const friendshipId = String(req.body?.friendshipId || '');
      const action = req.body?.action === 'accept' ? 'accept' : 'decline';

      if (!isValidSafeId(friendshipId)) {
        res.status(400).json({ error: 'INVALID_FRIENDSHIP_ID' });
        return;
      }

      const outcome = await dbStore.respondFriendRequest(
        uid,
        friendshipId,
        action,
        new Date().toISOString()
      );

      if (outcome.requesterUid) {
        sendWsToUser(outcome.requesterUid, { type: 'friends:updated' });
      }
      res.json({ ok: true, result: outcome.result });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  app.delete('/api/friends/:friendUid', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const uid = req.authUid!;
      const friendUid = String(req.params.friendUid || '');
      if (!isValidSafeId(friendUid)) {
        res.status(400).json({ error: 'INVALID_UID' });
        return;
      }
      await dbStore.removeFriend(uid, friendUid);
      sendWsToUser(friendUid, { type: 'friends:updated' });
      res.json({ ok: true });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  app.post('/api/blocks', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const uid = req.authUid!;
      const targetUid = String(req.body?.targetUid || '');
      if (!isValidSafeId(targetUid) || targetUid === uid) {
        res.status(400).json({ error: 'INVALID_UID' });
        return;
      }

      await dbStore.blockUser(uid, targetUid, new Date().toISOString());
      sendWsToUser(targetUid, { type: 'friends:updated' });
      res.json({ ok: true });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  app.delete('/api/blocks/:targetUid', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const uid = req.authUid!;
      const targetUid = String(req.params.targetUid || '');
      if (!isValidSafeId(targetUid)) {
        res.status(400).json({ error: 'INVALID_UID' });
        return;
      }
      await dbStore.unblockUser(uid, targetUid);
      res.json({ ok: true });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  // --- Conversations & Messages ---
  app.get('/api/conversations', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const conversations = await dbStore.getConversations(req.authUid!);
      res.json({ conversations });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  app.post('/api/conversations/direct', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const uid = req.authUid!;
      const peerUid = String(req.body?.peerUid || '');
      if (!isValidSafeId(peerUid) || peerUid === uid) {
        res.status(400).json({ error: 'INVALID_UID' });
        return;
      }

      const conversation = await dbStore.openDirectConversation(
        uid,
        peerUid,
        new Date().toISOString()
      );
      res.json({ conversation });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  app.get('/api/conversations/:id/messages', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const uid = req.authUid!;
      const convId = String(req.params.id || '');
      if (!isValidSafeId(convId)) {
        res.status(400).json({ error: 'INVALID_CONVERSATION_ID' });
        return;
      }

      const messages = await dbStore.getConversationMessages(uid, convId);
      res.json({ messages });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  app.post('/api/conversations/:id/messages', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const uid = req.authUid!;
      const convId = String(req.params.id || '');
      if (!isValidSafeId(convId)) {
        res.status(400).json({ error: 'INVALID_CONVERSATION_ID' });
        return;
      }

      const type: MessageType =
        req.body?.type === 'image' || req.body?.type === 'file' ? req.body.type : 'text';
      const text = String(req.body?.text || '').trim().slice(0, 4000);
      const attachmentUrl = req.body?.attachmentUrl ? String(req.body.attachmentUrl).trim() : undefined;
      const attachmentName = req.body?.attachmentName
        ? String(req.body.attachmentName).trim().slice(0, 200)
        : undefined;
      const attachmentMime = req.body?.attachmentMime
        ? String(req.body.attachmentMime).trim().slice(0, 120)
        : undefined;

      if (type === 'text' && !text) {
        res.status(400).json({ error: 'EMPTY_MESSAGE' });
        return;
      }
      if ((type === 'image' || type === 'file') && (!attachmentUrl || !attachmentUrl.startsWith('/api/uploads/'))) {
        res.status(400).json({ error: 'INVALID_ATTACHMENT' });
        return;
      }

      const result = await dbStore.sendMessage({
        uid,
        convId,
        messageId: `msg_${crypto.randomUUID()}`,
        type,
        text,
        attachmentUrl,
        attachmentName,
        attachmentMime,
        now: new Date().toISOString(),
      });

      sendWsToUser(result.peerUid, { type: 'chat:message', message: result.message });
      sendWsToUser(uid, { type: 'chat:message', message: result.message });

      void dispatchWebPushToUser(result.peerUid, {
        title: result.senderDisplayName || 'Nidaa',
        body: type === 'text' ? text.slice(0, 120) : attachmentName || 'Sent an attachment',
        tag: `msg_${convId}`,
        url: '/',
      });

      res.status(201).json({ message: result.message });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  // --- File Uploads (Authorized & Path-Confined) ---
  app.post('/api/uploads', requireAuth, uploadMiddleware.single('file'), async (req: AuthedRequest, res) => {
    let writtenPath: string | null = null;
    try {
      const uid = req.authUid!;
      const file = req.file;
      if (!file) {
        res.status(400).json({ error: 'NO_FILE_PROVIDED' });
        return;
      }
      if (!ALLOWED_UPLOAD_MIMES.has(file.mimetype)) {
        res.status(400).json({ error: 'UNSUPPORTED_FILE_TYPE' });
        return;
      }

      const isAvatar = req.body?.isAvatar === 'true';
      const conversationId = req.body?.conversationId ? String(req.body.conversationId) : null;

      if (!isAvatar) {
        if (!conversationId || !isValidSafeId(conversationId)) {
          res.status(400).json({ error: 'INVALID_CONVERSATION_ID' });
          return;
        }
        const hasAccess = await dbStore.assertConversationAccess(uid, conversationId);
        if (!hasAccess) {
          res.status(403).json({ error: 'FORBIDDEN' });
          return;
        }
      }

      const fileId = `up_${crypto.randomUUID().replace(/-/g, '')}`;
      const ext = path.extname(file.originalname).replace(/[^a-zA-Z0-9.]/g, '').slice(0, 10) || '.bin';
      const diskName = `${fileId}${ext}`;
      const safeDiskPath = confinePath(UPLOAD_DIR, diskName);
      if (!safeDiskPath) {
        res.status(400).json({ error: 'INVALID_FILE_PATH' });
        return;
      }

      fs.writeFileSync(safeDiskPath, file.buffer, { mode: 0o600 });
      writtenPath = safeDiskPath;

      await dbStore.saveUploadRecord({
        id: fileId,
        ownerUid: uid,
        conversationId,
        isAvatar,
        originalName: file.originalname.slice(0, 180),
        mimeType: file.mimetype,
        sizeBytes: file.size,
        diskName,
        createdAt: new Date().toISOString(),
      });

      res.status(201).json({
        id: fileId,
        url: `/api/uploads/${fileId}`,
        name: file.originalname.slice(0, 180),
        mimeType: file.mimetype,
        sizeBytes: file.size,
      });
    } catch (err) {
      if (writtenPath && fs.existsSync(writtenPath)) {
        try {
          fs.unlinkSync(writtenPath);
        } catch {
          // ignore cleanup failure
        }
      }
      respondUnexpectedError(res, err);
    }
  });

  app.get('/api/uploads/:fileId', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const uid = req.authUid!;
      const fileId = String(req.params.fileId || '');
      if (!isValidSafeId(fileId)) {
        res.status(400).json({ error: 'INVALID_FILE_ID' });
        return;
      }

      const record = await dbStore.getUploadRecordForUser(uid, fileId);
      if (!record) {
        res.status(404).json({ error: 'FILE_NOT_FOUND' });
        return;
      }

      const safeDiskPath = confinePath(UPLOAD_DIR, record.diskName);
      if (!safeDiskPath || !fs.existsSync(safeDiskPath)) {
        res.status(404).json({ error: 'FILE_NOT_FOUND' });
        return;
      }

      res.setHeader('Content-Type', record.mimeType);
      res.setHeader('Content-Disposition', `inline; filename="${record.originalName.replace(/"/g, '')}"`);
      res.sendFile(safeDiskPath);
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  // --- Calls & LiveKit ---
  app.get('/api/calls', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const calls = await dbStore.getCallsForUser(req.authUid!);
      res.json({ calls });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  app.post('/api/calls/initiate', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const callerUid = req.authUid!;
      const calleeUid = String(req.body?.calleeUid || '');
      const callType: CallType = req.body?.callType === 'audio' ? 'audio' : 'video';

      if (!isValidSafeId(calleeUid) || calleeUid === callerUid) {
        res.status(400).json({ error: 'INVALID_CALLEE' });
        return;
      }

      const callId = `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
      const roomName = `nidaa_room_${callId}`;

      const result = await dbStore.initiateCall({
        callId,
        roomName,
        callerUid,
        calleeUid,
        callType,
        now: new Date().toISOString(),
      });

      sendWsToUser(calleeUid, {
        type: 'call:incoming',
        call: {
          ...result.callRecord,
          peer: result.callerPeer,
        },
      });

      void dispatchWebPushToUser(calleeUid, {
        title: result.callerPeer.displayName,
        body: callType === 'video' ? 'Incoming video call' : 'Incoming voice call',
        tag: `call_${callId}`,
        callId,
        url: '/',
      });

      res.status(201).json({
        call: {
          ...result.callRecord,
          peer: result.calleePeer,
        },
      });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  app.post('/api/calls/:callId/respond', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const uid = req.authUid!;
      const callId = String(req.params.callId || '');
      const action = req.body?.action === 'accept' ? 'accept' : 'reject';
      if (!isValidSafeId(callId)) {
        res.status(400).json({ error: 'INVALID_CALL_ID' });
        return;
      }

      const updated = await dbStore.respondToCall(uid, callId, action, new Date().toISOString());

      const eventType = action === 'accept' ? 'call:accepted' : 'call:rejected';
      sendWsToUser(updated.callerUid, { type: eventType, call: updated });
      sendWsToUser(updated.calleeUid, { type: eventType, call: updated });

      if (action === 'accept') {
        await Promise.all([
          dbStore.setUserPresence(updated.callerUid, 'in_call'),
          dbStore.setUserPresence(updated.calleeUid, 'in_call'),
        ]);
        await broadcastPresence(updated.callerUid, 'in_call');
        await broadcastPresence(updated.calleeUid, 'in_call');
      }

      res.json({ call: updated });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  app.post('/api/calls/:callId/end', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const uid = req.authUid!;
      const callId = String(req.params.callId || '');
      const reason = req.body?.reason === 'missed' ? 'missed' : 'ended';
      if (!isValidSafeId(callId)) {
        res.status(400).json({ error: 'INVALID_CALL_ID' });
        return;
      }

      const { call: updated, callerDisplayName } = await dbStore.endCall(
        uid,
        callId,
        reason,
        new Date().toISOString()
      );

      sendWsToUser(updated.callerUid, { type: 'call:ended', call: updated });
      sendWsToUser(updated.calleeUid, { type: 'call:ended', call: updated });

      if (reason === 'missed') {
        void dispatchWebPushToUser(updated.calleeUid, {
          title: callerDisplayName || 'Nidaa',
          body: 'Missed call',
          tag: `missed_${callId}`,
          url: '/',
        });
      }

      const callerPresence: PresenceStatus = connectionsByUid.has(updated.callerUid)
        ? 'online'
        : 'offline';
      const calleePresence: PresenceStatus = connectionsByUid.has(updated.calleeUid)
        ? 'online'
        : 'offline';

      await Promise.all([
        dbStore.setUserPresence(updated.callerUid, callerPresence),
        dbStore.setUserPresence(updated.calleeUid, calleePresence),
      ]);
      await broadcastPresence(updated.callerUid, callerPresence);
      await broadcastPresence(updated.calleeUid, calleePresence);

      res.json({ call: updated });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  app.post('/api/livekit/token', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const uid = req.authUid!;
      const callId = String(req.body?.callId || '');
      if (!isValidSafeId(callId)) {
        res.status(400).json({ error: 'INVALID_CALL_ID' });
        return;
      }

      const callInfo = await dbStore.getCallForToken(uid, callId);
      if (!callInfo) {
        res.status(403).json({ error: 'FORBIDDEN' });
        return;
      }

      const livekit = await createLiveKitRoomToken({
        roomName: callInfo.roomName,
        participantIdentity: uid,
        participantName: callInfo.displayName || uid,
      });

      res.json({
        mode: livekit ? 'livekit' : 'webrtc-p2p',
        livekitUrl: livekit?.url || null,
        token: livekit?.token || null,
        roomName: callInfo.roomName,
        iceServers: getIceServers(),
      });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  // --- Web Push Subscriptions ---
  app.get('/api/push/vapid-key', requireAuth, (_req, res) => {
    res.json({ publicKey: getVapidPublicKey() });
  });

  app.post('/api/push/subscribe', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const uid = req.authUid!;
      const endpoint = String(req.body?.endpoint || '').trim();
      const p256dh = String(req.body?.keys?.p256dh || '').trim();
      const auth = String(req.body?.keys?.auth || '').trim();

      if (!endpoint.startsWith('https://') || !p256dh || !auth) {
        res.status(400).json({ error: 'INVALID_PUSH_SUBSCRIPTION' });
        return;
      }

      await dbStore.subscribePush({
        id: `sub_${crypto.randomUUID()}`,
        ownerUid: uid,
        endpoint,
        p256dh,
        auth,
        now: new Date().toISOString(),
      });

      res.status(201).json({ ok: true });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  app.delete('/api/push/subscribe', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const uid = req.authUid!;
      const endpoint = String(req.body?.endpoint || '').trim();
      await dbStore.unsubscribePush(uid, endpoint);
      res.json({ ok: true });
    } catch (err) {
      respondUnexpectedError(res, err);
    }
  });

  // --- HTTP Server (shared with Vite dev WS & app /ws signaling) ---
  const server = http.createServer(app);

  // --- Frontend Serving (Vite Dev Middleware or Built Dist) ---
  if (process.env.NODE_ENV === 'production') {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (req, res, next) => {
      if (req.path.startsWith('/api/') || req.path.startsWith('/ws')) {
        next();
        return;
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        allowedHosts: true,
        ws: {
          server,
          path: '/__vite_hmr',
        },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  // --- App WebSocket Server (/ws) ---
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', async (request, socket, head) => {
    const reqUrl = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
    if (reqUrl.pathname === '/__vite_hmr') {
      return;
    }
    if (reqUrl.pathname !== '/ws') {
      socket.destroy();
      return;
    }

    try {
      const queryToken = reqUrl.searchParams.get('token');
      const cookies = parseCookies(request.headers.cookie);
      const rawToken = queryToken || cookies[SESSION_COOKIE_NAME] || null;
      const resolved = await resolveSession(rawToken);

      if (!resolved) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, resolved.user.uid);
      });
    } catch {
      socket.destroy();
    }
  });

  wss.on('connection', async (ws: WebSocket, uid: string) => {
    let set = connectionsByUid.get(uid);
    if (!set) {
      set = new Set<WebSocket>();
      connectionsByUid.set(uid, set);
    }
    const wasOffline = set.size === 0;
    set.add(ws);

    if (wasOffline) {
      await dbStore.setUserPresence(uid, 'online').catch(() => undefined);
      await broadcastPresence(uid, 'online').catch(() => undefined);
    }

    ws.on('message', async (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        if (msg.type === 'ping') {
          ws.send(JSON.stringify({ type: 'pong' }));
          return;
        }
        if (msg.type === 'chat:typing' && typeof msg.peerUid === 'string') {
          sendWsToUser(msg.peerUid, {
            type: 'chat:typing',
            fromUid: uid,
            conversationId: msg.conversationId,
            typing: Boolean(msg.typing),
          });
          return;
        }
        if (
          msg.type === 'rtc:signal' &&
          typeof msg.callId === 'string' &&
          typeof msg.targetUid === 'string'
        ) {
          const allowed = await dbStore.canRelayRtcSignal(uid, msg.callId, msg.targetUid);
          if (allowed) {
            sendWsToUser(msg.targetUid, {
              type: 'rtc:signal',
              callId: msg.callId,
              fromUid: uid,
              signal: msg.signal,
            });
          }
        }
      } catch {
        // Ignore malformed ws messages
      }
    });

    ws.on('close', async () => {
      const userSockets = connectionsByUid.get(uid);
      if (userSockets) {
        userSockets.delete(ws);
        if (userSockets.size === 0) {
          connectionsByUid.delete(uid);
          await dbStore.setUserPresence(uid, 'offline').catch(() => undefined);
          await broadcastPresence(uid, 'offline').catch(() => undefined);
        }
      }
    });
  });

  const shutdown = () => {
    void closePgPool().finally(() => {
      server.close(() => process.exit(0));
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  server.listen(PORT, '0.0.0.0', () => {
    console.info(`Nidaa server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
