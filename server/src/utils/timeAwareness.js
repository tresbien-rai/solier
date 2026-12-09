/**
 * Time Awareness helpers (TL-01 / TL-02, docs/design/TIME_LOCATION_AWARENESS_DESIGN.md)
 *
 * Pure formatting and message-chain stamping utilities:
 *   - `normalizeTimeZone`: validates IANA timezone identifiers (max 100 chars).
 *   - `formatClockParts` / `formatMessageTimestamp`: compact 24-hour weekday +
 *     short timezone string, e.g. `[Wed 2026-12-09 14:38 PST]`.
 *   - `buildCurrentTimeBlock`: `<current_time>...</current_time>` for the
 *     volatile `<current_context>` tail, respecting the Profile privacy boundary
 *     for Home time zone when traveling.
 *   - `stampUserMessages`: prepends immutable timestamps to user messages only
 *     from persisted SQLite rows (`created_at` + `timezone`), keeping prompt
 *     caching prefixes byte-identical across turns and travel.
 */

const { isValidTimeZone } = require('./userProfile');

const MAX_TIMEZONE_CHARS = 100;

/**
 * Validate and trim an IANA timezone identifier. Returns null for empty,
 * overlong, or unrecognised values.
 * @param {unknown} raw
 * @returns {string|null}
 */
function normalizeTimeZone(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_TIMEZONE_CHARS) return null;
  return isValidTimeZone(trimmed) ? trimmed : null;
}

/**
 * Format an epoch-ms timestamp in a validated IANA timezone as
 * `Wed 2026-12-09 14:38 PST` (24-hour, minute precision, DST-aware).
 * Falls back to UTC if `timeZone` is missing/invalid.
 *
 * @param {number} epochMs
 * @param {string|null|undefined} timeZone
 * @returns {string}
 */
function formatClockString(epochMs, timeZone) {
  const safeMs = Number.isFinite(epochMs) ? epochMs : Date.now();
  const tz = normalizeTimeZone(timeZone) || 'UTC';

  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
  });

  const parts = {};
  for (const p of fmt.formatToParts(new Date(safeMs))) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  }

  // Guard against ICU builds that occasionally format midnight as '24'.
  const hour = parts.hour === '24' ? '00' : (parts.hour || '00');
  const minute = parts.minute || '00';
  const tzLabel = (parts.timeZoneName || tz).trim();

  return `${parts.weekday} ${parts.year}-${parts.month}-${parts.day} ${hour}:${minute} ${tzLabel}`;
}

/**
 * Bracketed prefix for user messages: `[Wed 2026-12-09 14:38 PST]`.
 * @param {number} epochMs
 * @param {string|null|undefined} timeZone
 * @returns {string}
 */
function formatMessageTimestamp(epochMs, timeZone) {
  return `[${formatClockString(epochMs, timeZone)}]`;
}

/**
 * Build the volatile `<current_time>` block for `<current_context>`.
 *
 * Privacy boundary (D4):
 *   - When `profileEnabled` is false, `homeTimeZone` is NEVER consulted or
 *     revealed — only `clientTimeZone` (falling back to UTC) is used.
 *   - When `profileEnabled` is true and both `clientTimeZone` and
 *     `homeTimeZone` are set and differ, includes the travel note:
 *     `Thu 2026-12-10 07:38 JST (Asia/Tokyo; home time zone: America/Vancouver)`.
 *
 * @param {Object} opts
 * @param {number} opts.nowMs - Frozen request timestamp (Unix ms)
 * @param {string|null} [opts.clientTimeZone] - Browser's current IANA timezone
 * @param {string|null} [opts.homeTimeZone] - User's Profile Home IANA timezone
 * @param {boolean} [opts.profileEnabled=false] - Whether this persona may see Profile
 * @returns {string}
 */
function buildCurrentTimeBlock({ nowMs, clientTimeZone = null, homeTimeZone = null, profileEnabled = false } = {}) {
  const validClient = normalizeTimeZone(clientTimeZone);
  const validHome = profileEnabled ? normalizeTimeZone(homeTimeZone) : null;
  const activeTz = validClient || validHome || 'UTC';
  const clock = formatClockString(nowMs, activeTz);

  if (validHome && validClient && validHome !== validClient) {
    return `<current_time>${clock} (${activeTz}; home time zone: ${validHome})</current_time>`;
  }
  return `<current_time>${clock} (${activeTz})</current_time>`;
}

/**
 * Prepend a bracketed timestamp prefix to one user message without mutating
 * the input object or content array. Handles both plain-string and multimodal
 * array content blocks cleanly.
 *
 * @param {Object} msg
 * @param {string} stamp
 * @returns {Object}
 */
function prependTimestampToMessage(msg, stamp) {
  if (!msg || !stamp) return msg;
  if (typeof msg.content === 'string') {
    return {
      ...msg,
      content: msg.content ? `${stamp}\n${msg.content}` : stamp,
    };
  }
  if (Array.isArray(msg.content)) {
    const idx = msg.content.findIndex((b) => b && b.type === 'text');
    if (idx !== -1) {
      const next = msg.content.slice();
      const origText = next[idx].text || '';
      next[idx] = { ...next[idx], text: origText ? `${stamp}\n${origText}` : stamp };
      return { ...msg, content: next };
    }
    return { ...msg, content: [{ type: 'text', text: stamp }, ...msg.content] };
  }
  return msg;
}

/**
 * Stamp all `role === 'user'` messages in the request chain using persisted
 * SQLite rows (`created_at` + `timezone`) so historical turns are server-
 * authoritative and byte-identical across turns and travel.
 *
 * Assistant messages are returned unchanged (Stage 1 stamps user turns only).
 *
 * Matching order for each user message:
 *   1. Exact `msg.id` match against `savedRows` (when client supplies ids).
 *   2. Sequential user-turn ordinal match (`userRows[userIndex]`).
 *   3. Unsaved turn fallback (e.g., `/api/chat/preview` before first send):
 *      uses `msg.createdAt` (or `defaultNowMs`) and `msg.timezone` (or
 *      `fallbackTimeZone` / `'UTC'`).
 *
 * @param {Array<Object>} messages - Incoming request messages
 * @param {Array<Object>} savedRows - Persisted DB message rows (ascending created_at)
 * @param {Object} opts
 * @param {string|null} [opts.fallbackTimeZone='UTC'] - Cache-stable fallback for legacy NULL timezone rows (Home TZ if profileEnabled, else UTC)
 * @param {number} [opts.defaultNowMs] - Frozen request time for unsaved messages
 * @returns {Array<Object>}
 */
function stampUserMessages(messages, savedRows = [], { fallbackTimeZone = 'UTC', defaultNowMs = Date.now() } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return messages || [];

  const stableFallback = normalizeTimeZone(fallbackTimeZone) || 'UTC';
  const rowsById = new Map();
  const userRows = [];
  for (const row of savedRows || []) {
    if (!row) continue;
    if (row.id) rowsById.set(row.id, row);
    if (row.role === 'user') userRows.push(row);
  }

  let userIdx = 0;
  return messages.map((msg) => {
    if (!msg || msg.role !== 'user') return msg;

    let matched = (typeof msg.id === 'string' && msg.id) ? rowsById.get(msg.id) : null;
    if (!matched && userIdx < userRows.length) {
      matched = userRows[userIdx];
    }
    userIdx++;

    const epochMs = matched && Number.isFinite(matched.created_at)
      ? matched.created_at
      : (Number.isFinite(msg.createdAt) ? msg.createdAt : defaultNowMs);

    const tz = (matched && normalizeTimeZone(matched.timezone))
      || (!matched && normalizeTimeZone(msg.timezone))
      || stableFallback;

    const stamp = formatMessageTimestamp(epochMs, tz);
    return prependTimestampToMessage(msg, stamp);
  });
}

module.exports = {
  MAX_TIMEZONE_CHARS,
  normalizeTimeZone,
  formatClockString,
  formatMessageTimestamp,
  buildCurrentTimeBlock,
  prependTimestampToMessage,
  stampUserMessages,
};
