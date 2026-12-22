/**
 * Account-Wide Usage Ledger Routes (U-06, docs/design/USAGE_DASHBOARD_DESIGN.md)
 *
 * Exposes `GET /api/usage` returning the authenticated user's account-wide
 * token, search, and image-generation rollups across active chats, deleted
 * chats (`conversation_id IS NULL`), and chatless background tasks.
 *
 * Query parameters:
 *   - `from`: optional integer Unix ms lower bound (inclusive)
 *   - `to`:   optional integer Unix ms upper bound (exclusive, half-open `[from, to)`)
 *   - `tz`:   optional IANA timezone string for `byDay` (`YYYY-MM-DD`) bucketing (default `'UTC'`)
 *   - `provider`: optional provider id filter (e.g. `'anthropic'`, `'google'`, `'openai'`)
 */

const express = require('express');
const dal = require('../db/dal');
const { authenticate } = require('../middleware/authenticate');
const { asyncHandler } = require('../middleware/errorHandler');
const AppError = require('../utils/AppError');

const router = express.Router();
router.use(authenticate);

/**
 * Parse an optional integer Unix-millisecond query parameter.
 * @param {unknown} raw
 * @param {string} name
 * @returns {number|null}
 */
function parseOptionalTimestamp(raw, name) {
  if (raw === undefined || raw === null || raw === '') return null;
  const str = String(raw).trim();
  if (!/^-?\d+$/.test(str)) {
    throw AppError.validation(`Query parameter "${name}" must be an integer Unix millisecond timestamp.`);
  }
  const num = Number(str);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw AppError.validation(`Query parameter "${name}" must be a non-negative integer timestamp.`);
  }
  return num;
}

/**
 * Validate an optional IANA timezone string (rejecting unknown identifiers with 400
 * rather than silently bucketing days in UTC when the caller expected local dates).
 * @param {unknown} raw
 * @returns {string}
 */
function parseOptionalTimeZone(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return 'UTC';
  const tz = String(raw).trim();
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    throw AppError.validation(`Invalid IANA time zone: "${tz}".`);
  }
}

router.get('/', asyncHandler(async (req, res) => {
  const fromMs = parseOptionalTimestamp(req.query.from, 'from');
  const toMs = parseOptionalTimestamp(req.query.to, 'to');
  if (fromMs !== null && toMs !== null && toMs < fromMs) {
    throw AppError.validation('Query parameter "to" must be greater than or equal to "from".');
  }

  const timeZone = parseOptionalTimeZone(req.query.tz);
  const provider = typeof req.query.provider === 'string' && req.query.provider.trim()
    ? req.query.provider.trim()
    : null;

  const summary = dal.summariseAccountUsage(req.user.userId, {
    fromMs,
    toMs,
    timeZone,
    provider,
  });

  res.json(summary);
}));

module.exports = router;
