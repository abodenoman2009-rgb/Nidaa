import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { deriveFallbackUsername, validateUsername } from '../shared/validation.ts';
import type {
  CallStatus,
  CallType,
  MessageType,
  PresenceStatus,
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
  allowCallsFrom: 'everyone' | 'friends';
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

interface DatabaseSnapshot {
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

let pgPool: Pool | null = null;
let pgSchemaReady = false;

export function isPostgresMode(): boolean {
  return Boolean(process.env.DATABASE_URL?.trim());
}

function getPgPool(): Pool {
  if (!pgPool) {
    pgPool = new Pool({
      connectionString: process.env.DATABASE_URL!.trim(),
      ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
      max: 10,
      connectionTimeoutMillis: 15000,
    });
    pgPool.on('error', (err) => {
      console.error('Postgres pool idle error:', err.message);
    });
  }
  return pgPool;
}

async function ensurePgSchema(): Promise<void> {
  if (pgSchemaReady || !isPostgresMode()) return;
  const pool = getPgPool();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_state_kv (
      key TEXT PRIMARY KEY,
      payload JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS users (
      uid TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT,
      email_verified BOOLEAN NOT NULL DEFAULT FALSE,
      auth_provider TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS user_profiles (
      uid TEXT PRIMARY KEY REFERENCES users(uid) ON DELETE CASCADE,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      avatar_url TEXT NOT NULL,
      presence TEXT NOT NULL DEFAULT 'offline',
      allow_calls_from TEXT NOT NULL DEFAULT 'everyone',
      show_online_status BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS username TEXT;
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_name = 'user_profiles' AND column_name = 'public_id'
      ) THEN
        UPDATE user_profiles
        SET username = LOWER(REGEXP_REPLACE(COALESCE(NULLIF(public_id, ''), uid), '[^a-zA-Z0-9_]', '_', 'g'))
        WHERE username IS NULL OR username = '';
      END IF;
    END $$;
    CREATE UNIQUE INDEX IF NOT EXISTS user_profiles_username_lower_uidx
      ON user_profiles (LOWER(username));
    CREATE INDEX IF NOT EXISTS user_profiles_username_idx
      ON user_profiles (username);
    CREATE TABLE IF NOT EXISTS friendships (
      id TEXT PRIMARY KEY,
      requester_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
      recipient_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
      status TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS blocked_users (
      owner_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
      blocked_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (owner_uid, blocked_uid)
    );
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      participant_a TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
      participant_b TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
      last_message_text TEXT NOT NULL DEFAULT '',
      last_message_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      sender_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
      type TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      attachment_url TEXT,
      attachment_name TEXT,
      attachment_mime TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS calls (
      id TEXT PRIMARY KEY,
      room_name TEXT NOT NULL,
      caller_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
      callee_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
      call_type TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TIMESTAMPTZ,
      ended_at TIMESTAMPTZ,
      duration_seconds INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS call_participants (
      call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
      uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
      role TEXT NOT NULL,
      joined_at TIMESTAMPTZ,
      left_at TIMESTAMPTZ,
      PRIMARY KEY (call_id, uid)
    );
    CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
      platform TEXT NOT NULL,
      label TEXT NOT NULL,
      last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
      endpoint TEXT NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      owner_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      user_agent TEXT NOT NULL,
      ip_address TEXT NOT NULL,
      revoked BOOLEAN NOT NULL DEFAULT FALSE,
      expires_at TIMESTAMPTZ NOT NULL,
      last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      recipient_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      read BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  pgSchemaReady = true;
}

let writeQueue: Promise<unknown> = Promise.resolve();

function migrateLegacySnapshot(snapshot: DatabaseSnapshot): DatabaseSnapshot {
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

async function readDb(): Promise<DatabaseSnapshot> {
  if (isPostgresMode()) {
    await ensurePgSchema();
    const pool = getPgPool();
    const res = await pool.query<{ payload: DatabaseSnapshot }>(
      'SELECT payload FROM app_state_kv WHERE key = $1',
      ['primary']
    );
    if (res.rows[0]?.payload) {
      return migrateLegacySnapshot({ ...structuredClone(EMPTY_DB), ...res.rows[0].payload });
    }
    return structuredClone(EMPTY_DB);
  }
  return loadLocalSnapshot();
}

async function mutateDb<T>(mutator: (db: DatabaseSnapshot) => T | Promise<T>): Promise<T> {
  const run = writeQueue.then(async () => {
    const db = await readDb();
    const result = await mutator(db);
    if (isPostgresMode()) {
      await ensurePgSchema();
      const pool = getPgPool();
      await pool.query(
        `INSERT INTO app_state_kv (key, payload, updated_at)
         VALUES ($1, $2::jsonb, NOW())
         ON CONFLICT (key) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
        ['primary', JSON.stringify(db)]
      );
    } else {
      saveLocalSnapshot(db);
    }
    return result;
  });
  writeQueue = run.catch(() => undefined);
  return run;
}

export const dbStore = {
  read: readDb,
  mutate: mutateDb,

  toPublicProfile(profile: StoredProfileRow, viewerIsFriend = true): UserPublicProfile {
    return {
      uid: profile.uid,
      username: profile.username,
      displayName: profile.displayName,
      avatarUrl: profile.avatarUrl,
      presence: profile.showOnlineStatus || viewerIsFriend ? profile.presence : 'offline',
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
};
