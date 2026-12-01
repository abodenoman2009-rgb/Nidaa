import fs from 'node:fs';
import path from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { deriveFallbackUsername, validateUsername } from '../shared/validation.ts';

export const POSTGRES_SCHEMA_SQL = `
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

  CREATE TABLE IF NOT EXISTS verification_tokens (
    id TEXT PRIMARY KEY,
    uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
    email TEXT NOT NULL,
    purpose TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    used BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_verification_tokens_lookup
    ON verification_tokens (email, purpose, used);
  CREATE INDEX IF NOT EXISTS idx_verification_tokens_uid
    ON verification_tokens (uid);

  CREATE TABLE IF NOT EXISTS friendships (
    id TEXT PRIMARY KEY,
    requester_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
    recipient_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
    status TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (requester_uid, recipient_uid)
  );
  CREATE INDEX IF NOT EXISTS idx_friendships_requester ON friendships (requester_uid);
  CREATE INDEX IF NOT EXISTS idx_friendships_recipient ON friendships (recipient_uid);

  CREATE TABLE IF NOT EXISTS blocked_users (
    owner_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
    blocked_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (owner_uid, blocked_uid)
  );
  CREATE INDEX IF NOT EXISTS idx_blocked_users_blocked ON blocked_users (blocked_uid);

  CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    participant_a TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
    participant_b TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
    last_message_text TEXT NOT NULL DEFAULT '',
    last_message_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (participant_a, participant_b)
  );
  CREATE INDEX IF NOT EXISTS idx_conversations_part_a ON conversations (participant_a);
  CREATE INDEX IF NOT EXISTS idx_conversations_part_b ON conversations (participant_b);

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
  CREATE INDEX IF NOT EXISTS idx_messages_conv_created ON messages (conversation_id, created_at);

  CREATE TABLE IF NOT EXISTS uploaded_files (
    id TEXT PRIMARY KEY,
    owner_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
    conversation_id TEXT REFERENCES conversations(id) ON DELETE CASCADE,
    is_avatar BOOLEAN NOT NULL DEFAULT FALSE,
    original_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    disk_name TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_uploaded_files_owner ON uploaded_files (owner_uid);
  CREATE INDEX IF NOT EXISTS idx_uploaded_files_conv ON uploaded_files (conversation_id);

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
  CREATE INDEX IF NOT EXISTS idx_calls_caller_created ON calls (caller_uid, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_calls_callee_created ON calls (callee_uid, created_at DESC);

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
  CREATE INDEX IF NOT EXISTS idx_devices_owner ON devices (owner_uid);

  CREATE TABLE IF NOT EXISTS push_subscriptions (
    id TEXT PRIMARY KEY,
    owner_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
    endpoint TEXT NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (owner_uid, endpoint)
  );
  CREATE INDEX IF NOT EXISTS idx_push_subscriptions_owner ON push_subscriptions (owner_uid);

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
  CREATE INDEX IF NOT EXISTS idx_sessions_owner ON sessions (owner_uid);
  CREATE INDEX IF NOT EXISTS idx_sessions_token_hash ON sessions (token_hash);

  CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    recipient_uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
    type TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    read BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_notifications_recipient_created
    ON notifications (recipient_uid, created_at DESC);
`;

export interface LegacySnapshotPayload {
  users?: Array<Record<string, any>>;
  user_profiles?: Array<Record<string, any>>;
  friendships?: Array<Record<string, any>>;
  blocked_users?: Array<Record<string, any>>;
  conversations?: Array<Record<string, any>>;
  messages?: Array<Record<string, any>>;
  calls?: Array<Record<string, any>>;
  call_participants?: Array<Record<string, any>>;
  devices?: Array<Record<string, any>>;
  push_subscriptions?: Array<Record<string, any>>;
  sessions?: Array<Record<string, any>>;
  notifications?: Array<Record<string, any>>;
  verification_tokens?: Array<Record<string, any>>;
  uploaded_files?: Array<Record<string, any>>;
}

export async function importSnapshotIntoPgTransaction(
  client: PoolClient,
  snapshot: LegacySnapshotPayload
): Promise<{ importedUsers: number }> {
  const usersList = Array.isArray(snapshot.users) ? snapshot.users : [];
  const profilesList = Array.isArray(snapshot.user_profiles) ? snapshot.user_profiles : [];
  const usedUsernames = new Set<string>();
  const existingUsernamesRes = await client.query<{ username: string }>(
    'SELECT LOWER(username) AS username FROM user_profiles'
  );
  for (const row of existingUsernamesRes.rows) {
    if (row.username) usedUsernames.add(row.username);
  }

  let importedUsers = 0;
  for (const u of usersList) {
    const res = await client.query(
      `INSERT INTO users (uid, email, password_hash, email_verified, auth_provider, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (uid) DO NOTHING`,
      [
        u.uid,
        String(u.email || '').toLowerCase(),
        u.passwordHash ?? null,
        Boolean(u.emailVerified),
        u.authProvider || 'password',
        u.createdAt || new Date().toISOString(),
        u.updatedAt || new Date().toISOString(),
      ]
    );
    importedUsers += res.rowCount || 0;
  }

  for (const p of profilesList) {
    let candidate = p.username ? validateUsername(String(p.username)) : null;
    if (!candidate || usedUsernames.has(candidate)) {
      const seed = String(p.displayName || p.publicId || p.uid || 'user');
      candidate = deriveFallbackUsername(seed);
      let idx = 1;
      while (usedUsernames.has(candidate)) {
        candidate = deriveFallbackUsername(seed, `_${idx}`);
        idx += 1;
      }
    }
    usedUsernames.add(candidate);

    await client.query(
      `INSERT INTO user_profiles
       (uid, username, display_name, avatar_url, presence, allow_calls_from, show_online_status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (uid) DO NOTHING`,
      [
        p.uid,
        candidate,
        p.displayName || candidate,
        p.avatarUrl || '/src/assets/images/avatar_portrait_one_1795988447085.jpg',
        p.presence || 'offline',
        p.allowCallsFrom === 'friends' ? 'friends' : 'everyone',
        p.showOnlineStatus !== false,
        p.createdAt || new Date().toISOString(),
        p.updatedAt || new Date().toISOString(),
      ]
    );
  }

  for (const vt of snapshot.verification_tokens || []) {
    await client.query(
      `INSERT INTO verification_tokens (id, uid, email, purpose, code_hash, expires_at, used, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO NOTHING`,
      [
        vt.id,
        vt.uid,
        String(vt.email || '').toLowerCase(),
        vt.purpose,
        vt.codeHash,
        vt.expiresAt,
        Boolean(vt.used),
        vt.createdAt || new Date().toISOString(),
      ]
    );
  }

  for (const f of snapshot.friendships || []) {
    await client.query(
      `INSERT INTO friendships (id, requester_uid, recipient_uid, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO NOTHING`,
      [
        f.id,
        f.requesterUid,
        f.recipientUid,
        f.status || 'pending',
        f.createdAt || new Date().toISOString(),
        f.updatedAt || new Date().toISOString(),
      ]
    );
  }

  for (const b of snapshot.blocked_users || []) {
    await client.query(
      `INSERT INTO blocked_users (owner_uid, blocked_uid, created_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (owner_uid, blocked_uid) DO NOTHING`,
      [b.ownerUid, b.blockedUid, b.createdAt || new Date().toISOString()]
    );
  }

  for (const c of snapshot.conversations || []) {
    const partA = c.participantIds?.[0] || c.participantA;
    const partB = c.participantIds?.[1] || c.participantB;
    if (!partA || !partB) continue;
    const [sortedA, sortedB] = partA < partB ? [partA, partB] : [partB, partA];
    await client.query(
      `INSERT INTO conversations (id, participant_a, participant_b, last_message_text, last_message_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO NOTHING`,
      [
        c.id,
        sortedA,
        sortedB,
        c.lastMessageText || '',
        c.lastMessageAt ?? null,
        c.createdAt || new Date().toISOString(),
        c.updatedAt || new Date().toISOString(),
      ]
    );
  }

  for (const m of snapshot.messages || []) {
    await client.query(
      `INSERT INTO messages (id, conversation_id, sender_uid, type, text, attachment_url, attachment_name, attachment_mime, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id) DO NOTHING`,
      [
        m.id,
        m.conversationId,
        m.senderUid,
        m.type || 'text',
        m.text || '',
        m.attachmentUrl ?? null,
        m.attachmentName ?? null,
        m.attachmentMime ?? null,
        m.createdAt || new Date().toISOString(),
      ]
    );
  }

  for (const up of snapshot.uploaded_files || []) {
    await client.query(
      `INSERT INTO uploaded_files (id, owner_uid, conversation_id, is_avatar, original_name, mime_type, size_bytes, disk_name, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id) DO NOTHING`,
      [
        up.id,
        up.ownerUid,
        up.conversationId ?? null,
        Boolean(up.isAvatar),
        up.originalName,
        up.mimeType,
        Number(up.sizeBytes || 0),
        up.diskName,
        up.createdAt || new Date().toISOString(),
      ]
    );
  }

  for (const call of snapshot.calls || []) {
    await client.query(
      `INSERT INTO calls (id, room_name, caller_uid, callee_uid, call_type, status, started_at, ended_at, duration_seconds, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (id) DO NOTHING`,
      [
        call.id,
        call.roomName,
        call.callerUid,
        call.calleeUid,
        call.callType || 'video',
        call.status || 'ended',
        call.startedAt ?? null,
        call.endedAt ?? null,
        Number(call.durationSeconds || 0),
        call.createdAt || new Date().toISOString(),
        call.updatedAt || new Date().toISOString(),
      ]
    );
  }

  for (const cp of snapshot.call_participants || []) {
    await client.query(
      `INSERT INTO call_participants (call_id, uid, role, joined_at, left_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (call_id, uid) DO NOTHING`,
      [cp.callId, cp.uid, cp.role || 'participant', cp.joinedAt ?? null, cp.leftAt ?? null]
    );
  }

  for (const dev of snapshot.devices || []) {
    await client.query(
      `INSERT INTO devices (id, owner_uid, platform, label, last_active_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO NOTHING`,
      [
        dev.id,
        dev.ownerUid,
        dev.platform || 'Web',
        dev.label || 'Web Browser',
        dev.lastActiveAt || new Date().toISOString(),
        dev.createdAt || new Date().toISOString(),
      ]
    );
  }

  for (const ps of snapshot.push_subscriptions || []) {
    await client.query(
      `INSERT INTO push_subscriptions (id, owner_uid, endpoint, p256dh, auth, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO NOTHING`,
      [ps.id, ps.ownerUid, ps.endpoint, ps.p256dh, ps.auth, ps.createdAt || new Date().toISOString()]
    );
  }

  for (const s of snapshot.sessions || []) {
    await client.query(
      `INSERT INTO sessions (id, owner_uid, token_hash, user_agent, ip_address, revoked, expires_at, last_active_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id) DO NOTHING`,
      [
        s.id,
        s.ownerUid,
        s.tokenHash,
        s.userAgent || 'Web Client',
        s.ipAddress || 'unknown',
        Boolean(s.revoked),
        s.expiresAt,
        s.lastActiveAt || new Date().toISOString(),
        s.createdAt || new Date().toISOString(),
      ]
    );
  }

  for (const n of snapshot.notifications || []) {
    await client.query(
      `INSERT INTO notifications (id, recipient_uid, type, title, body, read, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO NOTHING`,
      [
        n.id,
        n.recipientUid,
        n.type,
        n.title,
        n.body,
        Boolean(n.read),
        n.createdAt || new Date().toISOString(),
      ]
    );
  }

  return { importedUsers };
}

let schemaInitPromise: Promise<void> | null = null;
let schemaInitialized = false;

export async function ensurePostgresSchema(pool: Pool): Promise<void> {
  if (schemaInitialized) return;
  if (schemaInitPromise) return schemaInitPromise;

  schemaInitPromise = (async () => {
    const client = await pool.connect();
    try {
      await client.query(POSTGRES_SCHEMA_SQL);
      // Email verification was removed: legacy password accounts must be able to sign in.
      await client.query(
        "UPDATE users SET email_verified = TRUE WHERE auth_provider = 'password' AND email_verified = FALSE"
      );

      const userCountRes = await client.query<{ cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM users'
      );
      const userCount = Number(userCountRes.rows[0]?.cnt || 0);

      if (userCount === 0) {
        let legacyPayload: LegacySnapshotPayload | null = null;

        // 1) Check legacy app_state_kv table if it existed previously
        const kvExistsRes = await client.query<{ exists: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM information_schema.tables
             WHERE table_schema = 'public' AND table_name = 'app_state_kv'
           ) AS exists`
        );
        if (kvExistsRes.rows[0]?.exists) {
          const kvRes = await client.query<{ payload: LegacySnapshotPayload }>(
            'SELECT payload FROM app_state_kv WHERE key = $1',
            ['primary']
          );
          if (kvRes.rows[0]?.payload?.users?.length) {
            legacyPayload = kvRes.rows[0].payload;
          }
        }

        // 2) Fallback check local preview snapshot file if present
        if (!legacyPayload) {
          const localFile = path.resolve(process.cwd(), '.data', 'nidaa-db.json');
          if (fs.existsSync(localFile)) {
            try {
              const raw = JSON.parse(fs.readFileSync(localFile, 'utf8')) as LegacySnapshotPayload;
              if (raw.users?.length) {
                legacyPayload = raw;
              }
            } catch {
              // Ignore unreadable local snapshot
            }
          }
        }

        if (legacyPayload) {
          await client.query('BEGIN');
          await importSnapshotIntoPgTransaction(client, legacyPayload);
          await client.query('COMMIT');
        }
      }

      schemaInitialized = true;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore rollback if no transaction open
      }
      schemaInitPromise = null;
      throw err;
    } finally {
      client.release();
    }
  })();

  return schemaInitPromise;
}
