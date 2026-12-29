/**
 * Pure helpers for Solier's `[expression: name]` control tags.
 *
 * Kept dependency-free (only imports pure tool-trail stripping) so both
 * browser modules (`js/chat/expressions.js`) and Node unit tests
 * (`tests/expression-tags.test.js`) can import it directly.
 */

import { stripToolTrail } from './tool-trail.js';
import { stripLeadingTimestamp } from './time.js';

export const TAG_OPEN = '[expression:';
export const MAX_TAG_NAME_LENGTH = 40;
export const VALID_EXPRESSION_NAME = /^[a-z0-9][a-z0-9_-]{0,30}$/i;

export const EXPRESSION_TAG_RE = /\[expression:\s*([\w -]+)\]/gi;
export const EXPRESSION_TAG_STRIP_RE = /\[expression:\s*[\w -]+\][ \t]*(?:\r?\n)?/gi;
export const LEADING_EXPRESSION_TAG = /^\s*\[expression:\s*([\w -]+)\]\s*/i;

/**
 * Re-attach a saved historical expression as a leading `[expression: <name>]`
 * tag on outbound assistant history turns (EX-01).
 *
 * Pure and deterministic: because `msg.meta.expression` is immutable once an
 * assistant turn finishes, historical turns stay byte-identical from turn to
 * turn and preserve prompt caching (PC-01). Gated off via `include: false`
 * when Aux Expressions (Option B) is active so the main model is never primed
 * by example into emitting inline tags.
 *
 * @param {string} content
 * @param {string|null|undefined} expression
 * @param {{ include?: boolean, reservedName?: string }} [opts]
 * @returns {string}
 */
export function withExpressionPrefix(content, expression, { include = true, reservedName = 'working' } = {}) {
    if (!include || typeof content !== 'string' || typeof expression !== 'string') {
        return content;
    }
    const clean = expression.trim();
    const lower = clean.toLowerCase();
    if (!clean || !VALID_EXPRESSION_NAME.test(clean) || lower === reservedName || lower === 'generating') {
        return content;
    }
    if (LEADING_EXPRESSION_TAG.test(content)) {
        return content;
    }
    return content ? `[expression: ${clean}] ${content}` : `[expression: ${clean}]`;
}

/**
 * Could `text` still grow into a complete `[expression: name]` tag?
 * Two phases: still typing out `[expression:` itself, or past the opener and
 * accumulating a plausible name that hasn't closed yet.
 * @param {string} text
 * @returns {boolean}
 */
export function isPartialExpressionTag(text) {
    if (typeof text !== 'string' || text.length === 0) return false;
    const lower = text.toLowerCase();
    if (lower.length < TAG_OPEN.length) return TAG_OPEN.startsWith(lower);
    if (!lower.startsWith(TAG_OPEN)) return false;
    const name = text.slice(TAG_OPEN.length);
    return !name.includes(']') && name.length <= MAX_TAG_NAME_LENGTH && /^[\w -]*$/.test(name);
}

/**
 * Find the declared expression in `text` (using the LAST valid match, so a
 * post-tool round overrides an earlier one). Returns `null` if no valid
 * non-reserved expression tag is found.
 * @param {string} text
 * @param {Object} expressionsMap
 * @param {string} [reservedName='working']
 * @returns {string|null}
 */
export function findDeclaredExpression(text, expressionsMap, reservedName = 'working') {
    if (typeof text !== 'string' || !text || !expressionsMap || typeof expressionsMap !== 'object') {
        return null;
    }
    const matches = [...text.matchAll(EXPRESSION_TAG_RE)];
    for (let i = matches.length - 1; i >= 0; i--) {
        const exprName = matches[i][1].trim().toLowerCase();
        if (!exprName || exprName === reservedName || exprName === 'generating') continue;
        if (Object.prototype.hasOwnProperty.call(expressionsMap, exprName) && expressionsMap[exprName]) {
            return exprName;
        }
    }
    return null;
}

/**
 * Clean control tokens out of a finished reply: expression tags anywhere in
 * the message, plus any leading `<tool_trail>` copied from history.
 * @param {string} text
 * @returns {string}
 */
export function stripExpressionTag(text) {
    if (!text) return '';
    const noExpr = String(text).replace(EXPRESSION_TAG_STRIP_RE, '');
    return stripLeadingTimestamp(stripToolTrail(noExpr)).trim();
}

/**
 * Strip complete expression tags anywhere in a streaming reply and withhold a
 * trailing partial `[expression:...` opener until it completes or diverges.
 * Preserves internal whitespace (such as tool-round `\n\n` breaks) so recorded
 * tool offsets remain aligned.
 * @param {string} text - Accumulated text (prefill already stripped)
 * @returns {{ display: string, expression: string|null, pending: boolean }}
 */
export function filterStreamingExpressionTags(text) {
    let expression = null;
    let clean = String(text || '').replace(EXPRESSION_TAG_STRIP_RE, (match) => {
        const inner = match.match(/\[expression:\s*([\w -]+)\]/i);
        if (inner) {
            const name = inner[1].trim().toLowerCase();
            if (name) expression = name;
        }
        return '';
    });
    clean = stripLeadingTimestamp(stripToolTrail(clean));

    let pending = false;
    const lastOpen = clean.lastIndexOf('[');
    if (lastOpen !== -1 && isPartialExpressionTag(clean.slice(lastOpen))) {
        clean = clean.slice(0, lastOpen);
        pending = true;
    }

    const display = clean.replace(/^\s+/, '');
    return { display, expression, pending };
}

/** Backwards-compatible alias for callers expecting the leading-tag splitter. */
export function splitLeadingExpressionTag(text) {
    return filterStreamingExpressionTags(text);
}
