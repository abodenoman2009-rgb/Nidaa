import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import firebaseConfig from '../firebase-applet-config.json' with { type: 'json' };
import { closePgPool, getPgPool, isPostgresConfigured, withPgTransaction } from '../src/db/pool.ts';
import {
  POSTGRES_SCHEMA_SQL,
  importSnapshotIntoPgTransaction,
  type LegacySnapshotPayload,
} from '../src/db/postgres-schema.ts';
import { deriveFallbackUsername, normalizeEmail, validateUsername } from '../src/shared/validation.ts';

function toIsoTimestamp(value: unknown, fallback: string): string {
  if (!value) return fallback;
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object' && value !== null && 'toDate' in value) {
    const maybeFn = (value as { toDate?: () => Date }).toDate;
    if (typeof maybeFn === 'function') {
      return maybeFn().toISOString();
    }
  }
  return fallback;
}

async function readFirestoreUsers(): Promise<{
  users: Array<Record<string, any>>;
  user_profiles: Array<Record<string, any>>;
}> {
  if (!firebaseConfig?.projectId) {
    return { users: [], user_profiles: [] };
  }

  if (!getApps().length) {
    initializeApp({ projectId: firebaseConfig.projectId });
  }

  const db = firebaseConfig.firestoreDatabaseId
    ? getFirestore(getApps()[0]!, firebaseConfig.firestoreDatabaseId)
    : getFirestore();

  const [usersSnap, publicSnap] = await Promise.all([
    db.collection('users').get(),
    db.collection('publicProfiles').get(),
  ]);

  const publicByUid = new Map<string, Record<string, any>>();
  for (const docSnap of publicSnap.docs) {
    publicByUid.set(docSnap.id, docSnap.data());
  }

  const users: Array<Record<string, any>> = [];
  const user_profiles: Array<Record<string, any>> = [];
  const now = new Date().toISOString();

  for (const docSnap of usersSnap.docs) {
    const u = docSnap.data();
    const pub = publicByUid.get(docSnap.id) || {};
    const uid = String(u.uid || docSnap.id);
    const email = normalizeEmail(String(u.email || `${uid}@migrated.local`));
    const createdAt = toIsoTimestamp(u.createdAt, now);
    const updatedAt = toIsoTimestamp(u.updatedAt, createdAt);

    users.push({
      uid,
      email,
      passwordHash: null,
      emailVerified: true,
      authProvider: 'google',
      createdAt,
      updatedAt,
    });

    const rawUsername = String(u.username || pub.username || '');
    const validUsername = rawUsername ? validateUsername(rawUsername) : null;
    const displayName = String(u.displayName || pub.displayName || email.split('@')[0] || uid);

    user_profiles.push({
      uid,
      username: validUsername || deriveFallbackUsername(displayName || uid),
      displayName,
      avatarUrl: String(
        u.avatarUrl ||
          pub.avatarUrl ||
          '/src/assets/images/avatar_portrait_one_1795988447085.jpg'
      ),
      presence: pub.presence || 'offline',
      allowCallsFrom: u.allowCallsFrom === 'friends' ? 'friends' : 'everyone',
      showOnlineStatus: u.showOnlineStatus !== false,
      createdAt,
      updatedAt,
    });
  }

  return { users, user_profiles };
}

async function runMigration(): Promise<void> {
  if (!isPostgresConfigured()) {
    console.error('ERROR: DATABASE_URL environment variable is required to migrate to PostgreSQL.');
    process.exitCode = 1;
    return;
  }

  const includeFirestore = process.argv.includes('--from-firestore');
  const pool = getPgPool();

  try {
    console.info('1. Ensuring normalized 14-table PostgreSQL schema...');
    await pool.query(POSTGRES_SCHEMA_SQL);

    const payloads: Array<{ source: string; data: LegacySnapshotPayload }> = [];

    // Source A: Legacy PostgreSQL app_state_kv (if present)
    const kvExistsRes = await pool.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = 'app_state_kv'
       ) AS exists`
    );
    if (kvExistsRes.rows[0]?.exists) {
      const kvRes = await pool.query<{ payload: LegacySnapshotPayload }>(
        'SELECT payload FROM app_state_kv WHERE key = $1',
        ['primary']
      );
      if (kvRes.rows[0]?.payload) {
        payloads.push({ source: 'app_state_kv', data: kvRes.rows[0].payload });
      }
    }

    // Source B: Local JSON snapshot (.data/nidaa-db.json)
    const localFile = path.resolve(process.cwd(), '.data', 'nidaa-db.json');
    if (fs.existsSync(localFile)) {
      const parsed = JSON.parse(fs.readFileSync(localFile, 'utf8')) as LegacySnapshotPayload;
      payloads.push({ source: '.data/nidaa-db.json', data: parsed });
    }

    // Source C: Optional Cloud Firestore collections (only when --from-firestore is passed)
    if (includeFirestore) {
      console.info('2. Reading Firestore collections (users, publicProfiles)...');
      const firestorePayload = await readFirestoreUsers();
      payloads.push({ source: 'firestore', data: firestorePayload });
    }

    if (payloads.length === 0) {
      console.info('No legacy snapshots or Firestore sources selected to import.');
    } else {
      for (const item of payloads) {
        const result = await withPgTransaction((client) =>
          importSnapshotIntoPgTransaction(client, item.data)
        );
        console.info(`Imported source [${item.source}]: +${result.importedUsers} new users.`);
      }
    }

    // Integrity verification across all 14 normalized tables
    const tables = [
      'users',
      'user_profiles',
      'verification_tokens',
      'friendships',
      'blocked_users',
      'conversations',
      'messages',
      'uploaded_files',
      'calls',
      'call_participants',
      'devices',
      'push_subscriptions',
      'sessions',
      'notifications',
    ];

    console.info('\nPostgreSQL Table Verification (source data untouched):');
    for (const table of tables) {
      const countRes = await pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM ${table}`);
      console.info(` - ${table}: ${countRes.rows[0]?.cnt ?? '0'} rows`);
    }
  } finally {
    await closePgPool();
  }
}

runMigration().catch((err) => {
  console.error('Migration failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
