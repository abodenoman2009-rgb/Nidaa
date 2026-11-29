import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  SlidingWindowRateLimiter,
  confinePath,
  generateNumericCode,
  hashPassword,
  hashToken,
  verifyPassword,
} from './security';

test('Argon2id hashes password and verifies correctly', async () => {
  const hash = await hashPassword('NidaaSecure123!');
  assert.ok(hash.startsWith('$argon2id$'));
  assert.equal(await verifyPassword(hash, 'NidaaSecure123!'), true);
  assert.equal(await verifyPassword(hash, 'WrongPassword1'), false);
});

test('hashToken produces deterministic SHA-256 digest without returning raw token', () => {
  const a = hashToken('secret-token');
  const b = hashToken('secret-token');
  assert.equal(a, b);
  assert.equal(a.length, 64);
  assert.notEqual(a, 'secret-token');
});

test('generateNumericCode matches expected 6-digit format', () => {
  assert.match(generateNumericCode(6), /^\d{6}$/);
});

test('confinePath blocks traversal attempts', () => {
  const base = '/tmp/nidaa-uploads';
  const valid = confinePath(base, 'photo-123.png');
  assert.equal(valid, path.resolve(base, 'photo-123.png'));
  assert.equal(confinePath(base, '..'), null);
  assert.equal(confinePath(base, '.'), null);
  assert.equal(confinePath(base, 'bad\0file.png'), null);
});

test('SlidingWindowRateLimiter blocks excess requests and resets after window', () => {
  const limiter = new SlidingWindowRateLimiter(3, 1000);
  assert.equal(limiter.consume('ip:1', 100).allowed, true);
  assert.equal(limiter.consume('ip:1', 200).allowed, true);
  assert.equal(limiter.consume('ip:1', 300).allowed, true);
  const blocked = limiter.consume('ip:1', 400);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds >= 1);
  assert.equal(limiter.consume('ip:1', 1500).allowed, true);
});
