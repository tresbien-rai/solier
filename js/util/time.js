/**
 * Client-side Time Awareness utilities (TL-01 / TL-02,
 * docs/design/TIME_LOCATION_AWARENESS_DESIGN.md).
 *
 * Pure ES module (no DOM imports) so both browser views and Node unit tests
 * (`tests/time-ui.test.js`) can import it directly.
 */

import { getLocale, t } from '../i18n.js';

// Matches one or more leading server-format timestamps echoed by a model at the
// start of an assistant reply, e.g. `[Wed 2026-12-09 14:38 PST]`.
const LEADING_TIMESTAMPS = /^(?:\s*\[(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?:\s+[^\]]{1,24})?\]\s*)+/;

/**
 * Best-effort current browser IANA time zone (e.g., "America/Vancouver").
 * Returns null if unavailable.
 * @returns {string|null}
 */
export function getClientTimeZone() {
    try {
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        return (typeof tz === 'string' && tz.trim()) ? tz.trim() : null;
    } catch {
        return null;
    }
}

/**
 * Strip any accidentally echoed leading `[Day YYYY-MM-DD HH:MM TZ]` prefix from
 * an assistant reply (mirroring `stripToolTrail`). Mid-text timestamps are left
 * untouched.
 * @param {string} text
 * @returns {string}
 */
export function stripLeadingTimestamp(text) {
    if (typeof text !== 'string' || !text) return text || '';
    return text.replace(LEADING_TIMESTAMPS, '');
}

/**
 * Format a persisted message timestamp (`createdAt` epoch ms) for subtle display
 * in the chat message header using native `Intl.DateTimeFormat` locale rules.
 *
 * - Same calendar day as `nowMs` → time only (e.g., "2:38 PM")
 * - Same calendar year → month + day + time (e.g., "Dec 9, 2:38 PM")
 * - Prior year → month + day + year + time (e.g., "Dec 9, 2025, 2:38 PM")
 * - Tooltip (`full`) shows full weekday, date, time, and timezone — plus a
 *   brief "(sent in <tz>)" note when the message was sent from a different
 *   timezone than the viewer's current device timezone.
 *
 * @param {number|null|undefined} epochMs
 * @param {Object} [opts]
 * @param {number} [opts.nowMs]
 * @param {string|null} [opts.messageTimeZone] - Stored messages.timezone, if any
 * @param {string|null} [opts.viewerTimeZone] - Override for deterministic tests
 * @param {string|undefined} [opts.locale] - Override locale for tests
 * @returns {{ label: string, full: string, iso: string }|null}
 */
export function formatMessageTimeDisplay(epochMs, {
    nowMs = Date.now(),
    messageTimeZone = null,
    viewerTimeZone = undefined,
    locale = undefined,
} = {}) {
    if (!Number.isFinite(epochMs) || epochMs <= 0) return null;

    const d = new Date(epochMs);
    const now = new Date(Number.isFinite(nowMs) ? nowMs : Date.now());
    const activeTz = viewerTimeZone !== undefined ? viewerTimeZone : getClientTimeZone();
    const activeLocale = locale !== undefined ? locale : getLocale();
    const tzOpt = activeTz ? { timeZone: activeTz } : {};

    // Compare calendar date in the viewer's timezone so midnight boundaries
    // match what the user actually sees on their clock.
    let sameDay = false;
    let sameYear = false;
    try {
        const ymdFmt = new Intl.DateTimeFormat('en-CA', { ...tzOpt, year: 'numeric', month: '2-digit', day: '2-digit' });
        const dKey = ymdFmt.format(d);
        const nowKey = ymdFmt.format(now);
        sameDay = dKey === nowKey;
        sameYear = dKey.slice(0, 4) === nowKey.slice(0, 4);
    } catch {
        sameDay = d.toDateString() === now.toDateString();
        sameYear = d.getFullYear() === now.getFullYear();
    }

    const labelOpts = sameDay
        ? { ...tzOpt, hour: 'numeric', minute: '2-digit' }
        : sameYear
            ? { ...tzOpt, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }
            : { ...tzOpt, month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' };

    const fullOpts = {
        ...tzOpt,
        weekday: 'short',
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        timeZoneName: 'short',
    };

    let label;
    let full;
    try {
        label = d.toLocaleString(activeLocale, labelOpts);
        full = d.toLocaleString(activeLocale, fullOpts);
    } catch {
        label = d.toLocaleTimeString(activeLocale, { hour: 'numeric', minute: '2-digit' });
        full = d.toLocaleString(activeLocale);
    }

    if (typeof messageTimeZone === 'string' && messageTimeZone.trim() && activeTz && messageTimeZone.trim() !== activeTz) {
        const tz = messageTimeZone.trim();
        full += ` · ${t('time.sentIn', { timeZone: tz }, `sent in ${tz}`, activeLocale)}`;
    }

    return { label, full, iso: d.toISOString() };
}
