/**
 * Drive error wording & 404 handling test
 *
 * Pins `wrapDriveError` so non-auth failures (404 missing file, 403 quota/perm,
 * 429 rate limit, 5xx/network outages) report their real cause instead of
 * telling the user to reconnect their Google account.
 *
 * Run with: node src/utils/test-driveerror.js
 */

const assert = require('node:assert');
const AppError = require('./AppError');
const { wrapDriveError } = require('./drive');

console.log('='.repeat(60));
console.log('Drive Error Wording Test');
console.log('='.repeat(60));

let failures = 0;
function check(label, fn) {
  try {
    fn();
    console.log(`   ✓ ${label}`);
  } catch (err) {
    console.log(`   ✗ ${label}`);
    console.log(`      ${err.message}`);
    failures++;
  }
}

check('passes through an existing AppError untouched', () => {
  const original = AppError.drive('Custom message');
  assert.strictEqual(wrapDriveError(original, 'op'), original);
});

check('401 and invalid_grant ask the user to reconnect', () => {
  const e401 = wrapDriveError({ response: { status: 401 }, message: 'Unauthorized' }, 'downloadFileText');
  assert.strictEqual(e401.code, 'DRIVE_ERROR');
  assert.strictEqual(e401.i18nKey, 'errors.server.driveSessionExpired');
  assert.match(e401.message, /session expired/i);
  assert.match(e401.message, /reconnect/i);

  const eGrant = wrapDriveError({ response: { status: 400, data: { error: 'invalid_grant' } }, message: 'invalid_grant' }, 'downloadFileText');
  assert.strictEqual(eGrant.i18nKey, 'errors.server.driveSessionExpired');
  assert.match(eGrant.message, /session expired/i);
  assert.match(eGrant.message, /reconnect/i);
});

check('404 reports a missing Drive file and does NOT blame auth', () => {
  const e404 = wrapDriveError({ response: { status: 404 }, message: 'File not found' }, 'downloadFileText');
  assert.strictEqual(e404.code, 'DRIVE_ERROR');
  assert.strictEqual(e404.i18nKey, 'errors.server.driveFileMissing');
  assert.ok(e404.i18nParams && typeof e404.i18nParams.brand === 'string');
  assert.match(e404.message, /no longer in Google Drive/i);
  assert.doesNotMatch(e404.message, /reconnect/i);
});

check('403 storageQuotaExceeded reports full Drive storage', () => {
  const eQuota = wrapDriveError(
    { response: { status: 403 }, errors: [{ reason: 'storageQuotaExceeded' }], message: 'Quota' },
    'uploadFile'
  );
  assert.strictEqual(eQuota.i18nKey, 'errors.server.driveQuotaFull');
  assert.match(eQuota.message, /storage is full/i);
  assert.doesNotMatch(eQuota.message, /reconnect/i);
});

check('429 and 403 rateLimitExceeded report temporary rate limiting', () => {
  const e429 = wrapDriveError({ response: { status: 429 }, message: 'Too many requests' }, 'listFiles');
  assert.strictEqual(e429.i18nKey, 'errors.server.driveRateLimited');
  assert.match(e429.message, /rate-limiting/i);
  assert.doesNotMatch(e429.message, /reconnect/i);

  const e403Rate = wrapDriveError(
    { response: { status: 403, data: { error: { errors: [{ reason: 'userRateLimitExceeded' }] } } } },
    'listFiles'
  );
  assert.strictEqual(e403Rate.i18nKey, 'errors.server.driveRateLimited');
  assert.match(e403Rate.message, /rate-limiting/i);
});

check('403 permission error reports denied access', () => {
  const ePerm = wrapDriveError({ response: { status: 403 }, message: 'Forbidden' }, 'downloadFileText');
  assert.strictEqual(ePerm.i18nKey, 'errors.server.driveAccessDenied');
  assert.match(ePerm.message, /denied access/i);
});

check('5xx and transient network errors report Google Drive unreachable', () => {
  const e503 = wrapDriveError({ response: { status: 503 }, message: 'Service Unavailable' }, 'uploadFile');
  assert.strictEqual(e503.i18nKey, 'errors.server.driveUnreachable');
  assert.match(e503.message, /unreachable/i);
  assert.doesNotMatch(e503.message, /reconnect/i);

  const eNet = wrapDriveError({ code: 'ECONNRESET', message: 'socket hang up' }, 'uploadFile');
  assert.strictEqual(eNet.i18nKey, 'errors.server.driveUnreachable');
  assert.match(eNet.message, /unreachable/i);
  assert.doesNotMatch(eNet.message, /reconnect/i);
});

check('unknown errors return a generic unexpected-error notice without blaming auth', () => {
  const eOther = wrapDriveError(new Error('weird glitch'), 'uploadFile');
  assert.strictEqual(eOther.i18nKey, 'errors.server.driveUnexpected');
  assert.match(eOther.message, /unexpected error/i);
  assert.doesNotMatch(eOther.message, /reconnect/i);
});

console.log('\n' + '='.repeat(60));
console.log(failures === 0 ? 'All Drive error wording tests passed!' : `${failures} assertion(s) FAILED`);
console.log('='.repeat(60) + '\n');
process.exit(failures === 0 ? 0 : 1);
