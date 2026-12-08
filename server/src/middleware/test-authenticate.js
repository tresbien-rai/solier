/**
 * Authentication & Sliding Session Test Script
 * Run with: node src/middleware/test-authenticate.js
 */

const assert = require('node:assert/strict');
const jwt = require('jsonwebtoken');

// Set test secrets if not set
if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = 'test-jwt-secret-for-development-only';
}

const config = require('../config');
const {
  authenticate,
  generateToken,
  verifyToken,
  shouldRefreshSession,
  maybeRefreshSessionCookie,
} = require('./authenticate');

let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`   ✓ ${name}`);
  } catch (err) {
    failures++;
    console.error(`   ✗ ${name}: ${err.message}`);
  }
}

function makeRes() {
  const cookies = [];
  return {
    headersSent: false,
    cookies,
    cookie(name, value, opts) {
      cookies.push({ name, value, opts });
    },
  };
}

console.log('='.repeat(60));
console.log('Authentication & Sliding Session Tests');
console.log('='.repeat(60));

const user = {
  userId: 'test-user-123',
  email: 'test@example.com',
  displayName: 'Test User',
};

console.log('\n1. Token generation & verification...');
const token = generateToken(user);

check('generates a valid 30-day JWT with user claims', () => {
  const decoded = verifyToken(token);
  assert.ok(decoded);
  assert.equal(decoded.userId, user.userId);
  assert.equal(decoded.email, user.email);
  assert.equal(decoded.displayName, user.displayName);
  assert.equal(decoded.exp - decoded.iat, 30 * 24 * 60 * 60);
  assert.equal(config.sessionMaxAgeMs, 30 * 24 * 60 * 60 * 1000);
});

check('rejects invalid and tampered tokens', () => {
  assert.equal(verifyToken('invalid.token.here'), null);
  const tampered = token.slice(0, -5) + 'XXXXX';
  assert.equal(verifyToken(tampered), null);
});

console.log('\n2. Sliding session refresh rules...');
check('does not refresh a freshly issued token (< 24h old)', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  assert.equal(shouldRefreshSession({ iat: nowSec - 3600 }, nowSec), false);
  const res = makeRes();
  assert.equal(maybeRefreshSessionCookie(res, { ...user, iat: nowSec - 3600 }, nowSec), false);
  assert.equal(res.cookies.length, 0);
});

check('refreshes a token at or past the 24h threshold with a 30-day cookie', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const oldIat = nowSec - config.sessionRefreshAfterSeconds - 60;
  assert.equal(shouldRefreshSession({ iat: oldIat }, nowSec), true);
  const res = makeRes();
  assert.equal(maybeRefreshSessionCookie(res, { ...user, iat: oldIat }, nowSec), true);
  assert.equal(res.cookies.length, 1);
  assert.equal(res.cookies[0].name, 'token');
  assert.equal(res.cookies[0].opts.httpOnly, true);
  assert.equal(res.cookies[0].opts.sameSite, 'lax');
  assert.equal(res.cookies[0].opts.maxAge, config.sessionMaxAgeMs);
  const refreshed = verifyToken(res.cookies[0].value);
  assert.equal(refreshed.userId, user.userId);
  assert.ok(refreshed.iat > oldIat);
});

check('does not write a cookie if headers were already sent', () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const res = makeRes();
  res.headersSent = true;
  assert.equal(
    maybeRefreshSessionCookie(res, { ...user, iat: nowSec - 100000 }, nowSec),
    false
  );
  assert.equal(res.cookies.length, 0);
});

console.log('\n3. authenticate middleware...');
const nowSec = Math.floor(Date.now() / 1000);
const staleToken = jwt.sign(
  {
    userId: user.userId,
    email: user.email,
    displayName: user.displayName,
    iat: nowSec - 2 * 24 * 60 * 60, // 2 days ago
    exp: nowSec + 28 * 24 * 60 * 60, // still valid for 28 days
  },
  config.jwtSecret
);

check('cookie-authenticated request with fresh token does not re-issue cookie', () => {
  const req = { headers: {}, cookies: { token }, query: {} };
  const res = makeRes();
  let nextErr = 'not-called';
  authenticate(req, res, (err) => { nextErr = err; });
  assert.equal(nextErr, undefined);
  assert.equal(req.user.userId, user.userId);
  assert.equal(res.cookies.length, 0);
});

check('cookie-authenticated request with >24h token slides the cookie forward', () => {
  const req = { headers: {}, cookies: { token: staleToken }, query: {} };
  const res = makeRes();
  let nextErr = 'not-called';
  authenticate(req, res, (err) => { nextErr = err; });
  assert.equal(nextErr, undefined);
  assert.equal(req.user.userId, user.userId);
  assert.equal(res.cookies.length, 1);
  assert.equal(res.cookies[0].opts.maxAge, config.sessionMaxAgeMs);
});

check('Bearer-authenticated request with >24h token does NOT write a cookie', () => {
  const req = { headers: { authorization: `Bearer ${staleToken}` }, cookies: {}, query: {} };
  const res = makeRes();
  let nextErr = 'not-called';
  authenticate(req, res, (err) => { nextErr = err; });
  assert.equal(nextErr, undefined);
  assert.equal(req.user.userId, user.userId);
  assert.equal(res.cookies.length, 0);
});

check('expired token is rejected with AUTH_ERROR', () => {
  const expiredToken = jwt.sign(
    {
      userId: user.userId,
      email: user.email,
      displayName: user.displayName,
      iat: nowSec - 31 * 24 * 60 * 60,
      exp: nowSec - 60,
    },
    config.jwtSecret
  );
  const req = { headers: {}, cookies: { token: expiredToken }, query: {} };
  const res = makeRes();
  let capturedErr = null;
  authenticate(req, res, (err) => { capturedErr = err; });
  assert.ok(capturedErr);
  assert.equal(capturedErr.code, 'AUTH_ERROR');
  assert.equal(res.cookies.length, 0);
});

console.log('\n' + '='.repeat(60));
if (failures > 0) {
  console.log(`${failures} authentication test(s) FAILED`);
  console.log('='.repeat(60));
  process.exit(1);
}
console.log('All authentication tests passed!');
console.log('='.repeat(60));
