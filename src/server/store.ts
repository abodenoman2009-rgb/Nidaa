import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PoolClient } from 'pg';
import { getPgPool, isPostgresConfigured, withPgTransaction } from '../db/pool.ts';
import { ensurePostgresSchema } from '../db/postgres-schema.ts';
import {
  canTransitionCallStatus,
  deriveFallbackUsername,
  makePairId,
  validateDisplayName,
  validateUsername,
} from '../shared/validation.ts';
import type {
  BlockedUserRecord,
  CallAllowPolicy,
  CallRecord,
  CallStatus,
  CallType,
  ConversationRecord,
  DeviceRecord,
  FriendshipRecord,
  MessageRecord,
  MessageType,
  PresenceStatus,
  SessionSummary,
  UserAccount,
  UserPublicProfile,
} from '../shared/types.ts';

export interface StoredUserRow {
  uid: string;
  email: string;
  passwordHash: string | null;
  emailVerified: boolean;
  authProvider: 'password' | 'google';
  createdAt: string;
  updatedAt: string;
}

export interface StoredProfileRow {
  uid: string;
  username: string;
  displayName: string;
  avatarUrl: string;
  presence: PresenceStatus;
  allowCallsFrom: CallAllowPolicy;
  showOnlineStatus: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface StoredFriendshipRow {
  id: string;
  userIds: [string, string];
  requesterUid: string;
  recipientUid: string;
  status: 'pending' | 'accepted';
  createdAt: string;
  updatedAt: string;
}

export interface StoredBlockedRow {
  ownerUid: string;
  blockedUid: string;
  createdAt: string;
}

export interface StoredConversationRow {
  id: string;
  participantIds: [string, string];
  lastMessageText: string;
  lastMessageAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StoredMessageRow {
  id: string;
  conversationId: string;
  senderUid: string;
  type: MessageType;
  text: string;
  attachmentUrl?: string;
  attachmentName?: string;
  attachmentMime?: string;
  createdAt: string;
}

export interface StoredCallRow {
  id: string;
  roomName: string;
  callerUid: string;
  calleeUid: string;
  participantIds: [string, string];
  callType: CallType;
  status: CallStatus;
  startedAt: string | null;
  endedAt: string | null;
  durationSeconds: number;
  createdAt: string;
  updatedAt: string;
}

export interface StoredCallParticipantRow {
  callId: string;
  uid: string;
  role: 'caller' | 'callee' | 'participant';
  joinedAt: string | null;
  leftAt: string | null;
}

export interface StoredDeviceRow {
  id: string;
  ownerUid: string;
  platform: string;
  label: string;
  lastActiveAt: string;
  createdAt: string;
}

export interface StoredPushSubRow {
  id: string;
  ownerUid: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  createdAt: string;
}

export interface StoredSessionRow {
  id: string;
  ownerUid: string;
  tokenHash: string;
  userAgent: string;
  ipAddress: string;
  revoked: boolean;
  expiresAt: string;
  lastActiveAt: string;
  createdAt: string;
}

export interface StoredNotificationRow {
  id: string;
  recipientUid: string;
  type: 'incoming_call' | 'missed_call' | 'new_message' | 'friend_request';
  title: string;
  body: string;
  read: boolean;
  createdAt: string;
}

export interface StoredTokenRow {
  id: string;
  uid: string;
  email: string;
  purpose: 'verify_email' | 'reset_password';
  codeHash: string;
  expiresAt: string;
  used: boolean;
  createdAt: string;
}

export interface StoredUploadRow {
  id: string;
  ownerUid: string;
  conversationId: string | null;
  isAvatar: boolean;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  diskName: string;
  createdAt: string;
}

export interface DatabaseSnapshot {
  users: StoredUserRow[];
  user_profiles: StoredProfileRow[];
  friendships: StoredFriendshipRow[];
  blocked_users: StoredBlockedRow[];
  conversations: StoredConversationRow[];
  messages: StoredMessageRow[];
  calls: StoredCallRow[];
  call_participants: StoredCallParticipantRow[];
  devices: StoredDeviceRow[];
  push_subscriptions: StoredPushSubRow[];
  sessions: StoredSessionRow[];
  notifications: StoredNotificationRow[];
  verification_tokens: StoredTokenRow[];
  uploaded_files: StoredUploadRow[];
}

const EMPTY_DB: DatabaseSnapshot = {
  users: [],
  user_profiles: [],
  friendships: [],
  blocked_users: [],
  conversations: [],
  messages: [],
  calls: [],
  call_participants: [],
  devices: [],
  push_subscriptions: [],
  sessions: [],
  notifications: [],
  verification_tokens: [],
  uploaded_files: [],
};

const DATA_DIR = path.resolve(process.cwd(), '.data');
const DB_FILE = path.join(DATA_DIR, 'nidaa-db.json');

export function isPostgresMode(): boolean {
  return isPostgresConfigured();
}

export class DomainError extends Error {
  constructor(public readonly code: string) {
    super(code);
  }
}

let writeQueue: Promise<unknown> = Promise.resolve();

export function migrateLegacySnapshot(snapshot: DatabaseSnapshot): DatabaseSnapshot {
  const usedUsernames = new Set<string>();
  const userByUid = new Map(snapshot.users.map((u) => [u.uid, u]));

  snapshot.user_profiles = snapshot.user_profiles.map((rawProfile) => {
    const legacy = rawProfile as StoredProfileRow & { publicId?: string };
    const existingValid = legacy.username ? validateUsername(legacy.username) : null;
    if (existingValid && !usedUsernames.has(existingValid)) {
      usedUsernames.add(existingValid);
      const { publicId: _drop, ...rest } = legacy;
      return { ...rest, username: existingValid };
    }

    const emailSeed = userByUid.get(legacy.uid)?.email?.split('@')[0] || '';
    const seed = emailSeed || legacy.displayName || legacy.publicId || legacy.uid;
    let candidate = deriveFallbackUsername(seed);
    let counter = 1;
    while (usedUsernames.has(candidate)) {
      candidate = deriveFallbackUsername(seed, `_${counter}`);
      counter += 1;
    }
    usedUsernames.add(candidate);
    const { publicId: _drop, ...rest } = legacy;
    return { ...rest, username: candidate };
  });

  return snapshot;
}

function loadLocalSnapshot(): DatabaseSnapshot {
  try {
    if (!fs.existsSync(DB_FILE)) {
      return structuredClone(EMPTY_DB);
    }
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    const parsed = JSON.parse(raw) as Partial<DatabaseSnapshot>;
    return migrateLegacySnapshot({
      ...structuredClone(EMPTY_DB),
      ...parsed,
    });
  } catch {
    return structuredClone(EMPTY_DB);
  }
}

function saveLocalSnapshot(snapshot: DatabaseSnapshot): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmpFile = `${DB_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
  fs.renameSync(tmpFile, DB_FILE);
}

async function mutateLocal<T>(mutator: (db: DatabaseSnapshot) => T | Promise<T>): Promise<T> {
  const run = writeQueue.then(async () => {
    const db = loadLocalSnapshot();
    const result = await mutator(db);
    saveLocalSnapshot(db);
    return result;
  });
  writeQueue = run.catch(() => undefined);
  return run;
}

function toIso(val: unknown): string {
  if (val instanceof Date) return val.toISOString();
  if (typeof val === 'string') return val;
  return new Date().toISOString();
}

function toNullableIso(val: unknown): string | null {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString();
  return String(val);
}

function mapPgProfile(row: Record<string, any>): StoredProfileRow {
  return {
    uid: String(row.uid),
    username: String(row.username),
    displayName: String(row.display_name),
    avatarUrl: String(row.avatar_url),
    presence: row.presence as PresenceStatus,
    allowCallsFrom: row.allow_calls_from as CallAllowPolicy,
    showOnlineStatus: Boolean(row.show_online_status),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function mapPgUser(row: Record<string, any>): StoredUserRow {
  return {
    uid: String(row.uid),
    email: String(row.email),
    passwordHash: row.password_hash ? String(row.password_hash) : null,
    emailVerified: Boolean(row.email_verified),
    authProvider: row.auth_provider as 'password' | 'google',
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

async function ensurePgReady() {
  const pool = getPgPool();
  await ensurePostgresSchema(pool);
  return pool;
}

async function pgIsFriend(clientOrPool: PoolClient | ReturnType<typeof getPgPool>, uidA: string, uidB: string): Promise<boolean> {
  const pairId = makePairId(uidA, uidB);
  const res = await clientOrPool.query<{ status: string }>(
    'SELECT status FROM friendships WHERE id = $1 LIMIT 1',
    [pairId]
  );
  return res.rows[0]?.status === 'accepted';
}

export const dbStore = {
  toPublicProfile(profile: StoredProfileRow, _viewerIsFriend = true): UserPublicProfile {
    return {
      uid: profile.uid,
      username: profile.username,
      displayName: profile.displayName,
      avatarUrl: profile.avatarUrl,
      presence: profile.showOnlineStatus ? profile.presence : 'offline',
      allowCallsFrom: profile.allowCallsFrom,
      showOnlineStatus: profile.showOnlineStatus,
      createdAt: profile.createdAt,
      updatedAt: profile.updatedAt,
    };
  },

  toUserAccount(user: StoredUserRow, profile: StoredProfileRow): UserAccount {
    return {
      uid: user.uid,
      username: profile.username,
      email: user.email,
      emailVerified: user.emailVerified,
      authProvider: user.authProvider,
      displayName: profile.displayName,
      avatarUrl: profile.avatarUrl,
      presence: profile.presence,
      allowCallsFrom: profile.allowCallsFrom,
      showOnlineStatus: profile.showOnlineStatus,
      createdAt: user.createdAt,
      updatedAt: profile.updatedAt,
    };
  },

  async checkDatabaseHealth(): Promise<{ ok: boolean; mode: 'postgres' | 'local' }> {
    if (!isPostgresMode()) {
      return { ok: true, mode: 'local' };
    }
    const pool = await ensurePgReady();
    await pool.query('SELECT 1');
    return { ok: true, mode: 'postgres' };
  },

  async resolveSession(tokenHash: string): Promise<{
    session: StoredSessionRow;
    user: StoredUserRow;
    profile: StoredProfileRow;
  } | null> {
    if (!isPostgresMode()) {
      const db = loadLocalSnapshot();
      const session = db.sessions.find(
        (s) => s.tokenHash === tokenHash && !s.revoked && Date.parse(s.expiresAt) > Date.now()
      );
      if (!session) return null;
      const user = db.users.find((u) => u.uid === session.ownerUid);
      const profile = db.user_profiles.find((p) => p.uid === session.ownerUid);
      if (!user || !profile) return null;
      return { session, user, profile };
    }

    const pool = await ensurePgReady();
    const res = await pool.query<Record<string, any>>(
      `SELECT
         s.id AS s_id, s.owner_uid AS s_owner_uid, s.token_hash AS s_token_hash,
         s.user_agent AS s_user_agent, s.ip_address AS s_ip_address,
         s.revoked AS s_revoked, s.expires_at AS s_expires_at,
         s.last_active_at AS s_last_active_at, s.created_at AS s_created_at,
         u.uid AS u_uid, u.email AS u_email, u.password_hash AS u_password_hash,
         u.email_verified AS u_email_verified, u.auth_provider AS u_auth_provider,
         u.created_at AS u_created_at, u.updated_at AS u_updated_at,
         p.uid, p.username, p.display_name, p.avatar_url, p.presence,
         p.allow_calls_from, p.show_online_status, p.created_at, p.updated_at
       FROM sessions s
       JOIN users u ON u.uid = s.owner_uid
       JOIN user_profiles p ON p.uid = s.owner_uid
       WHERE s.token_hash = $1 AND s.revoked = FALSE AND s.expires_at > NOW()
       LIMIT 1`,
      [tokenHash]
    );
    const r = res.rows[0];
    if (!r) return null;

    return {
      session: {
        id: String(r.s_id),
        ownerUid: String(r.s_owner_uid),
        tokenHash: String(r.s_token_hash),
        userAgent: String(r.s_user_agent),
        ipAddress: String(r.s_ip_address),
        revoked: Boolean(r.s_revoked),
        expiresAt: toIso(r.s_expires_at),
        lastActiveAt: toIso(r.s_last_active_at),
        createdAt: toIso(r.s_created_at),
      },
      user: {
        uid: String(r.u_uid),
        email: String(r.u_email),
        passwordHash: r.u_password_hash ? String(r.u_password_hash) : null,
        emailVerified: Boolean(r.u_email_verified),
        authProvider: r.u_auth_provider as 'password' | 'google',
        createdAt: toIso(r.u_created_at),
        updatedAt: toIso(r.u_updated_at),
      },
      profile: mapPgProfile(r),
    };
  },

  async getAccountSummary(
    uid: string,
    currentSessionId: string
  ): Promise<{
    user: UserAccount;
    sessions: SessionSummary[];
    devices: DeviceRecord[];
    notifications: StoredNotificationRow[];
  } | null> {
    if (!isPostgresMode()) {
      const db = loadLocalSnapshot();
      const user = db.users.find((u) => u.uid === uid);
      const profile = db.user_profiles.find((p) => p.uid === uid);
      if (!user || !profile) return null;
      return {
        user: this.toUserAccount(user, profile),
        sessions: db.sessions
          .filter((s) => s.ownerUid === uid && !s.revoked && Date.parse(s.expiresAt) > Date.now())
          .map((s) => ({
            id: s.id,
            userAgent: s.userAgent,
            ipAddress: s.ipAddress,
            current: s.id === currentSessionId,
            createdAt: s.createdAt,
            lastActiveAt: s.lastActiveAt,
          })),
        devices: db.devices.filter((d) => d.ownerUid === uid),
        notifications: db.notifications
          .filter((n) => n.recipientUid === uid)
          .slice(-20)
          .reverse(),
      };
    }

    const pool = await ensurePgReady();
    const [userRes, sessRes, devRes, notifRes] = await Promise.all([
      pool.query<Record<string, any>>(
        `SELECT u.uid, u.email, u.password_hash, u.email_verified, u.auth_provider,
                u.created_at AS u_created_at, u.updated_at AS u_updated_at,
                p.username, p.display_name, p.avatar_url, p.presence,
                p.allow_calls_from, p.show_online_status, p.created_at, p.updated_at
         FROM users u
         JOIN user_profiles p ON p.uid = u.uid
         WHERE u.uid = $1
         LIMIT 1`,
        [uid]
      ),
      pool.query<Record<string, any>>(
        `SELECT id, user_agent, ip_address, created_at, last_active_at
         FROM sessions
         WHERE owner_uid = $1 AND revoked = FALSE AND expires_at > NOW()
         ORDER BY last_active_at DESC`,
        [uid]
      ),
      pool.query<Record<string, any>>(
        `SELECT id, owner_uid, platform, label, last_active_at, created_at
         FROM devices
         WHERE owner_uid = $1
         ORDER BY last_active_at DESC`,
        [uid]
      ),
      pool.query<Record<string, any>>(
        `SELECT id, recipient_uid, type, title, body, read, created_at
         FROM notifications
         WHERE recipient_uid = $1
         ORDER BY created_at DESC
         LIMIT 20`,
        [uid]
      ),
    ]);

    const row = userRes.rows[0];
    if (!row) return null;

    const userRow: StoredUserRow = {
      uid: String(row.uid),
      email: String(row.email),
      passwordHash: row.password_hash ? String(row.password_hash) : null,
      emailVerified: Boolean(row.email_verified),
      authProvider: row.auth_provider as 'password' | 'google',
      createdAt: toIso(row.u_created_at),
      updatedAt: toIso(row.u_updated_at),
    };
    const profileRow = mapPgProfile(row);

    return {
      user: this.toUserAccount(userRow, profileRow),
      sessions: sessRes.rows.map((s) => ({
        id: String(s.id),
        userAgent: String(s.user_agent),
        ipAddress: String(s.ip_address),
        current: String(s.id) === currentSessionId,
        createdAt: toIso(s.created_at),
        lastActiveAt: toIso(s.last_active_at),
      })),
      devices: devRes.rows.map((d) => ({
        id: String(d.id),
        ownerUid: String(d.owner_uid),
        platform: String(d.platform),
        label: String(d.label),
        lastActiveAt: toIso(d.last_active_at),
        createdAt: toIso(d.created_at),
      })),
      notifications: notifRes.rows.map((n) => ({
        id: String(n.id),
        recipientUid: String(n.recipient_uid),
        type: n.type as StoredNotificationRow['type'],
        title: String(n.title),
        body: String(n.body),
        read: Boolean(n.read),
        createdAt: toIso(n.created_at),
      })),
    };
  },

  async registerPasswordUser(input: {
    uid: string;
    email: string;
    username: string;
    displayName: string;
    passwordHash: string;
    avatarUrl: string;
    tokenId: string;
    codeHash: string;
    expiresAt: string;
    now: string;
  }): Promise<void> {
    if (!isPostgresMode()) {
      await mutateLocal((db) => {
        if (db.users.some((u) => u.email === input.email)) {
          throw new DomainError('EMAIL_ALREADY_EXISTS');
        }
        if (db.user_profiles.some((p) => p.username.toLowerCase() === input.username)) {
          throw new DomainError('USERNAME_ALREADY_EXISTS');
        }
        db.users.push({
          uid: input.uid,
          email: input.email,
          passwordHash: input.passwordHash,
          emailVerified: false,
          authProvider: 'password',
          createdAt: input.now,
          updatedAt: input.now,
        });
        db.user_profiles.push({
          uid: input.uid,
          username: input.username,
          displayName: input.displayName,
          avatarUrl: input.avatarUrl,
          presence: 'offline',
          allowCallsFrom: 'everyone',
          showOnlineStatus: true,
          createdAt: input.now,
          updatedAt: input.now,
        });
        db.verification_tokens.push({
          id: input.tokenId,
          uid: input.uid,
          email: input.email,
          purpose: 'verify_email',
          codeHash: input.codeHash,
          expiresAt: input.expiresAt,
          used: false,
          createdAt: input.now,
        });
      });
      return;
    }

    await ensurePgReady();
    await withPgTransaction(async (client) => {
      const emailCheck = await client.query('SELECT 1 FROM users WHERE LOWER(email) = $1 LIMIT 1', [
        input.email,
      ]);
      if (emailCheck.rowCount && emailCheck.rowCount > 0) {
        throw new DomainError('EMAIL_ALREADY_EXISTS');
      }

      const usernameCheck = await client.query(
        'SELECT 1 FROM user_profiles WHERE LOWER(username) = $1 LIMIT 1',
        [input.username]
      );
      if (usernameCheck.rowCount && usernameCheck.rowCount > 0) {
        throw new DomainError('USERNAME_ALREADY_EXISTS');
      }

      await client.query(
        `INSERT INTO users (uid, email, password_hash, email_verified, auth_provider, created_at, updated_at)
         VALUES ($1, $2, $3, FALSE, 'password', $4, $4)`,
        [input.uid, input.email, input.passwordHash, input.now]
      );
      await client.query(
        `INSERT INTO user_profiles
         (uid, username, display_name, avatar_url, presence, allow_calls_from, show_online_status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'offline', 'everyone', TRUE, $5, $5)`,
        [input.uid, input.username, input.displayName, input.avatarUrl, input.now]
      );
      await client.query(
        `INSERT INTO verification_tokens (id, uid, email, purpose, code_hash, expires_at, used, created_at)
         VALUES ($1, $2, $3, 'verify_email', $4, $5, FALSE, $6)`,
        [input.tokenId, input.uid, input.email, input.codeHash, input.expiresAt, input.now]
      );
    });
  },

  async issueVerificationToken(input: {
    email: string;
    purpose: 'verify_email' | 'reset_password';
    onlyUnverified?: boolean;
    codeHash: string;
    expiresAt: string;
    now: string;
  }): Promise<boolean> {
    if (!isPostgresMode()) {
      return mutateLocal((db) => {
        const user = db.users.find(
          (u) => u.email === input.email && (!input.onlyUnverified || !u.emailVerified)
        );
        if (!user) return false;
        for (const t of db.verification_tokens) {
          if (t.uid === user.uid && t.purpose === input.purpose) t.used = true;
        }
        db.verification_tokens.push({
          id: `vt_${crypto.randomUUID()}`,
          uid: user.uid,
          email: input.email,
          purpose: input.purpose,
          codeHash: input.codeHash,
          expiresAt: input.expiresAt,
          used: false,
          createdAt: input.now,
        });
        return true;
      });
    }

    await ensurePgReady();
    return withPgTransaction(async (client) => {
      const userRes = await client.query<{ uid: string; email_verified: boolean }>(
        'SELECT uid, email_verified FROM users WHERE LOWER(email) = $1 LIMIT 1',
        [input.email]
      );
      const user = userRes.rows[0];
      if (!user || (input.onlyUnverified && user.email_verified)) {
        return false;
      }
      await client.query(
        'UPDATE verification_tokens SET used = TRUE WHERE uid = $1 AND purpose = $2 AND used = FALSE',
        [user.uid, input.purpose]
      );
      await client.query(
        `INSERT INTO verification_tokens (id, uid, email, purpose, code_hash, expires_at, used, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, FALSE, $7)`,
        [
          `vt_${crypto.randomUUID()}`,
          user.uid,
          input.email,
          input.purpose,
          input.codeHash,
          input.expiresAt,
          input.now,
        ]
      );
      return true;
    });
  },

  async verifyEmailCode(email: string, codeHash: string, now: string): Promise<UserAccount | null> {
    if (!isPostgresMode()) {
      return mutateLocal((db) => {
        const tokenRow = db.verification_tokens.find(
          (t) =>
            t.email === email &&
            t.purpose === 'verify_email' &&
            !t.used &&
            t.codeHash === codeHash &&
            Date.parse(t.expiresAt) > Date.now()
        );
        if (!tokenRow) return null;
        tokenRow.used = true;
        const user = db.users.find((u) => u.uid === tokenRow.uid);
        const profile = db.user_profiles.find((p) => p.uid === tokenRow.uid);
        if (!user || !profile) return null;
        user.emailVerified = true;
        user.updatedAt = now;
        return this.toUserAccount(user, profile);
      });
    }

    await ensurePgReady();
    return withPgTransaction(async (client) => {
      const tokRes = await client.query<{ id: string; uid: string }>(
        `SELECT id, uid FROM verification_tokens
         WHERE email = $1 AND purpose = 'verify_email' AND used = FALSE
           AND code_hash = $2 AND expires_at > NOW()
         ORDER BY created_at DESC LIMIT 1`,
        [email, codeHash]
      );
      const tok = tokRes.rows[0];
      if (!tok) return null;

      await client.query('UPDATE verification_tokens SET used = TRUE WHERE id = $1', [tok.id]);
      await client.query('UPDATE users SET email_verified = TRUE, updated_at = $1 WHERE uid = $2', [
        now,
        tok.uid,
      ]);

      const fullRes = await client.query<Record<string, any>>(
        `SELECT u.uid, u.email, u.password_hash, u.email_verified, u.auth_provider,
                u.created_at AS u_created_at, u.updated_at AS u_updated_at,
                p.username, p.display_name, p.avatar_url, p.presence,
                p.allow_calls_from, p.show_online_status, p.created_at, p.updated_at
         FROM users u
         JOIN user_profiles p ON p.uid = u.uid
         WHERE u.uid = $1 LIMIT 1`,
        [tok.uid]
      );
      const row = fullRes.rows[0];
      if (!row) return null;
      return this.toUserAccount(
        {
          uid: String(row.uid),
          email: String(row.email),
          passwordHash: row.password_hash ? String(row.password_hash) : null,
          emailVerified: Boolean(row.email_verified),
          authProvider: row.auth_provider as 'password' | 'google',
          createdAt: toIso(row.u_created_at),
          updatedAt: toIso(row.u_updated_at),
        },
        mapPgProfile(row)
      );
    });
  },

  async findUserForLogin(email: string): Promise<{
    user: StoredUserRow;
    profile: StoredProfileRow;
  } | null> {
    if (!isPostgresMode()) {
      const db = loadLocalSnapshot();
      const user = db.users.find((u) => u.email === email);
      if (!user) return null;
      const profile = db.user_profiles.find((p) => p.uid === user.uid);
      if (!profile) return null;
      return { user, profile };
    }

    const pool = await ensurePgReady();
    const res = await pool.query<Record<string, any>>(
      `SELECT u.uid AS u_uid, u.email, u.password_hash, u.email_verified, u.auth_provider,
              u.created_at AS u_created_at, u.updated_at AS u_updated_at,
              p.uid, p.username, p.display_name, p.avatar_url, p.presence,
              p.allow_calls_from, p.show_online_status, p.created_at, p.updated_at
       FROM users u
       JOIN user_profiles p ON p.uid = u.uid
       WHERE LOWER(u.email) = $1 LIMIT 1`,
      [email]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      user: {
        uid: String(row.u_uid),
        email: String(row.email),
        passwordHash: row.password_hash ? String(row.password_hash) : null,
        emailVerified: Boolean(row.email_verified),
        authProvider: row.auth_provider as 'password' | 'google',
        createdAt: toIso(row.u_created_at),
        updatedAt: toIso(row.u_updated_at),
      },
      profile: mapPgProfile(row),
    };
  },

  async findOrCreateGoogleUser(input: {
    uid: string;
    email: string;
    displayName: string;
    avatarUrl: string;
    now: string;
  }): Promise<UserAccount> {
    if (!isPostgresMode()) {
      return mutateLocal((db) => {
        let user = db.users.find((u) => u.email === input.email || u.uid === input.uid);
        if (!user) {
          user = {
            uid: input.uid,
            email: input.email,
            passwordHash: null,
            emailVerified: true,
            authProvider: 'google',
            createdAt: input.now,
            updatedAt: input.now,
          };
          db.users.push(user);
        } else {
          user.emailVerified = true;
          user.updatedAt = input.now;
        }

        let profile = db.user_profiles.find((p) => p.uid === user!.uid);
        if (!profile) {
          const seed = input.email.split('@')[0] || input.displayName || user.uid;
          let username = deriveFallbackUsername(seed);
          let suffix = 1;
          while (db.user_profiles.some((p) => p.username.toLowerCase() === username)) {
            username = deriveFallbackUsername(seed, `_${suffix}`);
            suffix += 1;
          }
          profile = {
            uid: user.uid,
            username,
            displayName: input.displayName,
            avatarUrl: input.avatarUrl,
            presence: 'offline',
            allowCallsFrom: 'everyone',
            showOnlineStatus: true,
            createdAt: input.now,
            updatedAt: input.now,
          };
          db.user_profiles.push(profile);
        }
        return this.toUserAccount(user, profile);
      });
    }

    await ensurePgReady();
    return withPgTransaction(async (client) => {
      const existingUserRes = await client.query<Record<string, any>>(
        'SELECT * FROM users WHERE LOWER(email) = $1 OR uid = $2 LIMIT 1',
        [input.email, input.uid]
      );
      let userRow: StoredUserRow;
      if (existingUserRes.rows[0]) {
        const updatedUser = await client.query<Record<string, any>>(
          'UPDATE users SET email_verified = TRUE, updated_at = $1 WHERE uid = $2 RETURNING *',
          [input.now, existingUserRes.rows[0].uid]
        );
        userRow = mapPgUser(updatedUser.rows[0]!);
      } else {
        const insertedUser = await client.query<Record<string, any>>(
          `INSERT INTO users (uid, email, password_hash, email_verified, auth_provider, created_at, updated_at)
           VALUES ($1, $2, NULL, TRUE, 'google', $3, $3)
           RETURNING *`,
          [input.uid, input.email, input.now]
        );
        userRow = mapPgUser(insertedUser.rows[0]!);
      }

      const existingProfileRes = await client.query<Record<string, any>>(
        'SELECT * FROM user_profiles WHERE uid = $1 LIMIT 1',
        [userRow.uid]
      );
      let profileRow: StoredProfileRow;
      if (existingProfileRes.rows[0]) {
        profileRow = mapPgProfile(existingProfileRes.rows[0]);
      } else {
        const seed = input.email.split('@')[0] || input.displayName || userRow.uid;
        let username = deriveFallbackUsername(seed);
        let suffix = 1;
        while (true) {
          const check = await client.query(
            'SELECT 1 FROM user_profiles WHERE LOWER(username) = $1 LIMIT 1',
            [username]
          );
          if (!check.rowCount || check.rowCount === 0) break;
          username = deriveFallbackUsername(seed, `_${suffix}`);
          suffix += 1;
        }
        const insertedProfile = await client.query<Record<string, any>>(
          `INSERT INTO user_profiles
           (uid, username, display_name, avatar_url, presence, allow_calls_from, show_online_status, created_at, updated_at)
           VALUES ($1, $2, $3, $4, 'offline', 'everyone', TRUE, $5, $5)
           RETURNING *`,
          [userRow.uid, username, input.displayName, input.avatarUrl, input.now]
        );
        profileRow = mapPgProfile(insertedProfile.rows[0]!);
      }

      return this.toUserAccount(userRow, profileRow);
    });
  },

  async resetPasswordWithCode(
    email: string,
    codeHash: string,
    newPasswordHash: string,
    now: string
  ): Promise<string | null> {
    if (!isPostgresMode()) {
      return mutateLocal((db) => {
        const tokenRow = db.verification_tokens.find(
          (t) =>
            t.email === email &&
            t.purpose === 'reset_password' &&
            !t.used &&
            t.codeHash === codeHash &&
            Date.parse(t.expiresAt) > Date.now()
        );
        if (!tokenRow) return null;
        tokenRow.used = true;
        const user = db.users.find((u) => u.uid === tokenRow.uid);
        if (!user) return null;
        user.passwordHash = newPasswordHash;
        user.emailVerified = true;
        user.updatedAt = now;
        for (const s of db.sessions) {
          if (s.ownerUid === user.uid) s.revoked = true;
        }
        return user.uid;
      });
    }

    await ensurePgReady();
    return withPgTransaction(async (client) => {
      const tokRes = await client.query<{ id: string; uid: string }>(
        `SELECT id, uid FROM verification_tokens
         WHERE email = $1 AND purpose = 'reset_password' AND used = FALSE
           AND code_hash = $2 AND expires_at > NOW()
         ORDER BY created_at DESC LIMIT 1`,
        [email, codeHash]
      );
      const tok = tokRes.rows[0];
      if (!tok) return null;

      await client.query('UPDATE verification_tokens SET used = TRUE WHERE id = $1', [tok.id]);
      await client.query(
        'UPDATE users SET password_hash = $1, email_verified = TRUE, updated_at = $2 WHERE uid = $3',
        [newPasswordHash, now, tok.uid]
      );
      await client.query('UPDATE sessions SET revoked = TRUE WHERE owner_uid = $1', [tok.uid]);
      return tok.uid;
    });
  },

  async createSessionAndUpsertDevice(input: {
    sessionId: string;
    uid: string;
    tokenHash: string;
    userAgent: string;
    ipAddress: string;
    expiresAt: string;
    deviceId: string;
    platform: string;
    label: string;
    now: string;
  }): Promise<void> {
    if (!isPostgresMode()) {
      await mutateLocal((db) => {
        db.sessions.push({
          id: input.sessionId,
          ownerUid: input.uid,
          tokenHash: input.tokenHash,
          userAgent: input.userAgent,
          ipAddress: input.ipAddress,
          revoked: false,
          expiresAt: input.expiresAt,
          lastActiveAt: input.now,
          createdAt: input.now,
        });
        const existingDevice = db.devices.find(
          (d) => d.id === input.deviceId && d.ownerUid === input.uid
        );
        if (existingDevice) {
          existingDevice.lastActiveAt = input.now;
        } else {
          db.devices.push({
            id: input.deviceId,
            ownerUid: input.uid,
            platform: input.platform,
            label: input.label,
            lastActiveAt: input.now,
            createdAt: input.now,
          });
        }
      });
      return;
    }

    await ensurePgReady();
    await withPgTransaction(async (client) => {
      await client.query(
        `INSERT INTO sessions (id, owner_uid, token_hash, user_agent, ip_address, revoked, expires_at, last_active_at, created_at)
         VALUES ($1, $2, $3, $4, $5, FALSE, $6, $7, $7)`,
        [
          input.sessionId,
          input.uid,
          input.tokenHash,
          input.userAgent,
          input.ipAddress,
          input.expiresAt,
          input.now,
        ]
      );
      await client.query(
        `INSERT INTO devices (id, owner_uid, platform, label, last_active_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $5)
         ON CONFLICT (id) DO UPDATE SET last_active_at = EXCLUDED.last_active_at`,
        [input.deviceId, input.uid, input.platform, input.label, input.now]
      );
    });
  },

  async revokeSessionById(uid: string, sessionId: string): Promise<boolean> {
    if (!isPostgresMode()) {
      return mutateLocal((db) => {
        const s = db.sessions.find((item) => item.id === sessionId && item.ownerUid === uid);
        if (!s) return false;
        s.revoked = true;
        return true;
      });
    }

    const pool = await ensurePgReady();
    const res = await pool.query(
      'UPDATE sessions SET revoked = TRUE WHERE id = $1 AND owner_uid = $2',
      [sessionId, uid]
    );
    return Boolean(res.rowCount && res.rowCount > 0);
  },

  async revokeAllUserSessions(uid: string): Promise<void> {
    if (!isPostgresMode()) {
      await mutateLocal((db) => {
        for (const s of db.sessions) {
          if (s.ownerUid === uid) s.revoked = true;
        }
        const profile = db.user_profiles.find((p) => p.uid === uid);
        if (profile) profile.presence = 'offline';
      });
      return;
    }

    await ensurePgReady();
    await withPgTransaction(async (client) => {
      await client.query('UPDATE sessions SET revoked = TRUE WHERE owner_uid = $1', [uid]);
      await client.query("UPDATE user_profiles SET presence = 'offline' WHERE uid = $1", [uid]);
    });
  },

  async updateUserProfile(
    uid: string,
    patch: {
      displayName?: string;
      username?: string;
      avatarUrl?: string;
      allowCallsFrom?: CallAllowPolicy;
      showOnlineStatus?: boolean;
    },
    now: string
  ): Promise<{ user: UserAccount; peerUidsToNotify: string[] } | null> {
    if (!isPostgresMode()) {
      return mutateLocal((db) => {
        const user = db.users.find((u) => u.uid === uid);
        const profile = db.user_profiles.find((p) => p.uid === uid);
        if (!user || !profile) return null;

        if (typeof patch.displayName === 'string') {
          const validName = validateDisplayName(patch.displayName);
          if (!validName) throw new DomainError('INVALID_DISPLAY_NAME');
          profile.displayName = validName;
        }
        if (typeof patch.username === 'string') {
          const validUsername = validateUsername(patch.username);
          if (!validUsername) throw new DomainError('INVALID_USERNAME');
          const taken = db.user_profiles.some(
            (p) => p.uid !== uid && p.username.toLowerCase() === validUsername
          );
          if (taken) throw new DomainError('USERNAME_ALREADY_EXISTS');
          profile.username = validUsername;
        }
        if (typeof patch.avatarUrl === 'string') {
          const avatar = patch.avatarUrl.trim();
          if (avatar.startsWith('/src/assets/images/') || avatar.startsWith('/api/uploads/')) {
            profile.avatarUrl = avatar;
          }
        }
        if (patch.allowCallsFrom === 'everyone' || patch.allowCallsFrom === 'friends') {
          profile.allowCallsFrom = patch.allowCallsFrom;
        }
        if (typeof patch.showOnlineStatus === 'boolean') {
          profile.showOnlineStatus = patch.showOnlineStatus;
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
        return {
          user: this.toUserAccount(user, profile),
          peerUidsToNotify: [...peerSet],
        };
      });
    }

    await ensurePgReady();
    return withPgTransaction(async (client) => {
      const res = await client.query<Record<string, any>>(
        `SELECT u.uid AS u_uid, u.email, u.password_hash, u.email_verified, u.auth_provider,
                u.created_at AS u_created_at, u.updated_at AS u_updated_at,
                p.*
         FROM users u
         JOIN user_profiles p ON p.uid = u.uid
         WHERE u.uid = $1 LIMIT 1`,
        [uid]
      );
      const row = res.rows[0];
      if (!row) return null;

      let displayName = String(row.display_name);
      let username = String(row.username);
      let avatarUrl = String(row.avatar_url);
      let allowCallsFrom = row.allow_calls_from as CallAllowPolicy;
      let showOnlineStatus = Boolean(row.show_online_status);

      if (typeof patch.displayName === 'string') {
        const validName = validateDisplayName(patch.displayName);
        if (!validName) throw new DomainError('INVALID_DISPLAY_NAME');
        displayName = validName;
      }
      if (typeof patch.username === 'string') {
        const validUsername = validateUsername(patch.username);
        if (!validUsername) throw new DomainError('INVALID_USERNAME');
        const takenRes = await client.query(
          'SELECT 1 FROM user_profiles WHERE uid <> $1 AND LOWER(username) = $2 LIMIT 1',
          [uid, validUsername]
        );
        if (takenRes.rowCount && takenRes.rowCount > 0) {
          throw new DomainError('USERNAME_ALREADY_EXISTS');
        }
        username = validUsername;
      }
      if (typeof patch.avatarUrl === 'string') {
        const avatar = patch.avatarUrl.trim();
        if (avatar.startsWith('/src/assets/images/') || avatar.startsWith('/api/uploads/')) {
          avatarUrl = avatar;
        }
      }
      if (patch.allowCallsFrom === 'everyone' || patch.allowCallsFrom === 'friends') {
        allowCallsFrom = patch.allowCallsFrom;
      }
      if (typeof patch.showOnlineStatus === 'boolean') {
        showOnlineStatus = patch.showOnlineStatus;
      }

      const updatedProfileRes = await client.query<Record<string, any>>(
        `UPDATE user_profiles
         SET display_name = $1, username = $2, avatar_url = $3,
             allow_calls_from = $4, show_online_status = $5, updated_at = $6
         WHERE uid = $7
         RETURNING *`,
        [displayName, username, avatarUrl, allowCallsFrom, showOnlineStatus, now, uid]
      );

      const peersRes = await client.query<{ peer_uid: string }>(
        `SELECT CASE WHEN requester_uid = $1 THEN recipient_uid ELSE requester_uid END AS peer_uid
         FROM friendships WHERE requester_uid = $1 OR recipient_uid = $1
         UNION
         SELECT CASE WHEN participant_a = $1 THEN participant_b ELSE participant_a END AS peer_uid
         FROM conversations WHERE participant_a = $1 OR participant_b = $1`,
        [uid]
      );

      return {
        user: this.toUserAccount(
          {
            uid: String(row.u_uid),
            email: String(row.email),
            passwordHash: row.password_hash ? String(row.password_hash) : null,
            emailVerified: Boolean(row.email_verified),
            authProvider: row.auth_provider as 'password' | 'google',
            createdAt: toIso(row.u_created_at),
            updatedAt: toIso(row.u_updated_at),
          },
          mapPgProfile(updatedProfileRes.rows[0]!)
        ),
        peerUidsToNotify: peersRes.rows.map((r) => r.peer_uid),
      };
    });
  },

  async checkUsernameAvailability(
    candidate: string,
    excludeUid: string | null
  ): Promise<boolean> {
    if (!isPostgresMode()) {
      const db = loadLocalSnapshot();
      return !db.user_profiles.some(
        (p) => p.uid !== excludeUid && p.username.toLowerCase() === candidate
      );
    }

    const pool = await ensurePgReady();
    const res = await pool.query(
      `SELECT 1 FROM user_profiles
       WHERE LOWER(username) = $1 AND ($2::text IS NULL OR uid <> $2)
       LIMIT 1`,
      [candidate, excludeUid]
    );
    return !res.rowCount || res.rowCount === 0;
  },

  async searchUsersByUsername(uid: string, query: string): Promise<UserPublicProfile[]> {
    if (!isPostgresMode()) {
      const db = loadLocalSnapshot();
      const blockedSet = new Set(
        db.blocked_users
          .filter((b) => b.ownerUid === uid || b.blockedUid === uid)
          .flatMap((b) => [b.ownerUid, b.blockedUid])
      );
      return db.user_profiles
        .filter((p) => p.uid !== uid && !blockedSet.has(p.uid))
        .filter((p) => p.username.toLowerCase() === query)
        .slice(0, 10)
        .map((p) => {
          const isFriend = db.friendships.some(
            (f) => f.status === 'accepted' && f.userIds.includes(uid) && f.userIds.includes(p.uid)
          );
          return this.toPublicProfile(p, isFriend);
        });
    }

    const pool = await ensurePgReady();
    const res = await pool.query<Record<string, any>>(
      `SELECT p.*,
              EXISTS (
                SELECT 1 FROM friendships f
                WHERE f.status = 'accepted'
                  AND ((f.requester_uid = $1 AND f.recipient_uid = p.uid)
                    OR (f.recipient_uid = $1 AND f.requester_uid = p.uid))
              ) AS is_friend
       FROM user_profiles p
       WHERE p.uid <> $1
         AND LOWER(p.username) = $2
         AND NOT EXISTS (
           SELECT 1 FROM blocked_users b
           WHERE (b.owner_uid = $1 AND b.blocked_uid = p.uid)
              OR (b.owner_uid = p.uid AND b.blocked_uid = $1)
         )
       LIMIT 10`,
      [uid, query]
    );
    return res.rows.map((r) => this.toPublicProfile(mapPgProfile(r), Boolean(r.is_friend)));
  },

  async getFriendsAndBlocked(uid: string): Promise<{
    friendships: FriendshipRecord[];
    blocked: BlockedUserRecord[];
  }> {
    if (!isPostgresMode()) {
      const db = loadLocalSnapshot();
      const profileMap = new Map(db.user_profiles.map((p) => [p.uid, p]));
      const friendships = db.friendships
        .filter((f) => f.userIds.includes(uid))
        .map((f) => {
          const peerUid = f.userIds[0] === uid ? f.userIds[1] : f.userIds[0];
          const peerProfile = profileMap.get(peerUid);
          return {
            ...f,
            peer: peerProfile
              ? this.toPublicProfile(peerProfile, f.status === 'accepted')
              : undefined,
          };
        });
      const blocked = db.blocked_users
        .filter((b) => b.ownerUid === uid)
        .map((b) => {
          const peerProfile = profileMap.get(b.blockedUid);
          return {
            ...b,
            peer: peerProfile ? this.toPublicProfile(peerProfile, false) : undefined,
          };
        });
      return { friendships, blocked };
    }

    const pool = await ensurePgReady();
    const [friendsRes, blockedRes] = await Promise.all([
      pool.query<Record<string, any>>(
        `SELECT f.id AS f_id, f.requester_uid, f.recipient_uid, f.status,
                f.created_at AS f_created_at, f.updated_at AS f_updated_at,
                p.*
         FROM friendships f
         JOIN user_profiles p
           ON p.uid = CASE WHEN f.requester_uid = $1 THEN f.recipient_uid ELSE f.requester_uid END
         WHERE f.requester_uid = $1 OR f.recipient_uid = $1
         ORDER BY f.updated_at DESC`,
        [uid]
      ),
      pool.query<Record<string, any>>(
        `SELECT b.owner_uid, b.blocked_uid, b.created_at AS b_created_at, p.*
         FROM blocked_users b
         JOIN user_profiles p ON p.uid = b.blocked_uid
         WHERE b.owner_uid = $1
         ORDER BY b.created_at DESC`,
        [uid]
      ),
    ]);

    return {
      friendships: friendsRes.rows.map((r) => {
        const reqUid = String(r.requester_uid);
        const recUid = String(r.recipient_uid);
        const status = r.status as 'pending' | 'accepted';
        return {
          id: String(r.f_id),
          userIds: [reqUid, recUid].sort() as [string, string],
          requesterUid: reqUid,
          recipientUid: recUid,
          status,
          createdAt: toIso(r.f_created_at),
          updatedAt: toIso(r.f_updated_at),
          peer: this.toPublicProfile(mapPgProfile(r), status === 'accepted'),
        };
      }),
      blocked: blockedRes.rows.map((r) => ({
        ownerUid: String(r.owner_uid),
        blockedUid: String(r.blocked_uid),
        createdAt: toIso(r.b_created_at),
        peer: this.toPublicProfile(mapPgProfile(r), false),
      })),
    };
  },

  async sendFriendRequest(
    uid: string,
    target: { username: string | null; targetUid: string | null },
    now: string
  ): Promise<{
    friendship: StoredFriendshipRow;
    targetUid: string;
    myProfile: StoredProfileRow | null;
    createdNotification: StoredNotificationRow | null;
  }> {
    if (!isPostgresMode()) {
      return mutateLocal((db) => {
        const targetProfile = target.username
          ? db.user_profiles.find((p) => p.username.toLowerCase() === target.username)
          : target.targetUid
            ? db.user_profiles.find((p) => p.uid === target.targetUid)
            : undefined;
        if (!targetProfile) throw new DomainError('USER_NOT_FOUND');
        if (targetProfile.uid === uid) throw new DomainError('CANNOT_ADD_SELF');

        const isBlocked = db.blocked_users.some(
          (b) =>
            (b.ownerUid === uid && b.blockedUid === targetProfile.uid) ||
            (b.ownerUid === targetProfile.uid && b.blockedUid === uid)
        );
        if (isBlocked) throw new DomainError('USER_BLOCKED');

        const pairId = makePairId(uid, targetProfile.uid);
        const myProfile = db.user_profiles.find((p) => p.uid === uid) || null;
        const existing = db.friendships.find((f) => f.id === pairId);
        if (existing) {
          if (existing.status === 'pending' && existing.recipientUid === uid) {
            existing.status = 'accepted';
            existing.updatedAt = now;
          }
          return {
            friendship: existing,
            targetUid: targetProfile.uid,
            myProfile,
            createdNotification: null,
          };
        }

        const created: StoredFriendshipRow = {
          id: pairId,
          userIds: [uid, targetProfile.uid].sort() as [string, string],
          requesterUid: uid,
          recipientUid: targetProfile.uid,
          status: 'pending',
          createdAt: now,
          updatedAt: now,
        };
        db.friendships.push(created);
        const notification: StoredNotificationRow = {
          id: `notif_${crypto.randomUUID()}`,
          recipientUid: targetProfile.uid,
          type: 'friend_request',
          title: myProfile?.displayName || 'Nidaa',
          body: myProfile?.username ? `@${myProfile.username}` : 'Friend request',
          read: false,
          createdAt: now,
        };
        db.notifications.push(notification);
        return {
          friendship: created,
          targetUid: targetProfile.uid,
          myProfile,
          createdNotification: notification,
        };
      });
    }

    await ensurePgReady();
    return withPgTransaction(async (client) => {
      const targetRes = target.username
        ? await client.query<Record<string, any>>(
            'SELECT * FROM user_profiles WHERE LOWER(username) = $1 LIMIT 1',
            [target.username]
          )
        : target.targetUid
          ? await client.query<Record<string, any>>(
              'SELECT * FROM user_profiles WHERE uid = $1 LIMIT 1',
              [target.targetUid]
            )
          : { rows: [] };

      const targetRow = targetRes.rows[0];
      if (!targetRow) throw new DomainError('USER_NOT_FOUND');
      const targetUid = String(targetRow.uid);
      if (targetUid === uid) throw new DomainError('CANNOT_ADD_SELF');

      const blockRes = await client.query(
        `SELECT 1 FROM blocked_users
         WHERE (owner_uid = $1 AND blocked_uid = $2)
            OR (owner_uid = $2 AND blocked_uid = $1)
         LIMIT 1`,
        [uid, targetUid]
      );
      if (blockRes.rowCount && blockRes.rowCount > 0) {
        throw new DomainError('USER_BLOCKED');
      }

      const myProfRes = await client.query<Record<string, any>>(
        'SELECT * FROM user_profiles WHERE uid = $1 LIMIT 1',
        [uid]
      );
      const myProfile = myProfRes.rows[0] ? mapPgProfile(myProfRes.rows[0]) : null;
      const pairId = makePairId(uid, targetUid);

      const existingRes = await client.query<Record<string, any>>(
        'SELECT * FROM friendships WHERE id = $1 LIMIT 1',
        [pairId]
      );
      const existing = existingRes.rows[0];
      if (existing) {
        let status = existing.status as 'pending' | 'accepted';
        let updatedAt = toIso(existing.updated_at);
        if (status === 'pending' && String(existing.recipient_uid) === uid) {
          await client.query(
            "UPDATE friendships SET status = 'accepted', updated_at = $1 WHERE id = $2",
            [now, pairId]
          );
          status = 'accepted';
          updatedAt = now;
        }
        const reqUid = String(existing.requester_uid);
        const recUid = String(existing.recipient_uid);
        return {
          friendship: {
            id: pairId,
            userIds: [reqUid, recUid].sort() as [string, string],
            requesterUid: reqUid,
            recipientUid: recUid,
            status,
            createdAt: toIso(existing.created_at),
            updatedAt,
          },
          targetUid,
          myProfile,
          createdNotification: null,
        };
      }

      await client.query(
        `INSERT INTO friendships (id, requester_uid, recipient_uid, status, created_at, updated_at)
         VALUES ($1, $2, $3, 'pending', $4, $4)`,
        [pairId, uid, targetUid, now]
      );
      const notification: StoredNotificationRow = {
        id: `notif_${crypto.randomUUID()}`,
        recipientUid: targetUid,
        type: 'friend_request',
        title: myProfile?.displayName || 'Nidaa',
        body: myProfile?.username ? `@${myProfile.username}` : 'Friend request',
        read: false,
        createdAt: now,
      };
      await client.query(
        `INSERT INTO notifications (id, recipient_uid, type, title, body, read, created_at)
         VALUES ($1, $2, $3, $4, $5, FALSE, $6)`,
        [
          notification.id,
          notification.recipientUid,
          notification.type,
          notification.title,
          notification.body,
          notification.createdAt,
        ]
      );

      return {
        friendship: {
          id: pairId,
          userIds: [uid, targetUid].sort() as [string, string],
          requesterUid: uid,
          recipientUid: targetUid,
          status: 'pending',
          createdAt: now,
          updatedAt: now,
        },
        targetUid,
        myProfile,
        createdNotification: notification,
      };
    });
  },

  async respondFriendRequest(
    uid: string,
    friendshipId: string,
    action: 'accept' | 'decline',
    now: string
  ): Promise<{ requesterUid: string; result: unknown }> {
    if (!isPostgresMode()) {
      const outcome = await mutateLocal((db) => {
        const idx = db.friendships.findIndex((f) => f.id === friendshipId);
        if (idx === -1) throw new DomainError('REQUEST_NOT_FOUND');
        const item = db.friendships[idx]!;
        if (item.recipientUid !== uid || item.status !== 'pending') {
          throw new DomainError('FORBIDDEN');
        }
        if (action === 'accept') {
          item.status = 'accepted';
          item.updatedAt = now;
          return { requesterUid: item.requesterUid, result: item };
        }
        db.friendships.splice(idx, 1);
        return {
          requesterUid: item.requesterUid,
          result: { deleted: true, requesterUid: item.requesterUid },
        };
      });
      return outcome;
    }

    await ensurePgReady();
    return withPgTransaction(async (client) => {
      const res = await client.query<Record<string, any>>(
        'SELECT * FROM friendships WHERE id = $1 LIMIT 1',
        [friendshipId]
      );
      const item = res.rows[0];
      if (!item) throw new DomainError('REQUEST_NOT_FOUND');
      if (String(item.recipient_uid) !== uid || item.status !== 'pending') {
        throw new DomainError('FORBIDDEN');
      }

      const requesterUid = String(item.requester_uid);
      if (action === 'accept') {
        await client.query(
          "UPDATE friendships SET status = 'accepted', updated_at = $1 WHERE id = $2",
          [now, friendshipId]
        );
        return {
          requesterUid,
          result: {
            id: friendshipId,
            userIds: [requesterUid, uid].sort() as [string, string],
            requesterUid,
            recipientUid: uid,
            status: 'accepted',
            createdAt: toIso(item.created_at),
            updatedAt: now,
          },
        };
      }

      await client.query('DELETE FROM friendships WHERE id = $1', [friendshipId]);
      return { requesterUid, result: { deleted: true, requesterUid } };
    });
  },

  async removeFriend(uid: string, friendUid: string): Promise<void> {
    const pairId = makePairId(uid, friendUid);
    if (!isPostgresMode()) {
      await mutateLocal((db) => {
        db.friendships = db.friendships.filter((f) => f.id !== pairId);
      });
      return;
    }
    const pool = await ensurePgReady();
    await pool.query('DELETE FROM friendships WHERE id = $1', [pairId]);
  },

  async blockUser(uid: string, targetUid: string, now: string): Promise<void> {
    const pairId = makePairId(uid, targetUid);
    if (!isPostgresMode()) {
      await mutateLocal((db) => {
        if (!db.blocked_users.some((b) => b.ownerUid === uid && b.blockedUid === targetUid)) {
          db.blocked_users.push({ ownerUid: uid, blockedUid: targetUid, createdAt: now });
        }
        db.friendships = db.friendships.filter((f) => f.id !== pairId);
      });
      return;
    }
    await ensurePgReady();
    await withPgTransaction(async (client) => {
      await client.query(
        `INSERT INTO blocked_users (owner_uid, blocked_uid, created_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (owner_uid, blocked_uid) DO NOTHING`,
        [uid, targetUid, now]
      );
      await client.query('DELETE FROM friendships WHERE id = $1', [pairId]);
    });
  },

  async unblockUser(uid: string, targetUid: string): Promise<void> {
    if (!isPostgresMode()) {
      await mutateLocal((db) => {
        db.blocked_users = db.blocked_users.filter(
          (b) => !(b.ownerUid === uid && b.blockedUid === targetUid)
        );
      });
      return;
    }
    const pool = await ensurePgReady();
    await pool.query('DELETE FROM blocked_users WHERE owner_uid = $1 AND blocked_uid = $2', [
      uid,
      targetUid,
    ]);
  },

  async getConversations(uid: string): Promise<ConversationRecord[]> {
    if (!isPostgresMode()) {
      const db = loadLocalSnapshot();
      const profileMap = new Map(db.user_profiles.map((p) => [p.uid, p]));
      return db.conversations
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
            peer: peerProfile ? this.toPublicProfile(peerProfile, isFriend) : undefined,
          };
        });
    }

    const pool = await ensurePgReady();
    const res = await pool.query<Record<string, any>>(
      `SELECT c.id AS c_id, c.participant_a, c.participant_b, c.last_message_text,
              c.last_message_at, c.created_at AS c_created_at, c.updated_at AS c_updated_at,
              p.*,
              EXISTS (
                SELECT 1 FROM friendships f
                WHERE f.status = 'accepted'
                  AND ((f.requester_uid = $1 AND f.recipient_uid = p.uid)
                    OR (f.recipient_uid = $1 AND f.requester_uid = p.uid))
              ) AS is_friend
       FROM conversations c
       JOIN user_profiles p
         ON p.uid = CASE WHEN c.participant_a = $1 THEN c.participant_b ELSE c.participant_a END
       WHERE c.participant_a = $1 OR c.participant_b = $1
       ORDER BY c.updated_at DESC`,
      [uid]
    );

    return res.rows.map((r) => ({
      id: String(r.c_id),
      participantIds: [String(r.participant_a), String(r.participant_b)] as [string, string],
      lastMessageText: String(r.last_message_text || ''),
      lastMessageAt: toNullableIso(r.last_message_at),
      createdAt: toIso(r.c_created_at),
      updatedAt: toIso(r.c_updated_at),
      peer: this.toPublicProfile(mapPgProfile(r), Boolean(r.is_friend)),
    }));
  },

  async openDirectConversation(
    uid: string,
    peerUid: string,
    now: string
  ): Promise<ConversationRecord> {
    if (!isPostgresMode()) {
      return mutateLocal((db) => {
        const peerProfile = db.user_profiles.find((p) => p.uid === peerUid);
        if (!peerProfile) throw new DomainError('USER_NOT_FOUND');
        const convId = makePairId(uid, peerUid);
        let conv = db.conversations.find((c) => c.id === convId);
        if (!conv) {
          conv = {
            id: convId,
            participantIds: [uid, peerUid].sort() as [string, string],
            lastMessageText: '',
            lastMessageAt: null,
            createdAt: now,
            updatedAt: now,
          };
          db.conversations.push(conv);
        }
        const isFriend = db.friendships.some(
          (f) => f.status === 'accepted' && f.userIds.includes(uid) && f.userIds.includes(peerUid)
        );
        return {
          ...conv,
          peer: this.toPublicProfile(peerProfile, isFriend),
        };
      });
    }

    await ensurePgReady();
    return withPgTransaction(async (client) => {
      const peerRes = await client.query<Record<string, any>>(
        'SELECT * FROM user_profiles WHERE uid = $1 LIMIT 1',
        [peerUid]
      );
      if (!peerRes.rows[0]) throw new DomainError('USER_NOT_FOUND');
      const peerProfile = mapPgProfile(peerRes.rows[0]);
      const convId = makePairId(uid, peerUid);
      const [partA, partB] = uid < peerUid ? [uid, peerUid] : [peerUid, uid];

      await client.query(
        `INSERT INTO conversations (id, participant_a, participant_b, last_message_text, last_message_at, created_at, updated_at)
         VALUES ($1, $2, $3, '', NULL, $4, $4)
         ON CONFLICT (id) DO NOTHING`,
        [convId, partA, partB, now]
      );
      const convRes = await client.query<Record<string, any>>(
        'SELECT * FROM conversations WHERE id = $1 LIMIT 1',
        [convId]
      );
      const c = convRes.rows[0]!;
      const isFriend = await pgIsFriend(client, uid, peerUid);

      return {
        id: String(c.id),
        participantIds: [String(c.participant_a), String(c.participant_b)] as [string, string],
        lastMessageText: String(c.last_message_text || ''),
        lastMessageAt: toNullableIso(c.last_message_at),
        createdAt: toIso(c.created_at),
        updatedAt: toIso(c.updated_at),
        peer: this.toPublicProfile(peerProfile, isFriend),
      };
    });
  },

  async getConversationMessages(uid: string, convId: string): Promise<MessageRecord[]> {
    if (!isPostgresMode()) {
      const db = loadLocalSnapshot();
      const conv = db.conversations.find((c) => c.id === convId);
      if (!conv || !conv.participantIds.includes(uid)) {
        throw new DomainError('FORBIDDEN');
      }
      return db.messages.filter((m) => m.conversationId === convId);
    }

    const pool = await ensurePgReady();
    const convRes = await pool.query<{ participant_a: string; participant_b: string }>(
      'SELECT participant_a, participant_b FROM conversations WHERE id = $1 LIMIT 1',
      [convId]
    );
    const conv = convRes.rows[0];
    if (!conv || (conv.participant_a !== uid && conv.participant_b !== uid)) {
      throw new DomainError('FORBIDDEN');
    }

    const msgRes = await pool.query<Record<string, any>>(
      'SELECT * FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC',
      [convId]
    );
    return msgRes.rows.map((m) => ({
      id: String(m.id),
      conversationId: String(m.conversation_id),
      senderUid: String(m.sender_uid),
      type: m.type as MessageType,
      text: String(m.text || ''),
      attachmentUrl: m.attachment_url ? String(m.attachment_url) : undefined,
      attachmentName: m.attachment_name ? String(m.attachment_name) : undefined,
      attachmentMime: m.attachment_mime ? String(m.attachment_mime) : undefined,
      createdAt: toIso(m.created_at),
    }));
  },

  async sendMessage(input: {
    uid: string;
    convId: string;
    messageId: string;
    type: MessageType;
    text: string;
    attachmentUrl?: string;
    attachmentName?: string;
    attachmentMime?: string;
    now: string;
  }): Promise<{
    message: StoredMessageRow;
    peerUid: string;
    senderDisplayName: string;
  }> {
    if (!isPostgresMode()) {
      return mutateLocal((db) => {
        const conv = db.conversations.find((c) => c.id === input.convId);
        if (!conv || !conv.participantIds.includes(input.uid)) {
          throw new DomainError('FORBIDDEN');
        }
        const peerUid =
          conv.participantIds[0] === input.uid ? conv.participantIds[1] : conv.participantIds[0];
        const isBlocked = db.blocked_users.some(
          (b) =>
            (b.ownerUid === input.uid && b.blockedUid === peerUid) ||
            (b.ownerUid === peerUid && b.blockedUid === input.uid)
        );
        if (isBlocked) throw new DomainError('USER_BLOCKED');

        const message: StoredMessageRow = {
          id: input.messageId,
          conversationId: input.convId,
          senderUid: input.uid,
          type: input.type,
          text: input.text,
          attachmentUrl: input.attachmentUrl,
          attachmentName: input.attachmentName,
          attachmentMime: input.attachmentMime,
          createdAt: input.now,
        };
        db.messages.push(message);
        conv.lastMessageText =
          input.type === 'text'
            ? input.text.slice(0, 140)
            : input.attachmentName || `[${input.type}]`;
        conv.lastMessageAt = input.now;
        conv.updatedAt = input.now;

        const sender = db.user_profiles.find((p) => p.uid === input.uid);
        return { message, peerUid, senderDisplayName: sender?.displayName || 'Nidaa' };
      });
    }

    await ensurePgReady();
    return withPgTransaction(async (client) => {
      const convRes = await client.query<{ participant_a: string; participant_b: string }>(
        'SELECT participant_a, participant_b FROM conversations WHERE id = $1 LIMIT 1',
        [input.convId]
      );
      const conv = convRes.rows[0];
      if (!conv || (conv.participant_a !== input.uid && conv.participant_b !== input.uid)) {
        throw new DomainError('FORBIDDEN');
      }
      const peerUid = conv.participant_a === input.uid ? conv.participant_b : conv.participant_a;

      const blockRes = await client.query(
        `SELECT 1 FROM blocked_users
         WHERE (owner_uid = $1 AND blocked_uid = $2)
            OR (owner_uid = $2 AND blocked_uid = $1)
         LIMIT 1`,
        [input.uid, peerUid]
      );
      if (blockRes.rowCount && blockRes.rowCount > 0) {
        throw new DomainError('USER_BLOCKED');
      }

      await client.query(
        `INSERT INTO messages (id, conversation_id, sender_uid, type, text, attachment_url, attachment_name, attachment_mime, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          input.messageId,
          input.convId,
          input.uid,
          input.type,
          input.text,
          input.attachmentUrl ?? null,
          input.attachmentName ?? null,
          input.attachmentMime ?? null,
          input.now,
        ]
      );

      const summaryText =
        input.type === 'text'
          ? input.text.slice(0, 140)
          : input.attachmentName || `[${input.type}]`;
      await client.query(
        `UPDATE conversations
         SET last_message_text = $1, last_message_at = $2, updated_at = $2
         WHERE id = $3`,
        [summaryText, input.now, input.convId]
      );

      const senderRes = await client.query<{ display_name: string }>(
        'SELECT display_name FROM user_profiles WHERE uid = $1 LIMIT 1',
        [input.uid]
      );

      return {
        message: {
          id: input.messageId,
          conversationId: input.convId,
          senderUid: input.uid,
          type: input.type,
          text: input.text,
          attachmentUrl: input.attachmentUrl,
          attachmentName: input.attachmentName,
          attachmentMime: input.attachmentMime,
          createdAt: input.now,
        },
        peerUid,
        senderDisplayName: senderRes.rows[0]?.display_name || 'Nidaa',
      };
    });
  },

  async assertConversationAccess(uid: string, convId: string): Promise<boolean> {
    if (!isPostgresMode()) {
      const db = loadLocalSnapshot();
      const conv = db.conversations.find((c) => c.id === convId);
      return Boolean(conv && conv.participantIds.includes(uid));
    }
    const pool = await ensurePgReady();
    const res = await pool.query(
      'SELECT 1 FROM conversations WHERE id = $1 AND (participant_a = $2 OR participant_b = $2) LIMIT 1',
      [convId, uid]
    );
    return Boolean(res.rowCount && res.rowCount > 0);
  },

  async saveUploadRecord(row: StoredUploadRow): Promise<void> {
    if (!isPostgresMode()) {
      await mutateLocal((db) => {
        db.uploaded_files.push(row);
      });
      return;
    }
    const pool = await ensurePgReady();
    await pool.query(
      `INSERT INTO uploaded_files (id, owner_uid, conversation_id, is_avatar, original_name, mime_type, size_bytes, disk_name, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        row.id,
        row.ownerUid,
        row.conversationId,
        row.isAvatar,
        row.originalName,
        row.mimeType,
        row.sizeBytes,
        row.diskName,
        row.createdAt,
      ]
    );
  },

  async getUploadRecordForUser(uid: string, fileId: string): Promise<StoredUploadRow | null> {
    if (!isPostgresMode()) {
      const db = loadLocalSnapshot();
      const record = db.uploaded_files.find((f) => f.id === fileId);
      if (!record) return null;
      if (!record.isAvatar) {
        const conv = db.conversations.find((c) => c.id === record.conversationId);
        if (!conv || !conv.participantIds.includes(uid)) {
          throw new DomainError('FORBIDDEN');
        }
      }
      return record;
    }

    const pool = await ensurePgReady();
    const res = await pool.query<Record<string, any>>(
      `SELECT f.*, c.participant_a, c.participant_b
       FROM uploaded_files f
       LEFT JOIN conversations c ON c.id = f.conversation_id
       WHERE f.id = $1 LIMIT 1`,
      [fileId]
    );
    const r = res.rows[0];
    if (!r) return null;
    if (!r.is_avatar) {
      if (r.participant_a !== uid && r.participant_b !== uid) {
        throw new DomainError('FORBIDDEN');
      }
    }
    return {
      id: String(r.id),
      ownerUid: String(r.owner_uid),
      conversationId: r.conversation_id ? String(r.conversation_id) : null,
      isAvatar: Boolean(r.is_avatar),
      originalName: String(r.original_name),
      mimeType: String(r.mime_type),
      sizeBytes: Number(r.size_bytes),
      diskName: String(r.disk_name),
      createdAt: toIso(r.created_at),
    };
  },

  async getCallsForUser(uid: string): Promise<CallRecord[]> {
    if (!isPostgresMode()) {
      const db = loadLocalSnapshot();
      const profileMap = new Map(db.user_profiles.map((p) => [p.uid, p]));
      return db.calls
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
            peer: peerProfile ? this.toPublicProfile(peerProfile, isFriend) : undefined,
          };
        });
    }

    const pool = await ensurePgReady();
    const res = await pool.query<Record<string, any>>(
      `SELECT c.id AS c_id, c.room_name, c.caller_uid, c.callee_uid, c.call_type,
              c.status, c.started_at, c.ended_at, c.duration_seconds,
              c.created_at AS c_created_at, c.updated_at AS c_updated_at,
              p.*,
              EXISTS (
                SELECT 1 FROM friendships f
                WHERE f.status = 'accepted'
                  AND ((f.requester_uid = $1 AND f.recipient_uid = p.uid)
                    OR (f.recipient_uid = $1 AND f.requester_uid = p.uid))
              ) AS is_friend
       FROM calls c
       JOIN user_profiles p
         ON p.uid = CASE WHEN c.caller_uid = $1 THEN c.callee_uid ELSE c.caller_uid END
       WHERE c.caller_uid = $1 OR c.callee_uid = $1
       ORDER BY c.created_at DESC
       LIMIT 100`,
      [uid]
    );

    return res.rows.map((r) => {
      const caller = String(r.caller_uid);
      const callee = String(r.callee_uid);
      return {
        id: String(r.c_id),
        roomName: String(r.room_name),
        callerUid: caller,
        calleeUid: callee,
        participantIds: [caller, callee].sort() as [string, string],
        callType: r.call_type as CallType,
        status: r.status as CallStatus,
        startedAt: toNullableIso(r.started_at),
        endedAt: toNullableIso(r.ended_at),
        durationSeconds: Number(r.duration_seconds || 0),
        createdAt: toIso(r.c_created_at),
        updatedAt: toIso(r.c_updated_at),
        peer: this.toPublicProfile(mapPgProfile(r), Boolean(r.is_friend)),
      };
    });
  },

  async initiateCall(input: {
    callId: string;
    roomName: string;
    callerUid: string;
    calleeUid: string;
    callType: CallType;
    now: string;
  }): Promise<{
    callRecord: StoredCallRow;
    callerPeer: UserPublicProfile;
    calleePeer: UserPublicProfile;
  }> {
    if (!isPostgresMode()) {
      return mutateLocal((db) => {
        const callerProfile = db.user_profiles.find((p) => p.uid === input.callerUid);
        const calleeProfile = db.user_profiles.find((p) => p.uid === input.calleeUid);
        if (!callerProfile || !calleeProfile) throw new DomainError('USER_NOT_FOUND');

        const isBlocked = db.blocked_users.some(
          (b) =>
            (b.ownerUid === input.callerUid && b.blockedUid === input.calleeUid) ||
            (b.ownerUid === input.calleeUid && b.blockedUid === input.callerUid)
        );
        if (isBlocked) throw new DomainError('USER_BLOCKED');

        const isFriend = db.friendships.some(
          (f) =>
            f.status === 'accepted' &&
            f.userIds.includes(input.callerUid) &&
            f.userIds.includes(input.calleeUid)
        );
        if (calleeProfile.allowCallsFrom === 'friends' && !isFriend) {
          throw new DomainError('CALLS_RESTRICTED_TO_FRIENDS');
        }

        const callRecord: StoredCallRow = {
          id: input.callId,
          roomName: input.roomName,
          callerUid: input.callerUid,
          calleeUid: input.calleeUid,
          participantIds: [input.callerUid, input.calleeUid].sort() as [string, string],
          callType: input.callType,
          status: 'ringing',
          startedAt: null,
          endedAt: null,
          durationSeconds: 0,
          createdAt: input.now,
          updatedAt: input.now,
        };
        db.calls.push(callRecord);
        db.call_participants.push(
          {
            callId: input.callId,
            uid: input.callerUid,
            role: 'caller',
            joinedAt: input.now,
            leftAt: null,
          },
          {
            callId: input.callId,
            uid: input.calleeUid,
            role: 'callee',
            joinedAt: null,
            leftAt: null,
          }
        );
        db.notifications.push({
          id: `notif_${crypto.randomUUID()}`,
          recipientUid: input.calleeUid,
          type: 'incoming_call',
          title: callerProfile.displayName,
          body: input.callType === 'video' ? 'Incoming video call' : 'Incoming voice call',
          read: false,
          createdAt: input.now,
        });
        return {
          callRecord,
          callerPeer: this.toPublicProfile(callerProfile, isFriend),
          calleePeer: this.toPublicProfile(calleeProfile, isFriend),
        };
      });
    }

    await ensurePgReady();
    return withPgTransaction(async (client) => {
      const [callerRes, calleeRes] = await Promise.all([
        client.query<Record<string, any>>('SELECT * FROM user_profiles WHERE uid = $1 LIMIT 1', [
          input.callerUid,
        ]),
        client.query<Record<string, any>>('SELECT * FROM user_profiles WHERE uid = $1 LIMIT 1', [
          input.calleeUid,
        ]),
      ]);
      if (!callerRes.rows[0] || !calleeRes.rows[0]) throw new DomainError('USER_NOT_FOUND');

      const callerProfile = mapPgProfile(callerRes.rows[0]);
      const calleeProfile = mapPgProfile(calleeRes.rows[0]);

      const blockRes = await client.query(
        `SELECT 1 FROM blocked_users
         WHERE (owner_uid = $1 AND blocked_uid = $2)
            OR (owner_uid = $2 AND blocked_uid = $1)
         LIMIT 1`,
        [input.callerUid, input.calleeUid]
      );
      if (blockRes.rowCount && blockRes.rowCount > 0) {
        throw new DomainError('USER_BLOCKED');
      }

      const isFriend = await pgIsFriend(client, input.callerUid, input.calleeUid);
      if (calleeProfile.allowCallsFrom === 'friends' && !isFriend) {
        throw new DomainError('CALLS_RESTRICTED_TO_FRIENDS');
      }

      await client.query(
        `INSERT INTO calls
         (id, room_name, caller_uid, callee_uid, call_type, status, started_at, ended_at, duration_seconds, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'ringing', NULL, NULL, 0, $6, $6)`,
        [
          input.callId,
          input.roomName,
          input.callerUid,
          input.calleeUid,
          input.callType,
          input.now,
        ]
      );
      await client.query(
        `INSERT INTO call_participants (call_id, uid, role, joined_at, left_at)
         VALUES ($1, $2, 'caller', $3, NULL), ($1, $4, 'callee', NULL, NULL)`,
        [input.callId, input.callerUid, input.now, input.calleeUid]
      );
      await client.query(
        `INSERT INTO notifications (id, recipient_uid, type, title, body, read, created_at)
         VALUES ($1, $2, 'incoming_call', $3, $4, FALSE, $5)`,
        [
          `notif_${crypto.randomUUID()}`,
          input.calleeUid,
          callerProfile.displayName,
          input.callType === 'video' ? 'Incoming video call' : 'Incoming voice call',
          input.now,
        ]
      );

      const callRecord: StoredCallRow = {
        id: input.callId,
        roomName: input.roomName,
        callerUid: input.callerUid,
        calleeUid: input.calleeUid,
        participantIds: [input.callerUid, input.calleeUid].sort() as [string, string],
        callType: input.callType,
        status: 'ringing',
        startedAt: null,
        endedAt: null,
        durationSeconds: 0,
        createdAt: input.now,
        updatedAt: input.now,
      };

      return {
        callRecord,
        callerPeer: this.toPublicProfile(callerProfile, isFriend),
        calleePeer: this.toPublicProfile(calleeProfile, isFriend),
      };
    });
  },

  async respondToCall(
    uid: string,
    callId: string,
    action: 'accept' | 'reject',
    now: string
  ): Promise<StoredCallRow> {
    const targetStatus: CallStatus = action === 'accept' ? 'active' : 'rejected';

    if (!isPostgresMode()) {
      return mutateLocal((db) => {
        const call = db.calls.find((c) => c.id === callId);
        if (!call) throw new DomainError('CALL_NOT_FOUND');
        if (call.calleeUid !== uid) throw new DomainError('FORBIDDEN');
        if (!canTransitionCallStatus(call.status, targetStatus, 'callee')) {
          throw new DomainError('CALL_ALREADY_FINALIZED');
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
    }

    await ensurePgReady();
    return withPgTransaction(async (client) => {
      const res = await client.query<Record<string, any>>(
        'SELECT * FROM calls WHERE id = $1 LIMIT 1',
        [callId]
      );
      const row = res.rows[0];
      if (!row) throw new DomainError('CALL_NOT_FOUND');
      if (String(row.callee_uid) !== uid) throw new DomainError('FORBIDDEN');
      if (!canTransitionCallStatus(row.status as CallStatus, targetStatus, 'callee')) {
        throw new DomainError('CALL_ALREADY_FINALIZED');
      }

      const updated = await client.query<Record<string, any>>(
        targetStatus === 'active'
          ? `UPDATE calls SET status = 'active', started_at = $1, updated_at = $1 WHERE id = $2 RETURNING *`
          : `UPDATE calls SET status = 'rejected', ended_at = $1, updated_at = $1 WHERE id = $2 RETURNING *`,
        [now, callId]
      );
      if (targetStatus === 'active') {
        await client.query(
          'UPDATE call_participants SET joined_at = $1 WHERE call_id = $2 AND uid = $3',
          [now, callId, uid]
        );
      }

      const u = updated.rows[0]!;
      const caller = String(u.caller_uid);
      const callee = String(u.callee_uid);
      return {
        id: String(u.id),
        roomName: String(u.room_name),
        callerUid: caller,
        calleeUid: callee,
        participantIds: [caller, callee].sort() as [string, string],
        callType: u.call_type as CallType,
        status: u.status as CallStatus,
        startedAt: toNullableIso(u.started_at),
        endedAt: toNullableIso(u.ended_at),
        durationSeconds: Number(u.duration_seconds || 0),
        createdAt: toIso(u.created_at),
        updatedAt: toIso(u.updated_at),
      };
    });
  },

  async endCall(
    uid: string,
    callId: string,
    reason: 'ended' | 'missed',
    now: string
  ): Promise<{ call: StoredCallRow; callerDisplayName: string }> {
    if (!isPostgresMode()) {
      return mutateLocal((db) => {
        const call = db.calls.find((c) => c.id === callId);
        if (!call) throw new DomainError('CALL_NOT_FOUND');
        if (!call.participantIds.includes(uid)) throw new DomainError('FORBIDDEN');
        const actorRole = call.callerUid === uid ? 'caller' : 'callee';
        if (canTransitionCallStatus(call.status, reason, actorRole)) {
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
        }
        const caller = db.user_profiles.find((p) => p.uid === call.callerUid);
        return { call, callerDisplayName: caller?.displayName || 'Nidaa' };
      });
    }

    await ensurePgReady();
    return withPgTransaction(async (client) => {
      const res = await client.query<Record<string, any>>(
        'SELECT * FROM calls WHERE id = $1 LIMIT 1',
        [callId]
      );
      const row = res.rows[0];
      if (!row) throw new DomainError('CALL_NOT_FOUND');
      const caller = String(row.caller_uid);
      const callee = String(row.callee_uid);
      if (caller !== uid && callee !== uid) throw new DomainError('FORBIDDEN');

      const actorRole = caller === uid ? 'caller' : 'callee';
      let finalRow = row;
      if (canTransitionCallStatus(row.status as CallStatus, reason, actorRole)) {
        const startedAt = row.started_at ? toIso(row.started_at) : null;
        const durationSeconds = startedAt
          ? Math.max(0, Math.round((Date.parse(now) - Date.parse(startedAt)) / 1000))
          : 0;
        const updated = await client.query<Record<string, any>>(
          `UPDATE calls
           SET status = $1, ended_at = $2, updated_at = $2, duration_seconds = $3
           WHERE id = $4
           RETURNING *`,
          [reason, now, durationSeconds, callId]
        );
        finalRow = updated.rows[0]!;
        await client.query(
          'UPDATE call_participants SET left_at = $1 WHERE call_id = $2 AND uid = $3',
          [now, callId, uid]
        );
      }

      const callerProf = await client.query<{ display_name: string }>(
        'SELECT display_name FROM user_profiles WHERE uid = $1 LIMIT 1',
        [caller]
      );

      return {
        call: {
          id: String(finalRow.id),
          roomName: String(finalRow.room_name),
          callerUid: caller,
          calleeUid: callee,
          participantIds: [caller, callee].sort() as [string, string],
          callType: finalRow.call_type as CallType,
          status: finalRow.status as CallStatus,
          startedAt: toNullableIso(finalRow.started_at),
          endedAt: toNullableIso(finalRow.ended_at),
          durationSeconds: Number(finalRow.duration_seconds || 0),
          createdAt: toIso(finalRow.created_at),
          updatedAt: toIso(finalRow.updated_at),
        },
        callerDisplayName: callerProf.rows[0]?.display_name || 'Nidaa',
      };
    });
  },

  async getCallForToken(
    uid: string,
    callId: string
  ): Promise<{ roomName: string; displayName: string } | null> {
    if (!isPostgresMode()) {
      const db = loadLocalSnapshot();
      const call = db.calls.find((c) => c.id === callId);
      if (!call || !call.participantIds.includes(uid)) {
        throw new DomainError('FORBIDDEN');
      }
      if (call.status !== 'ringing' && call.status !== 'active') {
        throw new DomainError('CALL_NOT_ACTIVE');
      }
      const profile = db.user_profiles.find((p) => p.uid === uid);
      return { roomName: call.roomName, displayName: profile?.displayName || uid };
    }

    const pool = await ensurePgReady();
    const res = await pool.query<Record<string, any>>(
      `SELECT c.room_name, c.caller_uid, c.callee_uid, c.status, p.display_name
       FROM calls c
       LEFT JOIN user_profiles p ON p.uid = $1
       WHERE c.id = $2 LIMIT 1`,
      [uid, callId]
    );
    const r = res.rows[0];
    if (!r || (String(r.caller_uid) !== uid && String(r.callee_uid) !== uid)) {
      throw new DomainError('FORBIDDEN');
    }
    if (r.status !== 'ringing' && r.status !== 'active') {
      throw new DomainError('CALL_NOT_ACTIVE');
    }
    return {
      roomName: String(r.room_name),
      displayName: r.display_name ? String(r.display_name) : uid,
    };
  },

  async canRelayRtcSignal(uid: string, callId: string, targetUid: string): Promise<boolean> {
    if (!isPostgresMode()) {
      const db = loadLocalSnapshot();
      const call = db.calls.find((c) => c.id === callId);
      return Boolean(
        call && call.participantIds.includes(uid) && call.participantIds.includes(targetUid)
      );
    }
    const pool = await ensurePgReady();
    const res = await pool.query(
      `SELECT 1 FROM calls
       WHERE id = $1
         AND (caller_uid = $2 OR callee_uid = $2)
         AND (caller_uid = $3 OR callee_uid = $3)
       LIMIT 1`,
      [callId, uid, targetUid]
    );
    return Boolean(res.rowCount && res.rowCount > 0);
  },

  async subscribePush(input: {
    id: string;
    ownerUid: string;
    endpoint: string;
    p256dh: string;
    auth: string;
    now: string;
  }): Promise<void> {
    if (!isPostgresMode()) {
      await mutateLocal((db) => {
        const existing = db.push_subscriptions.find(
          (s) => s.ownerUid === input.ownerUid && s.endpoint === input.endpoint
        );
        if (!existing) {
          db.push_subscriptions.push({
            id: input.id,
            ownerUid: input.ownerUid,
            endpoint: input.endpoint,
            p256dh: input.p256dh,
            auth: input.auth,
            createdAt: input.now,
          });
        }
      });
      return;
    }
    const pool = await ensurePgReady();
    await pool.query(
      `INSERT INTO push_subscriptions (id, owner_uid, endpoint, p256dh, auth, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (owner_uid, endpoint) DO NOTHING`,
      [input.id, input.ownerUid, input.endpoint, input.p256dh, input.auth, input.now]
    );
  },

  async unsubscribePush(ownerUid: string, endpoint: string): Promise<void> {
    if (!isPostgresMode()) {
      await mutateLocal((db) => {
        db.push_subscriptions = db.push_subscriptions.filter(
          (s) => !(s.ownerUid === ownerUid && (!endpoint || s.endpoint === endpoint))
        );
      });
      return;
    }
    const pool = await ensurePgReady();
    if (endpoint) {
      await pool.query('DELETE FROM push_subscriptions WHERE owner_uid = $1 AND endpoint = $2', [
        ownerUid,
        endpoint,
      ]);
    } else {
      await pool.query('DELETE FROM push_subscriptions WHERE owner_uid = $1', [ownerUid]);
    }
  },

  async getPushSubscriptions(recipientUid: string): Promise<StoredPushSubRow[]> {
    if (!isPostgresMode()) {
      const db = loadLocalSnapshot();
      return db.push_subscriptions.filter((s) => s.ownerUid === recipientUid);
    }
    const pool = await ensurePgReady();
    const res = await pool.query<Record<string, any>>(
      'SELECT * FROM push_subscriptions WHERE owner_uid = $1',
      [recipientUid]
    );
    return res.rows.map((s) => ({
      id: String(s.id),
      ownerUid: String(s.owner_uid),
      endpoint: String(s.endpoint),
      p256dh: String(s.p256dh),
      auth: String(s.auth),
      createdAt: toIso(s.created_at),
    }));
  },

  async deletePushSubscriptions(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    if (!isPostgresMode()) {
      await mutateLocal((db) => {
        db.push_subscriptions = db.push_subscriptions.filter((s) => !ids.includes(s.id));
      });
      return;
    }
    const pool = await ensurePgReady();
    await pool.query('DELETE FROM push_subscriptions WHERE id = ANY($1::text[])', [ids]);
  },

  async setUserPresence(uid: string, presence: PresenceStatus): Promise<void> {
    if (!isPostgresMode()) {
      await mutateLocal((db) => {
        const profile = db.user_profiles.find((p) => p.uid === uid);
        if (profile) profile.presence = presence;
      });
      return;
    }
    const pool = await ensurePgReady();
    await pool.query('UPDATE user_profiles SET presence = $1 WHERE uid = $2', [presence, uid]);
  },

  async getPresenceBroadcastTargets(uid: string): Promise<{
    showOnlineStatus: boolean;
    friendUids: string[];
  } | null> {
    if (!isPostgresMode()) {
      const db = loadLocalSnapshot();
      const profile = db.user_profiles.find((p) => p.uid === uid);
      if (!profile) return null;
      const peerSet = new Set<string>();
      for (const f of db.friendships) {
        if (f.status === 'accepted' && f.userIds.includes(uid)) {
          peerSet.add(f.userIds[0] === uid ? f.userIds[1] : f.userIds[0]);
        }
      }
      for (const c of db.conversations) {
        if (c.participantIds.includes(uid)) {
          peerSet.add(c.participantIds[0] === uid ? c.participantIds[1] : c.participantIds[0]);
        }
      }
      return { showOnlineStatus: profile.showOnlineStatus, friendUids: [...peerSet] };
    }
    const pool = await ensurePgReady();
    const [profRes, peerRes] = await Promise.all([
      pool.query<{ show_online_status: boolean }>(
        'SELECT show_online_status FROM user_profiles WHERE uid = $1 LIMIT 1',
        [uid]
      ),
      pool.query<{ peer_uid: string }>(
        `SELECT CASE WHEN requester_uid = $1 THEN recipient_uid ELSE requester_uid END AS peer_uid
         FROM friendships
         WHERE status = 'accepted' AND (requester_uid = $1 OR recipient_uid = $1)
         UNION
         SELECT CASE WHEN participant_a = $1 THEN participant_b ELSE participant_a END AS peer_uid
         FROM conversations
         WHERE participant_a = $1 OR participant_b = $1`,
        [uid]
      ),
    ]);
    if (!profRes.rows[0]) return null;
    return {
      showOnlineStatus: Boolean(profRes.rows[0].show_online_status),
      friendUids: peerRes.rows.map((r) => r.peer_uid),
    };
  },
};
