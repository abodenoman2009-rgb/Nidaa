import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { POSTGRES_SCHEMA_SQL } from './postgres-schema.ts';
import { DomainError, migrateLegacySnapshot, type DatabaseSnapshot } from '../server/store.ts';

const REQUIRED_TABLES = [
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

test('POSTGRES_SCHEMA_SQL defines all 14 normalized relational tables and case-insensitive username index', () => {
  for (const table of REQUIRED_TABLES) {
    const pattern = new RegExp(`CREATE TABLE IF NOT EXISTS\\s+${table}\\b`, 'i');
    assert.ok(pattern.test(POSTGRES_SCHEMA_SQL), `Missing table definition for ${table}`);
  }
  assert.ok(
    /CREATE UNIQUE INDEX IF NOT EXISTS\s+user_profiles_username_lower_uidx/i.test(POSTGRES_SCHEMA_SQL),
    'Missing case-insensitive unique username index'
  );
  assert.ok(
    /REFERENCES\s+users\(uid\)\s+ON DELETE CASCADE/i.test(POSTGRES_SCHEMA_SQL),
    'Missing cascading foreign key references to users(uid)'
  );
});

test('migrateLegacySnapshot preserves UIDs and derives unique lowercase usernames when missing', () => {
  const legacy: DatabaseSnapshot = {
    users: [
      {
        uid: 'u_alpha_1',
        email: 'alpha@example.com',
        passwordHash: 'hash',
        emailVerified: true,
        authProvider: 'password',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        uid: 'u_beta_2',
        email: 'beta@example.com',
        passwordHash: 'hash',
        emailVerified: true,
        authProvider: 'password',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    user_profiles: [
      {
        uid: 'u_alpha_1',
        username: 'AlphaUser',
        displayName: 'Alpha',
        avatarUrl: '/src/assets/images/avatar_portrait_one_1795988447085.jpg',
        presence: 'offline',
        allowCallsFrom: 'everyone',
        showOnlineStatus: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        uid: 'u_beta_2',
        username: '',
        displayName: 'Beta User',
        avatarUrl: '/src/assets/images/avatar_portrait_two_1795988445658.jpg',
        presence: 'offline',
        allowCallsFrom: 'friends',
        showOnlineStatus: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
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

  const migrated = migrateLegacySnapshot(legacy);
  assert.equal(migrated.user_profiles[0]?.uid, 'u_alpha_1');
  assert.equal(migrated.user_profiles[0]?.username, 'alphauser');
  assert.equal(migrated.user_profiles[1]?.uid, 'u_beta_2');
  assert.match(migrated.user_profiles[1]!.username, /^[a-z0-9_]{3,24}$/);
});

test('DomainError exposes structured error codes without leaking secrets', () => {
  const err = new DomainError('USERNAME_ALREADY_EXISTS');
  assert.equal(err.code, 'USERNAME_ALREADY_EXISTS');
  assert.equal(err.message, 'USERNAME_ALREADY_EXISTS');
});

test('Runtime app source contains no Cloud Firestore connections or imports', () => {
  const firebaseClient = fs.readFileSync(path.resolve(process.cwd(), 'src/lib/firebase.ts'), 'utf8');
  assert.equal(/firestore/i.test(firebaseClient), false);
  const serverSource = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
  assert.equal(/firestore/i.test(serverSource), false);
});
