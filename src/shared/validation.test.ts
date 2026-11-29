import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canTransitionCallStatus,
  deriveFallbackUsername,
  formatCallDuration,
  isSafeMediaUrl,
  isValidEmail,
  isValidSafeId,
  isValidUsername,
  makePairId,
  normalizeEmail,
  normalizeUsername,
  validateDisplayName,
  validatePasswordStrength,
  validateUsername,
} from './validation';

test('email normalization and validation', () => {
  assert.equal(normalizeEmail('  User@Example.COM '), 'user@example.com');
  assert.equal(isValidEmail('user@example.com'), true);
  assert.equal(isValidEmail('bad-email'), false);
  assert.equal(isValidEmail('a@b.c'), false);
});

test('password strength validation', () => {
  assert.deepEqual(validatePasswordStrength('short1'), { valid: false, reason: 'too_short' });
  assert.deepEqual(validatePasswordStrength('onlyletters'), { valid: false, reason: 'weak' });
  assert.deepEqual(validatePasswordStrength('12345678'), { valid: false, reason: 'weak' });
  assert.deepEqual(validatePasswordStrength('StrongPass1'), { valid: true });
});

test('display name sanitization and bounds', () => {
  assert.equal(validateDisplayName('   '), null);
  assert.equal(validateDisplayName('A'), null);
  assert.equal(validateDisplayName('  سارة أحمد \n '), 'سارة أحمد');
});

test('safe ID and username validation', () => {
  assert.equal(isValidSafeId('user_123-abc'), true);
  assert.equal(isValidSafeId('../etc/passwd'), false);
  assert.equal(normalizeUsername(' @Ahmed_Ali99 '), 'ahmed_ali99');
  assert.equal(isValidUsername('Ahmed_Ali99'), true);
  assert.equal(validateUsername('  @Nidaa_User1 '), 'nidaa_user1');
  assert.equal(validateUsername('ab'), null);
  assert.equal(validateUsername('bad-name!'), null);
  assert.equal(validateUsername('عربي'), null);
  assert.match(deriveFallbackUsername('Abode Noman', '_12'), /^[a-z0-9_]{3,24}$/);
});

test('canonical pair ID is symmetric', () => {
  assert.equal(makePairId('u_b', 'u_a'), 'u_a__u_b');
  assert.equal(makePairId('u_a', 'u_b'), 'u_a__u_b');
});

test('safe media URL blocks javascript and traversal', () => {
  assert.equal(isSafeMediaUrl('javascript:alert(1)'), false);
  assert.equal(isSafeMediaUrl('data:text/html,<script>'), false);
  assert.equal(isSafeMediaUrl('/api/uploads/../secret'), false);
  assert.equal(isSafeMediaUrl('/api/uploads/abc-123.png'), true);
  assert.equal(isSafeMediaUrl('/src/assets/images/avatar_1.jpg'), true);
});

test('call state machine enforces terminal locking and actor roles', () => {
  assert.equal(canTransitionCallStatus('ringing', 'active', 'callee'), true);
  assert.equal(canTransitionCallStatus('ringing', 'active', 'caller'), false);
  assert.equal(canTransitionCallStatus('ringing', 'rejected', 'callee'), true);
  assert.equal(canTransitionCallStatus('ringing', 'missed', 'caller'), true);
  assert.equal(canTransitionCallStatus('active', 'ended', 'caller'), true);
  assert.equal(canTransitionCallStatus('active', 'ended', 'callee'), true);
  assert.equal(canTransitionCallStatus('ended', 'active', 'callee'), false);
  assert.equal(canTransitionCallStatus('rejected', 'active', 'callee'), false);
  assert.equal(canTransitionCallStatus('missed', 'active', 'caller'), false);
});

test('call duration formatter uses tabular MM:SS and HH:MM:SS', () => {
  assert.equal(formatCallDuration(0), '00:00');
  assert.equal(formatCallDuration(65), '01:05');
  assert.equal(formatCallDuration(3661), '01:01:01');
});
