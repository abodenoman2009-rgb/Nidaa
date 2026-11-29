import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { WebSocket, WebSocketServer } from 'ws';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import firebaseConfig from './firebase-applet-config.json' with { type: 'json' };
import {
  canTransitionCallStatus,
  deriveFallbackUsername,
  isValidEmail,
  isValidSafeId,
  isValidUsername,
  makePairId,
  normalizeEmail,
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
import { dbStore, isPostgresMode } from './src/server/store.ts';
import {
  createLiveKitRoomToken,
  getIceServers,
  isLiveKitConfigured,
  isTurnConfigured,
} from './src/server/livekit.ts';
import { getVapidPublicKey, sendWebPushNotification } from './src/server/push.ts';
import { isSmtpConfigured, sendAccountEmail } from './src/server/email.ts';

if (!getApps().length && firebaseConfig?.projectId) {
  initializeApp({ projectId: firebaseConfig.projectId });
}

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

async function resolveSession(rawToken: string | null) {
  if (!rawToken) return null;
  const tokenHash = hashToken(rawToken);
  const db = await dbStore.read();
  const session = db.sessions.find(
    (s) => s.tokenHash === tokenHash && !s.revoked && Date.parse(s.expiresAt) > Date.now()
  );
  if (!session) return null;
  const user = db.users.find((u) => u.uid === session.ownerUid);
  const profile = db.user_profiles.find((p) => p.uid === session.ownerUid);
  if (!user || !profile) return null;
  return { session, user, profile };
}

async function requireAuth(req: AuthedRequest, res: Response, next: NextFunction): Promise<void> {
  const resolved = await resolveSession(extractRawToken(req));
  if (!resolved) {
    res.status(401).json({ error: 'UNAUTHORIZED' });
    return;
  }
  req.authUid = resolved.user.uid;
  req.authSessionId = resolved.session.id;
  next();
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

  await dbStore.mutate((db) => {
    db.sessions.push({
      id: sessionId,
      ownerUid: uid,
      tokenHash,
      userAgent,
      ipAddress,
      revoked: false,
      expiresAt,
      lastActiveAt: now,
      createdAt: now,
    });
    const existingDevice = db.devices.find((d) => d.id === deviceId && d.ownerUid === uid);
    if (existingDevice) {
      existingDevice.lastActiveAt = now;
    } else {
      db.devices.push({
        id: deviceId,
        ownerUid: uid,
        platform,
        label,
        lastActiveAt: now,
        createdAt: now,
      });
    }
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
  const db = await dbStore.read();
  const profile = db.user_profiles.find((p) => p.uid === uid);
  if (!profile) return;
  const visiblePresence: PresenceStatus = profile.showOnlineStatus ? presence : 'offline';
  const friendUids = db.friendships
    .filter((f) => f.status === 'accepted' && f.userIds.includes(uid))
    .map((f) => (f.userIds[0] === uid ? f.userIds[1] : f.userIds[0]));

  for (const friendUid of friendUids) {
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
  const db = await dbStore.read();
  const subs = db.push_subscriptions.filter((s) => s.ownerUid === recipientUid);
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
    await dbStore.mutate((draft) => {
      draft.push_subscriptions = draft.push_subscriptions.filter((s) => !expiredIds.includes(s.id));
    });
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
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      capabilities: {
        livekitConfigured: isLiveKitConfigured(),
        turnConfigured: isTurnConfigured(),
        smtpConfigured: isSmtpConfigured(),
        webPushConfigured: true,
        databaseMode: isPostgresMode() ? 'postgres' : 'local',
      },
    });
  });

  // --- Auth Routes ---
  app.post('/api/auth/register', async (req, res) => {
    const ip = getClientIp(req);
    const rate = authLimiter.consume(`reg:${ip}`);
    if (!rate.allowed) {
      res.status(429).json({ error: 'RATE_LIMITED', retryAfterSeconds: rate.retryAfterSeconds });
      return;
    }

    const fullName = validateDisplayName(String(req.body?.fullName || ''));
    const username = validateUsername(String(req.body?.username || ''));
    const email = normalizeEmail(String(req.body?.email || ''));
    const password = String(req.body?.password || '');
    const confirmPassword = String(req.body?.confirmPassword || '');

    if (!fullName) {
      res.status(400).json({ error: 'INVALID_FULL_NAME' });
      return;
    }
    if (!username) {
      res.status(400).json({ error: 'INVALID_USERNAME' });
      return;
    }
    if (!isValidEmail(email)) {
      res.status(400).json({ error: 'INVALID_EMAIL' });
      return;
    }
    if (password !== confirmPassword) {
      res.status(400).json({ error: 'PASSWORD_MISMATCH' });
      return;
    }
    const strength = validatePasswordStrength(password);
    if (!strength.valid) {
      res.status(400).json({ error: 'WEAK_PASSWORD', reason: strength.reason });
      return;
    }

    const existingDb = await dbStore.read();
    if (existingDb.users.some((u) => u.email === email)) {
      res.status(409).json({ error: 'EMAIL_ALREADY_EXISTS' });
      return;
    }
    if (existingDb.user_profiles.some((p) => p.username.toLowerCase() === username)) {
      res.status(409).json({ error: 'USERNAME_ALREADY_EXISTS' });
      return;
    }

    const passwordHash = await hashPassword(password);
    const uid = `u_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const verificationCode = generateNumericCode(6);
    const codeHash = hashToken(`${email}:${verificationCode}`);
    const now = new Date().toISOString();
    const avatarUrl = DEFAULT_AVATARS[crypto.randomInt(0, DEFAULT_AVATARS.length)]!;

    try {
      await dbStore.mutate((db) => {
        if (db.users.some((u) => u.email === email)) {
          throw new Error('EMAIL_ALREADY_EXISTS');
        }
        if (db.user_profiles.some((p) => p.username.toLowerCase() === username)) {
          throw new Error('USERNAME_ALREADY_EXISTS');
        }
        db.users.push({
          uid,
          email,
          passwordHash,
          emailVerified: false,
          authProvider: 'password',
          createdAt: now,
          updatedAt: now,
        });
        db.user_profiles.push({
          uid,
          username,
          displayName: fullName,
          avatarUrl,
          presence: 'offline',
          allowCallsFrom: 'everyone',
          showOnlineStatus: true,
          createdAt: now,
          updatedAt: now,
        });
        db.verification_tokens.push({
          id: `vt_${crypto.randomUUID()}`,
          uid,
          email,
          purpose: 'verify_email',
          codeHash,
          expiresAt: new Date(Date.now() + 1000 * 60 * 30).toISOString(),
          used: false,
          createdAt: now,
        });
      });
    } catch (err) {
      const code = err instanceof Error ? err.message : '';
      if (code === 'EMAIL_ALREADY_EXISTS' || code === 'USERNAME_ALREADY_EXISTS') {
        res.status(409).json({ error: code });
        return;
      }
      throw err;
    }

    const mailResult = await sendAccountEmail({
      to: email,
      subject: 'Nidaa — Verify your email address',
      text: `Your Nidaa verification code is: ${verificationCode}`,
      html: `<p>Your Nidaa verification code is: <strong>${verificationCode}</strong></p>`,
    });

    logSecurityEvent('auth_register', { uid, emailDomain: email.split('@')[1] });

    res.status(201).json({
      requiresVerification: true,
      email,
      smtpConfigured: mailResult.deliveredViaSmtp,
      previewVerificationCode:
        !mailResult.deliveredViaSmtp && process.env.NODE_ENV !== 'production'
          ? verificationCode
          : undefined,
    });
  });

  app.post('/api/auth/resend-verification', async (req, res) => {
    const ip = getClientIp(req);
    const rate = authLimiter.consume(`resend:${ip}`);
    if (!rate.allowed) {
      res.status(429).json({ error: 'RATE_LIMITED', retryAfterSeconds: rate.retryAfterSeconds });
      return;
    }

    const email = normalizeEmail(String(req.body?.email || ''));
    if (!isValidEmail(email)) {
      res.status(400).json({ error: 'INVALID_EMAIL' });
      return;
    }

    const verificationCode = generateNumericCode(6);
    const codeHash = hashToken(`${email}:${verificationCode}`);
    const now = new Date().toISOString();

    const found = await dbStore.mutate((db) => {
      const user = db.users.find((u) => u.email === email && !u.emailVerified);
      if (!user) return false;
      for (const t of db.verification_tokens) {
        if (t.uid === user.uid && t.purpose === 'verify_email') {
          t.used = true;
        }
      }
      db.verification_tokens.push({
        id: `vt_${crypto.randomUUID()}`,
        uid: user.uid,
        email,
        purpose: 'verify_email',
        codeHash,
        expiresAt: new Date(Date.now() + 1000 * 60 * 30).toISOString(),
        used: false,
        createdAt: now,
      });
      return true;
    });

    if (!found) {
      res.json({ ok: true, smtpConfigured: isSmtpConfigured() });
      return;
    }

    const mailResult = await sendAccountEmail({
      to: email,
      subject: 'Nidaa — New verification code',
      text: `Your Nidaa verification code is: ${verificationCode}`,
      html: `<p>Your Nidaa verification code is: <strong>${verificationCode}</strong></p>`,
    });

    res.json({
      ok: true,
      smtpConfigured: mailResult.deliveredViaSmtp,
      previewVerificationCode:
        !mailResult.deliveredViaSmtp && process.env.NODE_ENV !== 'production'
          ? verificationCode
          : undefined,
    });
  });

  app.post('/api/auth/verify-email', async (req, res) => {
    const ip = getClientIp(req);
    const rate = authLimiter.consume(`verify:${ip}`);
    if (!rate.allowed) {
      res.status(429).json({ error: 'RATE_LIMITED', retryAfterSeconds: rate.retryAfterSeconds });
      return;
    }

    const email = normalizeEmail(String(req.body?.email || ''));
    const code = String(req.body?.code || '').trim();
    if (!isValidEmail(email) || !code) {
      res.status(400).json({ error: 'INVALID_VERIFICATION_INPUT' });
      return;
    }

    const expectedHash = hashToken(`${email}:${code}`);
    const now = new Date().toISOString();

    const verifiedUser = await dbStore.mutate((db) => {
      const tokenRow = db.verification_tokens.find(
        (t) =>
          t.email === email &&
          t.purpose === 'verify_email' &&
          !t.used &&
          t.codeHash === expectedHash &&
          Date.parse(t.expiresAt) > Date.now()
      );
      if (!tokenRow) return null;
      tokenRow.used = true;
      const user = db.users.find((u) => u.uid === tokenRow.uid);
      const profile = db.user_profiles.find((p) => p.uid === tokenRow.uid);
      if (!user || !profile) return null;
      user.emailVerified = true;
      user.updatedAt = now;
      return { user, profile };
    });

    if (!verifiedUser) {
      logSecurityEvent('auth_verify_failed', { emailDomain: email.split('@')[1] });
      res.status(400).json({ error: 'INVALID_OR_EXPIRED_CODE' });
      return;
    }

    const { rawToken } = await createSessionForUser(verifiedUser.user.uid, req);
    setSessionCookie(res, rawToken);
    logSecurityEvent('auth_email_verified', { uid: verifiedUser.user.uid });

    res.json({
      token: rawToken,
      user: dbStore.toUserAccount(verifiedUser.user, verifiedUser.profile),
    });
  });

  app.post('/api/auth/login', async (req, res) => {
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

    const db = await dbStore.read();
    const user = db.users.find((u) => u.email === email);
    if (!user || !user.passwordHash) {
      logSecurityEvent('auth_login_rejected', { ip, reason: 'not_found' });
      res.status(401).json({ error: 'INVALID_CREDENTIALS' });
      return;
    }

    const valid = await verifyPassword(user.passwordHash, password);
    if (!valid) {
      logSecurityEvent('auth_login_rejected', { ip, uid: user.uid, reason: 'bad_password' });
      res.status(401).json({ error: 'INVALID_CREDENTIALS' });
      return;
    }

    if (!user.emailVerified) {
      res.status(403).json({ error: 'EMAIL_NOT_VERIFIED', email: user.email });
      return;
    }

    const profile = db.user_profiles.find((p) => p.uid === user.uid);
    if (!profile) {
      res.status(500).json({ error: 'PROFILE_MISSING' });
      return;
    }

    const { rawToken } = await createSessionForUser(user.uid, req);
    setSessionCookie(res, rawToken);
    logSecurityEvent('auth_login_success', { uid: user.uid });

    res.json({
      token: rawToken,
      user: dbStore.toUserAccount(user, profile),
    });
  });

  app.post('/api/auth/firebase', async (req, res) => {
    const ip = getClientIp(req);
    const rate = authLimiter.consume(`fb:${ip}`);
    if (!rate.allowed) {
      res.status(429).json({ error: 'RATE_LIMITED', retryAfterSeconds: rate.retryAfterSeconds });
      return;
    }

    const idToken = String(req.body?.idToken || '').trim();
    if (!idToken) {
      res.status(400).json({ error: 'MISSING_ID_TOKEN' });
      return;
    }

    try {
      const decoded = await getAuth().verifyIdToken(idToken);
      const email = normalizeEmail(decoded.email || '');
      if (!email || !decoded.email_verified) {
        res.status(403).json({ error: 'EMAIL_NOT_VERIFIED' });
        return;
      }

      const now = new Date().toISOString();
      const displayName =
        validateDisplayName(String(decoded.name || email.split('@')[0] || 'User')) || 'Nidaa User';

      const result = await dbStore.mutate((db) => {
        let user = db.users.find((u) => u.uid === decoded.uid || u.email === email);
        if (!user) {
          user = {
            uid: decoded.uid,
            email,
            passwordHash: null,
            emailVerified: true,
            authProvider: 'google',
            createdAt: now,
            updatedAt: now,
          };
          db.users.push(user);
        } else {
          user.emailVerified = true;
          user.updatedAt = now;
        }

        let profile = db.user_profiles.find((p) => p.uid === user!.uid);
        if (!profile) {
          const seed = email.split('@')[0] || displayName || user.uid;
          let username = deriveFallbackUsername(seed);
          let suffix = 1;
          while (db.user_profiles.some((p) => p.username.toLowerCase() === username)) {
            username = deriveFallbackUsername(seed, `_${suffix}`);
            suffix += 1;
          }
          profile = {
            uid: user.uid,
            username,
            displayName,
            avatarUrl: decoded.picture || DEFAULT_AVATARS[0]!,
            presence: 'offline',
            allowCallsFrom: 'everyone',
            showOnlineStatus: true,
            createdAt: now,
            updatedAt: now,
          };
          db.user_profiles.push(profile);
        }
        return { user, profile };
      });

      const { rawToken } = await createSessionForUser(result.user.uid, req);
      setSessionCookie(res, rawToken);
      logSecurityEvent('auth_firebase_login', { uid: result.user.uid });

      res.json({
        token: rawToken,
        user: dbStore.toUserAccount(result.user, result.profile),
      });
    } catch (error) {
      logSecurityEvent('auth_firebase_invalid', { ip });
      res.status(401).json({ error: 'INVALID_FIREBASE_TOKEN' });
    }
  });

  app.post('/api/auth/forgot-password', async (req, res) => {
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

    const userFound = await dbStore.mutate((db) => {
      const user = db.users.find((u) => u.email === email);
      if (!user) return false;
      for (const t of db.verification_tokens) {
        if (t.uid === user.uid && t.purpose === 'reset_password') {
          t.used = true;
        }
      }
      db.verification_tokens.push({
        id: `vt_${crypto.randomUUID()}`,
        uid: user.uid,
        email,
        purpose: 'reset_password',
        codeHash,
        expiresAt: new Date(Date.now() + 1000 * 60 * 20).toISOString(),
        used: false,
        createdAt: now,
      });
      return true;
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
  });

  app.post('/api/auth/reset-password', async (req, res) => {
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

    const uid = await dbStore.mutate((db) => {
      const tokenRow = db.verification_tokens.find(
        (t) =>
          t.email === email &&
          t.purpose === 'reset_password' &&
          !t.used &&
          t.codeHash === expectedHash &&
          Date.parse(t.expiresAt) > Date.now()
      );
      if (!tokenRow) return null;
      tokenRow.used = true;
      const user = db.users.find((u) => u.uid === tokenRow.uid);
      if (!user) return null;
      user.passwordHash = newHash;
      user.emailVerified = true;
      user.updatedAt = now;
      // Revoke all active sessions on password reset
      for (const s of db.sessions) {
        if (s.ownerUid === user.uid) s.revoked = true;
      }
      return user.uid;
    });

    if (!uid) {
      res.status(400).json({ error: 'INVALID_OR_EXPIRED_CODE' });
      return;
    }

    sendWsToUser(uid, { type: 'session:revoked' });
    logSecurityEvent('auth_password_reset', { uid });
    res.json({ ok: true });
  });

  app.post('/api/auth/logout', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUid!;
    const sessionId = req.authSessionId!;
    await dbStore.mutate((db) => {
      const session = db.sessions.find((s) => s.id === sessionId && s.ownerUid === uid);
      if (session) session.revoked = true;
    });
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  app.post('/api/auth/logout-all', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUid!;
    await dbStore.mutate((db) => {
      for (const s of db.sessions) {
        if (s.ownerUid === uid) s.revoked = true;
      }
      const profile = db.user_profiles.find((p) => p.uid === uid);
      if (profile) profile.presence = 'offline';
    });
    sendWsToUser(uid, { type: 'session:revoked' });
    await broadcastPresence(uid, 'offline');
    clearSessionCookie(res);
    logSecurityEvent('auth_logout_all', { uid });
    res.json({ ok: true });
  });

  app.get('/api/auth/session', async (req, res) => {
    const resolved = await resolveSession(extractRawToken(req));
    if (!resolved) {
      res.json({ authenticated: false });
      return;
    }

    const uid = resolved.user.uid;
    const currentSessionId = resolved.session.id;
    const db = await dbStore.read();

    const sessions = db.sessions
      .filter((s) => s.ownerUid === uid && !s.revoked && Date.parse(s.expiresAt) > Date.now())
      .map((s) => ({
        id: s.id,
        userAgent: s.userAgent,
        ipAddress: s.ipAddress,
        current: s.id === currentSessionId,
        createdAt: s.createdAt,
        lastActiveAt: s.lastActiveAt,
      }));

    const devices = db.devices.filter((d) => d.ownerUid === uid);
    const notifications = db.notifications
      .filter((n) => n.recipientUid === uid)
      .slice(-20)
      .reverse();

    res.json({
      authenticated: true,
      user: dbStore.toUserAccount(resolved.user, resolved.profile),
      sessions,
      devices,
      notifications,
    });
  });

  app.get('/api/auth/me', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUid!;
    const currentSessionId = req.authSessionId!;
    const db = await dbStore.read();
    const user = db.users.find((u) => u.uid === uid);
    const profile = db.user_profiles.find((p) => p.uid === uid);
    if (!user || !profile) {
      res.status(404).json({ error: 'USER_NOT_FOUND' });
      return;
    }

    const sessions = db.sessions
      .filter((s) => s.ownerUid === uid && !s.revoked && Date.parse(s.expiresAt) > Date.now())
      .map((s) => ({
        id: s.id,
        userAgent: s.userAgent,
        ipAddress: s.ipAddress,
        current: s.id === currentSessionId,
        createdAt: s.createdAt,
        lastActiveAt: s.lastActiveAt,
      }));

    const devices = db.devices.filter((d) => d.ownerUid === uid);
    const notifications = db.notifications
      .filter((n) => n.recipientUid === uid)
      .slice(-20)
      .reverse();

    res.json({
      user: dbStore.toUserAccount(user, profile),
      sessions,
      devices,
      notifications,
    });
  });

  app.delete('/api/sessions/:sessionId', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUid!;
    const targetSessionId = String(req.params.sessionId || '');
    if (!isValidSafeId(targetSessionId)) {
      res.status(400).json({ error: 'INVALID_SESSION_ID' });
      return;
    }
    const revoked = await dbStore.mutate((db) => {
      const s = db.sessions.find((item) => item.id === targetSessionId && item.ownerUid === uid);
      if (!s) return false;
      s.revoked = true;
      return true;
    });
    if (!revoked) {
      res.status(404).json({ error: 'SESSION_NOT_FOUND' });
      return;
    }
    if (targetSessionId === req.authSessionId) {
      clearSessionCookie(res);
    }
    res.json({ ok: true });
  });

  // --- Profile & Privacy ---
  app.patch('/api/profile', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUid!;
    const now = new Date().toISOString();
    let peerUidsToNotify: string[] = [];

    let updated: ReturnType<typeof dbStore.toUserAccount> | null = null;
    try {
      updated = await dbStore.mutate((db) => {
        const user = db.users.find((u) => u.uid === uid);
        const profile = db.user_profiles.find((p) => p.uid === uid);
        if (!user || !profile) return null;

        if (typeof req.body?.displayName === 'string') {
          const validName = validateDisplayName(req.body.displayName);
          if (!validName) throw new Error('INVALID_DISPLAY_NAME');
          profile.displayName = validName;
        }
        if (typeof req.body?.username === 'string') {
          const validUsername = validateUsername(req.body.username);
          if (!validUsername) throw new Error('INVALID_USERNAME');
          const taken = db.user_profiles.some(
            (p) => p.uid !== uid && p.username.toLowerCase() === validUsername
          );
          if (taken) throw new Error('USERNAME_ALREADY_EXISTS');
          profile.username = validUsername;
        }
        if (typeof req.body?.avatarUrl === 'string') {
          const avatar = req.body.avatarUrl.trim();
          if (
            avatar.startsWith('/src/assets/images/') ||
            avatar.startsWith('/api/uploads/')
          ) {
            profile.avatarUrl = avatar;
          }
        }
        if (req.body?.allowCallsFrom === 'everyone' || req.body?.allowCallsFrom === 'friends') {
          profile.allowCallsFrom = req.body.allowCallsFrom;
        }
        if (typeof req.body?.showOnlineStatus === 'boolean') {
          profile.showOnlineStatus = req.body.showOnlineStatus;
        }
        profile.updatedAt = now;

        const peerSet = new Set<string>();
        for (const f of db.friendships) {
          if (f.userIds.includes(uid)) {
            peerSet.add(f.userIds[0] === uid ? f.userIds[1] : f.userIds[0]);
          }
        }
        for (const c of db.conversations) {
          if (c.participantIds.includes(uid)) {
            peerSet.add(c.participantIds[0] === uid ? c.participantIds[1] : c.participantIds[0]);
          }
        }
        peerUidsToNotify = [...peerSet];

        return dbStore.toUserAccount(user, profile);
      });
    } catch (err) {
      const code = err instanceof Error ? err.message : '';
      if (code === 'INVALID_DISPLAY_NAME' || code === 'INVALID_USERNAME') {
        res.status(400).json({ error: code });
        return;
      }
      if (code === 'USERNAME_ALREADY_EXISTS') {
        res.status(409).json({ error: code });
        return;
      }
      throw err;
    }

    if (!updated) {
      res.status(404).json({ error: 'USER_NOT_FOUND' });
      return;
    }
    await broadcastPresence(uid, updated.presence);
    for (const peerUid of peerUidsToNotify) {
      sendWsToUser(peerUid, { type: 'friends:updated' });
    }
    res.json({ user: updated });
  });

  // --- Discovery & Friends ---
  app.get('/api/users/check-username', async (req, res) => {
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
    const db = await dbStore.read();
    const taken = db.user_profiles.some(
      (p) => p.uid !== currentUid && p.username.toLowerCase() === candidate
    );
    res.json({ valid: true, available: !taken, normalized: candidate });
  });

  app.get('/api/users/search', requireAuth, async (req: AuthedRequest, res) => {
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

    const db = await dbStore.read();
    const blockedSet = new Set(
      db.blocked_users
        .filter((b) => b.ownerUid === uid || b.blockedUid === uid)
        .flatMap((b) => [b.ownerUid, b.blockedUid])
    );

    const matches = db.user_profiles
      .filter((p) => p.uid !== uid && !blockedSet.has(p.uid))
      .filter((p) => p.username.toLowerCase() === query)
      .slice(0, 10)
      .map((p) => {
        const isFriend = db.friendships.some(
          (f) => f.status === 'accepted' && f.userIds.includes(uid) && f.userIds.includes(p.uid)
        );
        return dbStore.toPublicProfile(p, isFriend);
      });

    res.json({ results: matches });
  });

  app.get('/api/friends', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUid!;
    const db = await dbStore.read();
    const profileMap = new Map(db.user_profiles.map((p) => [p.uid, p]));

    const friendships = db.friendships
      .filter((f) => f.userIds.includes(uid))
      .map((f) => {
        const peerUid = f.userIds[0] === uid ? f.userIds[1] : f.userIds[0];
        const peerProfile = profileMap.get(peerUid);
        return {
          ...f,
          peer: peerProfile
            ? dbStore.toPublicProfile(peerProfile, f.status === 'accepted')
            : undefined,
        };
      });

    const blocked = db.blocked_users
      .filter((b) => b.ownerUid === uid)
      .map((b) => {
        const peerProfile = profileMap.get(b.blockedUid);
        return {
          ...b,
          peer: peerProfile ? dbStore.toPublicProfile(peerProfile, false) : undefined,
        };
      });

    res.json({ friendships, blocked });
  });

  app.post('/api/friends/request', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUid!;
    const targetUsername = req.body?.username ? normalizeUsername(String(req.body.username)) : null;
    const targetUidInput = req.body?.targetUid ? String(req.body.targetUid).trim() : null;

    const db = await dbStore.read();
    const targetProfile = targetUsername
      ? db.user_profiles.find((p) => p.username.toLowerCase() === targetUsername)
      : targetUidInput
        ? db.user_profiles.find((p) => p.uid === targetUidInput)
        : undefined;

    if (!targetProfile) {
      res.status(404).json({ error: 'USER_NOT_FOUND' });
      return;
    }
    if (targetProfile.uid === uid) {
      res.status(400).json({ error: 'CANNOT_ADD_SELF' });
      return;
    }

    const isBlocked = db.blocked_users.some(
      (b) =>
        (b.ownerUid === uid && b.blockedUid === targetProfile.uid) ||
        (b.ownerUid === targetProfile.uid && b.blockedUid === uid)
    );
    if (isBlocked) {
      res.status(403).json({ error: 'USER_BLOCKED' });
      return;
    }

    const pairId = makePairId(uid, targetProfile.uid);
    const now = new Date().toISOString();
    const myProfile = db.user_profiles.find((p) => p.uid === uid);

    const outcome = await dbStore.mutate((draft) => {
      const existing = draft.friendships.find((f) => f.id === pairId);
      if (existing) {
        if (existing.status === 'pending' && existing.recipientUid === uid) {
          existing.status = 'accepted';
          existing.updatedAt = now;
        }
        return { friendship: existing, createdNotification: null };
      }
      const created = {
        id: pairId,
        userIds: [uid, targetProfile.uid].sort() as [string, string],
        requesterUid: uid,
        recipientUid: targetProfile.uid,
        status: 'pending' as const,
        createdAt: now,
        updatedAt: now,
      };
      draft.friendships.push(created);
      const notification = {
        id: `notif_${crypto.randomUUID()}`,
        recipientUid: targetProfile.uid,
        type: 'friend_request' as const,
        title: myProfile?.displayName || 'Nidaa',
        body: myProfile?.username ? `@${myProfile.username}` : 'Friend request',
        read: false,
        createdAt: now,
      };
      draft.notifications.push(notification);
      return { friendship: created, createdNotification: notification };
    });

    sendWsToUser(targetProfile.uid, {
      type: 'friends:updated',
      friendship: outcome.friendship,
      fromName: myProfile?.displayName,
      fromUsername: myProfile?.username,
    });

    if (outcome.createdNotification) {
      sendWsToUser(targetProfile.uid, {
        type: 'notification:new',
        notification: outcome.createdNotification,
      });
      void dispatchWebPushToUser(targetProfile.uid, {
        title: myProfile?.displayName || 'Nidaa',
        body: `@${myProfile?.username || ''} sent you a friend request`,
        tag: `friend_${pairId}`,
        url: '/',
      });
    }

    res.status(201).json({ friendship: outcome.friendship });
  });

  app.post('/api/friends/respond', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUid!;
    const friendshipId = String(req.body?.friendshipId || '');
    const action = req.body?.action === 'accept' ? 'accept' : 'decline';

    if (!isValidSafeId(friendshipId)) {
      res.status(400).json({ error: 'INVALID_FRIENDSHIP_ID' });
      return;
    }

    const result = await dbStore.mutate((db) => {
      const idx = db.friendships.findIndex((f) => f.id === friendshipId);
      if (idx === -1) return null;
      const item = db.friendships[idx]!;
      if (item.recipientUid !== uid || item.status !== 'pending') {
        return 'FORBIDDEN' as const;
      }
      if (action === 'accept') {
        item.status = 'accepted';
        item.updatedAt = new Date().toISOString();
        return item;
      } else {
        db.friendships.splice(idx, 1);
        return { deleted: true, requesterUid: item.requesterUid };
      }
    });

    if (!result) {
      res.status(404).json({ error: 'REQUEST_NOT_FOUND' });
      return;
    }
    if (result === 'FORBIDDEN') {
      res.status(403).json({ error: 'FORBIDDEN' });
      return;
    }

    const peerUid = 'requesterUid' in result ? result.requesterUid : undefined;
    if (peerUid) {
      sendWsToUser(peerUid, { type: 'friends:updated' });
    }
    res.json({ ok: true, result });
  });

  app.delete('/api/friends/:friendUid', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUid!;
    const friendUid = String(req.params.friendUid || '');
    if (!isValidSafeId(friendUid)) {
      res.status(400).json({ error: 'INVALID_UID' });
      return;
    }
    const pairId = makePairId(uid, friendUid);
    await dbStore.mutate((db) => {
      db.friendships = db.friendships.filter((f) => f.id !== pairId);
    });
    sendWsToUser(friendUid, { type: 'friends:updated' });
    res.json({ ok: true });
  });

  app.post('/api/blocks', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUid!;
    const targetUid = String(req.body?.targetUid || '');
    if (!isValidSafeId(targetUid) || targetUid === uid) {
      res.status(400).json({ error: 'INVALID_UID' });
      return;
    }

    const now = new Date().toISOString();
    const pairId = makePairId(uid, targetUid);

    await dbStore.mutate((db) => {
      if (!db.blocked_users.some((b) => b.ownerUid === uid && b.blockedUid === targetUid)) {
        db.blocked_users.push({ ownerUid: uid, blockedUid: targetUid, createdAt: now });
      }
      db.friendships = db.friendships.filter((f) => f.id !== pairId);
    });

    sendWsToUser(targetUid, { type: 'friends:updated' });
    res.json({ ok: true });
  });

  app.delete('/api/blocks/:targetUid', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUid!;
    const targetUid = String(req.params.targetUid || '');
    if (!isValidSafeId(targetUid)) {
      res.status(400).json({ error: 'INVALID_UID' });
      return;
    }
    await dbStore.mutate((db) => {
      db.blocked_users = db.blocked_users.filter(
        (b) => !(b.ownerUid === uid && b.blockedUid === targetUid)
      );
    });
    res.json({ ok: true });
  });

  // --- Conversations & Messages ---
  app.get('/api/conversations', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUid!;
    const db = await dbStore.read();
    const profileMap = new Map(db.user_profiles.map((p) => [p.uid, p]));

    const list = db.conversations
      .filter((c) => c.participantIds.includes(uid))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      .map((c) => {
        const peerUid = c.participantIds[0] === uid ? c.participantIds[1] : c.participantIds[0];
        const peerProfile = profileMap.get(peerUid);
        const isFriend = db.friendships.some(
          (f) => f.status === 'accepted' && f.userIds.includes(uid) && f.userIds.includes(peerUid)
        );
        return {
          ...c,
          peer: peerProfile ? dbStore.toPublicProfile(peerProfile, isFriend) : undefined,
        };
      });

    res.json({ conversations: list });
  });

  app.post('/api/conversations/direct', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUid!;
    const peerUid = String(req.body?.peerUid || '');
    if (!isValidSafeId(peerUid) || peerUid === uid) {
      res.status(400).json({ error: 'INVALID_UID' });
      return;
    }

    const db = await dbStore.read();
    const peerProfile = db.user_profiles.find((p) => p.uid === peerUid);
    if (!peerProfile) {
      res.status(404).json({ error: 'USER_NOT_FOUND' });
      return;
    }

    const convId = makePairId(uid, peerUid);
    const now = new Date().toISOString();

    const conversation = await dbStore.mutate((draft) => {
      const existing = draft.conversations.find((c) => c.id === convId);
      if (existing) return existing;
      const created = {
        id: convId,
        participantIds: [uid, peerUid].sort() as [string, string],
        lastMessageText: '',
        lastMessageAt: null,
        createdAt: now,
        updatedAt: now,
      };
      draft.conversations.push(created);
      return created;
    });

    const isFriend = db.friendships.some(
      (f) => f.status === 'accepted' && f.userIds.includes(uid) && f.userIds.includes(peerUid)
    );

    res.json({
      conversation: {
        ...conversation,
        peer: dbStore.toPublicProfile(peerProfile, isFriend),
      },
    });
  });

  app.get('/api/conversations/:id/messages', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUid!;
    const convId = String(req.params.id || '');
    if (!isValidSafeId(convId)) {
      res.status(400).json({ error: 'INVALID_CONVERSATION_ID' });
      return;
    }

    const db = await dbStore.read();
    const conv = db.conversations.find((c) => c.id === convId);
    if (!conv || !conv.participantIds.includes(uid)) {
      res.status(403).json({ error: 'FORBIDDEN' });
      return;
    }

    const messages = db.messages.filter((m) => m.conversationId === convId);
    res.json({ messages });
  });

  app.post('/api/conversations/:id/messages', requireAuth, async (req: AuthedRequest, res) => {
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

    const db = await dbStore.read();
    const conv = db.conversations.find((c) => c.id === convId);
    if (!conv || !conv.participantIds.includes(uid)) {
      res.status(403).json({ error: 'FORBIDDEN' });
      return;
    }

    const peerUid = conv.participantIds[0] === uid ? conv.participantIds[1] : conv.participantIds[0];
    const isBlocked = db.blocked_users.some(
      (b) => (b.ownerUid === uid && b.blockedUid === peerUid) || (b.ownerUid === peerUid && b.blockedUid === uid)
    );
    if (isBlocked) {
      res.status(403).json({ error: 'USER_BLOCKED' });
      return;
    }

    const now = new Date().toISOString();
    const message = {
      id: `msg_${crypto.randomUUID()}`,
      conversationId: convId,
      senderUid: uid,
      type,
      text,
      attachmentUrl,
      attachmentName,
      attachmentMime,
      createdAt: now,
    };

    const senderProfile = db.user_profiles.find((p) => p.uid === uid);

    await dbStore.mutate((draft) => {
      draft.messages.push(message);
      const targetConv = draft.conversations.find((c) => c.id === convId);
      if (targetConv) {
        targetConv.lastMessageText =
          type === 'text' ? text.slice(0, 140) : attachmentName || `[${type}]`;
        targetConv.lastMessageAt = now;
        targetConv.updatedAt = now;
      }
    });

    sendWsToUser(peerUid, { type: 'chat:message', message });
    sendWsToUser(uid, { type: 'chat:message', message });

    void dispatchWebPushToUser(peerUid, {
      title: senderProfile?.displayName || 'Nidaa',
      body: type === 'text' ? text.slice(0, 120) : attachmentName || 'Sent an attachment',
      tag: `msg_${convId}`,
      url: '/',
    });

    res.status(201).json({ message });
  });

  // --- File Uploads (Authorized & Path-Confined) ---
  app.post('/api/uploads', requireAuth, uploadMiddleware.single('file'), async (req: AuthedRequest, res) => {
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
      const db = await dbStore.read();
      const conv = db.conversations.find((c) => c.id === conversationId);
      if (!conv || !conv.participantIds.includes(uid)) {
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

    const now = new Date().toISOString();
    await dbStore.mutate((db) => {
      db.uploaded_files.push({
        id: fileId,
        ownerUid: uid,
        conversationId,
        isAvatar,
        originalName: file.originalname.slice(0, 180),
        mimeType: file.mimetype,
        sizeBytes: file.size,
        diskName,
        createdAt: now,
      });
    });

    res.status(201).json({
      id: fileId,
      url: `/api/uploads/${fileId}`,
      name: file.originalname.slice(0, 180),
      mimeType: file.mimetype,
      sizeBytes: file.size,
    });
  });

  app.get('/api/uploads/:fileId', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUid!;
    const fileId = String(req.params.fileId || '');
    if (!isValidSafeId(fileId)) {
      res.status(400).json({ error: 'INVALID_FILE_ID' });
      return;
    }

    const db = await dbStore.read();
    const record = db.uploaded_files.find((f) => f.id === fileId);
    if (!record) {
      res.status(404).json({ error: 'FILE_NOT_FOUND' });
      return;
    }

    if (!record.isAvatar) {
      const conv = db.conversations.find((c) => c.id === record.conversationId);
      if (!conv || !conv.participantIds.includes(uid)) {
        res.status(403).json({ error: 'FORBIDDEN' });
        return;
      }
    }

    const safeDiskPath = confinePath(UPLOAD_DIR, record.diskName);
    if (!safeDiskPath || !fs.existsSync(safeDiskPath)) {
      res.status(404).json({ error: 'FILE_NOT_FOUND' });
      return;
    }

    res.setHeader('Content-Type', record.mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${record.originalName.replace(/"/g, '')}"`);
    res.sendFile(safeDiskPath);
  });

  // --- Calls & LiveKit ---
  app.get('/api/calls', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUid!;
    const db = await dbStore.read();
    const profileMap = new Map(db.user_profiles.map((p) => [p.uid, p]));

    const calls = db.calls
      .filter((c) => c.participantIds.includes(uid))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, 100)
      .map((c) => {
        const peerUid = c.callerUid === uid ? c.calleeUid : c.callerUid;
        const peerProfile = profileMap.get(peerUid);
        const isFriend = db.friendships.some(
          (f) => f.status === 'accepted' && f.userIds.includes(uid) && f.userIds.includes(peerUid)
        );
        return {
          ...c,
          peer: peerProfile ? dbStore.toPublicProfile(peerProfile, isFriend) : undefined,
        };
      });

    res.json({ calls });
  });

  app.post('/api/calls/initiate', requireAuth, async (req: AuthedRequest, res) => {
    const callerUid = req.authUid!;
    const calleeUid = String(req.body?.calleeUid || '');
    const callType: CallType = req.body?.callType === 'audio' ? 'audio' : 'video';

    if (!isValidSafeId(calleeUid) || calleeUid === callerUid) {
      res.status(400).json({ error: 'INVALID_CALLEE' });
      return;
    }

    const db = await dbStore.read();
    const callerProfile = db.user_profiles.find((p) => p.uid === callerUid);
    const calleeProfile = db.user_profiles.find((p) => p.uid === calleeUid);
    if (!callerProfile || !calleeProfile) {
      res.status(404).json({ error: 'USER_NOT_FOUND' });
      return;
    }

    const isBlocked = db.blocked_users.some(
      (b) =>
        (b.ownerUid === callerUid && b.blockedUid === calleeUid) ||
        (b.ownerUid === calleeUid && b.blockedUid === callerUid)
    );
    if (isBlocked) {
      res.status(403).json({ error: 'USER_BLOCKED' });
      return;
    }

    const isFriend = db.friendships.some(
      (f) => f.status === 'accepted' && f.userIds.includes(callerUid) && f.userIds.includes(calleeUid)
    );
    if (calleeProfile.allowCallsFrom === 'friends' && !isFriend) {
      res.status(403).json({ error: 'CALLS_RESTRICTED_TO_FRIENDS' });
      return;
    }

    const now = new Date().toISOString();
    const callId = `call_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const roomName = `nidaa_room_${callId}`;

    const callRecord = {
      id: callId,
      roomName,
      callerUid,
      calleeUid,
      participantIds: [callerUid, calleeUid].sort() as [string, string],
      callType,
      status: 'ringing' as const,
      startedAt: null,
      endedAt: null,
      durationSeconds: 0,
      createdAt: now,
      updatedAt: now,
    };

    await dbStore.mutate((draft) => {
      draft.calls.push(callRecord);
      draft.call_participants.push(
        { callId, uid: callerUid, role: 'caller', joinedAt: now, leftAt: null },
        { callId, uid: calleeUid, role: 'callee', joinedAt: null, leftAt: null }
      );
      draft.notifications.push({
        id: `notif_${crypto.randomUUID()}`,
        recipientUid: calleeUid,
        type: 'incoming_call',
        title: callerProfile.displayName,
        body: callType === 'video' ? 'Incoming video call' : 'Incoming voice call',
        read: false,
        createdAt: now,
      });
    });

    sendWsToUser(calleeUid, {
      type: 'call:incoming',
      call: {
        ...callRecord,
        peer: dbStore.toPublicProfile(callerProfile, isFriend),
      },
    });

    void dispatchWebPushToUser(calleeUid, {
      title: callerProfile.displayName,
      body: callType === 'video' ? 'Incoming video call' : 'Incoming voice call',
      tag: `call_${callId}`,
      callId,
      url: '/',
    });

    res.status(201).json({
      call: {
        ...callRecord,
        peer: dbStore.toPublicProfile(calleeProfile, isFriend),
      },
    });
  });

  app.post('/api/calls/:callId/respond', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUid!;
    const callId = String(req.params.callId || '');
    const action = req.body?.action === 'accept' ? 'accept' : 'reject';
    if (!isValidSafeId(callId)) {
      res.status(400).json({ error: 'INVALID_CALL_ID' });
      return;
    }

    const now = new Date().toISOString();
    const targetStatus = action === 'accept' ? 'active' : 'rejected';

    const updated = await dbStore.mutate((db) => {
      const call = db.calls.find((c) => c.id === callId);
      if (!call) return null;
      if (call.calleeUid !== uid) return 'FORBIDDEN' as const;
      if (!canTransitionCallStatus(call.status, targetStatus, 'callee')) {
        return 'INVALID_STATE' as const;
      }
      call.status = targetStatus;
      call.updatedAt = now;
      if (targetStatus === 'active') {
        call.startedAt = now;
        const cp = db.call_participants.find((p) => p.callId === callId && p.uid === uid);
        if (cp) cp.joinedAt = now;
      } else {
        call.endedAt = now;
      }
      return call;
    });

    if (!updated) {
      res.status(404).json({ error: 'CALL_NOT_FOUND' });
      return;
    }
    if (updated === 'FORBIDDEN') {
      res.status(403).json({ error: 'FORBIDDEN' });
      return;
    }
    if (updated === 'INVALID_STATE') {
      res.status(409).json({ error: 'CALL_ALREADY_FINALIZED' });
      return;
    }

    const eventType = action === 'accept' ? 'call:accepted' : 'call:rejected';
    sendWsToUser(updated.callerUid, { type: eventType, call: updated });
    sendWsToUser(updated.calleeUid, { type: eventType, call: updated });

    if (action === 'accept') {
      await broadcastPresence(updated.callerUid, 'in_call');
      await broadcastPresence(updated.calleeUid, 'in_call');
    }

    res.json({ call: updated });
  });

  app.post('/api/calls/:callId/end', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUid!;
    const callId = String(req.params.callId || '');
    const reason = req.body?.reason === 'missed' ? 'missed' : 'ended';
    if (!isValidSafeId(callId)) {
      res.status(400).json({ error: 'INVALID_CALL_ID' });
      return;
    }

    const now = new Date().toISOString();

    const updated = await dbStore.mutate((db) => {
      const call = db.calls.find((c) => c.id === callId);
      if (!call) return null;
      if (!call.participantIds.includes(uid)) return 'FORBIDDEN' as const;
      const actorRole = call.callerUid === uid ? 'caller' : 'callee';
      if (!canTransitionCallStatus(call.status, reason, actorRole)) {
        return call;
      }
      call.status = reason;
      call.endedAt = now;
      call.updatedAt = now;
      if (call.startedAt) {
        call.durationSeconds = Math.max(
          0,
          Math.round((Date.parse(now) - Date.parse(call.startedAt)) / 1000)
        );
      }
      for (const cp of db.call_participants) {
        if (cp.callId === callId && cp.uid === uid) cp.leftAt = now;
      }
      return call;
    });

    if (!updated) {
      res.status(404).json({ error: 'CALL_NOT_FOUND' });
      return;
    }
    if (updated === 'FORBIDDEN') {
      res.status(403).json({ error: 'FORBIDDEN' });
      return;
    }

    sendWsToUser(updated.callerUid, { type: 'call:ended', call: updated });
    sendWsToUser(updated.calleeUid, { type: 'call:ended', call: updated });

    if (reason === 'missed') {
      const db = await dbStore.read();
      const caller = db.user_profiles.find((p) => p.uid === updated.callerUid);
      void dispatchWebPushToUser(updated.calleeUid, {
        title: caller?.displayName || 'Nidaa',
        body: 'Missed call',
        tag: `missed_${callId}`,
        url: '/',
      });
    }

    await broadcastPresence(
      updated.callerUid,
      connectionsByUid.has(updated.callerUid) ? 'online' : 'offline'
    );
    await broadcastPresence(
      updated.calleeUid,
      connectionsByUid.has(updated.calleeUid) ? 'online' : 'offline'
    );

    res.json({ call: updated });
  });

  app.post('/api/livekit/token', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUid!;
    const callId = String(req.body?.callId || '');
    if (!isValidSafeId(callId)) {
      res.status(400).json({ error: 'INVALID_CALL_ID' });
      return;
    }

    const db = await dbStore.read();
    const call = db.calls.find((c) => c.id === callId);
    if (!call || !call.participantIds.includes(uid)) {
      res.status(403).json({ error: 'FORBIDDEN' });
      return;
    }
    if (call.status !== 'ringing' && call.status !== 'active') {
      res.status(409).json({ error: 'CALL_NOT_ACTIVE' });
      return;
    }

    const profile = db.user_profiles.find((p) => p.uid === uid);
    const livekit = await createLiveKitRoomToken({
      roomName: call.roomName,
      participantIdentity: uid,
      participantName: profile?.displayName || uid,
    });

    res.json({
      mode: livekit ? 'livekit' : 'webrtc-p2p',
      livekitUrl: livekit?.url || null,
      token: livekit?.token || null,
      roomName: call.roomName,
      iceServers: getIceServers(),
    });
  });

  // --- Web Push Subscriptions ---
  app.get('/api/push/vapid-key', requireAuth, (_req, res) => {
    res.json({ publicKey: getVapidPublicKey() });
  });

  app.post('/api/push/subscribe', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUid!;
    const endpoint = String(req.body?.endpoint || '').trim();
    const p256dh = String(req.body?.keys?.p256dh || '').trim();
    const auth = String(req.body?.keys?.auth || '').trim();

    if (!endpoint.startsWith('https://') || !p256dh || !auth) {
      res.status(400).json({ error: 'INVALID_PUSH_SUBSCRIPTION' });
      return;
    }

    const now = new Date().toISOString();
    await dbStore.mutate((db) => {
      const existing = db.push_subscriptions.find(
        (s) => s.ownerUid === uid && s.endpoint === endpoint
      );
      if (!existing) {
        db.push_subscriptions.push({
          id: `sub_${crypto.randomUUID()}`,
          ownerUid: uid,
          endpoint,
          p256dh,
          auth,
          createdAt: now,
        });
      }
    });

    res.status(201).json({ ok: true });
  });

  app.delete('/api/push/subscribe', requireAuth, async (req: AuthedRequest, res) => {
    const uid = req.authUid!;
    const endpoint = String(req.body?.endpoint || '').trim();
    await dbStore.mutate((db) => {
      db.push_subscriptions = db.push_subscriptions.filter(
        (s) => !(s.ownerUid === uid && (!endpoint || s.endpoint === endpoint))
      );
    });
    res.json({ ok: true });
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
      await dbStore.mutate((db) => {
        const profile = db.user_profiles.find((p) => p.uid === uid);
        if (profile) profile.presence = 'online';
      });
      await broadcastPresence(uid, 'online');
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
          const db = await dbStore.read();
          const call = db.calls.find((c) => c.id === msg.callId);
          if (call && call.participantIds.includes(uid) && call.participantIds.includes(msg.targetUid)) {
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
          await dbStore.mutate((db) => {
            const profile = db.user_profiles.find((p) => p.uid === uid);
            if (profile) profile.presence = 'offline';
          });
          await broadcastPresence(uid, 'offline');
        }
      }
    });
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.info(`Nidaa server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
