import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, api, getAuthToken, setAuthToken } from './api';
import type { UserAccount } from '../shared/types';

const testUser = {
  uid: 'u_test',
  username: 'test_user',
  email: 'test@example.com',
  emailVerified: true,
  authProvider: 'password',
  displayName: 'Test User',
  avatarUrl: '/avatar.png',
  presence: 'offline',
  allowCallsFrom: 'everyone',
  showOnlineStatus: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
} satisfies UserAccount;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function mockFetch(implementation: typeof fetch): () => void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = implementation;
  return () => {
    globalThis.fetch = originalFetch;
    setAuthToken(null);
  };
}

test('login returns user and retains the bearer token for later API requests', async () => {
  const restore = mockFetch(async (input, init) => {
    assert.equal(String(input), '/api/auth/login');
    assert.equal(init?.method, 'POST');
    return jsonResponse({ token: 'test-session-token', user: testUser });
  });

  try {
    const result = await api.login({ email: 'test@example.com', password: 'valid-pass' });
    assert.equal(result.user.uid, testUser.uid);
    assert.equal(getAuthToken(), 'test-session-token');
  } finally {
    restore();
  }
});

test('invalid credentials are reported as a structured authentication error', async () => {
  const restore = mockFetch(async () => jsonResponse({ error: 'INVALID_CREDENTIALS' }, 401));
  try {
    await assert.rejects(api.login({ email: 'test@example.com', password: 'wrong' }), (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 401);
      assert.equal(error.code, 'INVALID_CREDENTIALS');
      return true;
    });
    assert.equal(getAuthToken(), null);
  } finally {
    restore();
  }
});

test('an explicitly expired session clears the in-memory token', async () => {
  const restore = mockFetch(async () => jsonResponse({ authenticated: false }));
  setAuthToken('expired-token');
  try {
    const result = await api.getSession();
    assert.deepEqual(result, { authenticated: false });
    assert.equal(getAuthToken(), null);
  } finally {
    restore();
  }
});

test('transient session endpoint/database failures preserve a recently authenticated account', async () => {
  const restore = mockFetch(async (input) => {
    if (String(input) === '/api/auth/login') {
      return jsonResponse({ token: 'good-token', user: testUser });
    }
    return jsonResponse({ error: 'DATABASE_UNAVAILABLE' }, 503);
  });
  try {
    await api.login({ email: testUser.email, password: 'valid-pass' });
    const session = await api.getSession();
    assert.equal(session.authenticated, true);
    if (session.authenticated) assert.equal(session.user.uid, testUser.uid);
    assert.equal(getAuthToken(), 'good-token');
  } finally {
    restore();
  }
});

test('friends, conversations, and calls failures do not prevent authenticated workspace startup', async () => {
  const restore = mockFetch(async (input) => {
    const path = String(input);
    if (path === '/api/auth/login') {
      return jsonResponse({ token: 'good-token', user: testUser });
    }
    if (path === '/api/auth/session') {
      return jsonResponse({ authenticated: true, user: testUser, sessions: [], devices: [] });
    }
    return jsonResponse({ error: 'INTERNAL_SERVER_ERROR' }, 500);
  });
  try {
    await api.login({ email: testUser.email, password: 'valid-pass' });
    const session = await api.getSession();
    assert.equal(session.authenticated, true);
    assert.deepEqual(await api.getFriends(), { friendships: [], blocked: [] });
    assert.deepEqual(await api.getConversations(), { conversations: [] });
    assert.deepEqual(await api.getCalls(), { calls: [] });
    assert.equal(getAuthToken(), 'good-token');
  } finally {
    restore();
  }
});

test('a workspace 401 is not treated as a successful optional data response', async () => {
  const restore = mockFetch(async () => jsonResponse({ error: 'UNAUTHORIZED' }, 401));
  try {
    await assert.rejects(api.getFriends(), (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 401);
      return true;
    });
  } finally {
    restore();
  }
});
