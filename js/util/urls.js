/**
 * Web URL detection & normalization helpers (WS-06b).
 *
 * Pure, dependency-free browser module for turning pasted `http(s)://` URLs
 * into composer link chips while letting YouTube video detection take priority
 * on video-capable models.
 */

import { normalizeYouTubeUrl } from './youtube.js';

const URL_TOKEN_RE = /https?:\/\/[^\s<>"]+/gi;
const LOCAL_SUFFIXES = ['.localhost', '.local', '.internal'];

function stripTrailingPunctuation(token) {
    let s = String(token || '').trim().replace(/[.,;:!?\]["']+$/g, '');
    while (s.endsWith(')')) {
        const opens = (s.match(/\(/g) || []).length;
        const closes = (s.match(/\)/g) || []).length;
        if (closes <= opens) break;
        s = s.slice(0, -1).replace(/[.,;:!?\]["']+$/g, '');
    }
    return s;
}

/**
 * Normalize one HTTP(S) URL string into `{ url, raw, host, label }`, or null.
 * Rejects non-HTTP(S) schemes, embedded credentials, and localhost/internal hosts.
 * @param {string} raw
 * @returns {{ url: string, raw: string, host: string, label: string } | null}
 */
export function normalizeWebUrl(raw) {
    if (typeof raw !== 'string') return null;
    const cleaned = stripTrailingPunctuation(raw);
    if (!cleaned) return null;

    let parsed;
    try {
        parsed = new URL(cleaned);
    } catch {
        return null;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;

    const rawHost = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
    if (!rawHost) return null;
    if (rawHost === 'localhost' || LOCAL_SUFFIXES.some((suffix) => rawHost.endsWith(suffix))) {
        return null;
    }

    const host = rawHost.replace(/^www\./, '');
    const path = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
    const fullLabel = `${host}${path}`;
    const label = fullLabel.length > 42 ? `${fullLabel.slice(0, 41)}…` : fullLabel;

    return {
        url: parsed.href,
        raw: cleaned,
        host,
        label,
    };
}

/**
 * Extract unique normalized HTTP(S) URLs referenced in free text.
 * @param {string} text
 * @param {{ excludeYouTube?: boolean }} [opts]
 * @returns {Array<{ url: string, raw: string, host: string, label: string }>}
 */
export function extractWebUrls(text, opts = {}) {
    if (typeof text !== 'string' || !/https?:\/\//i.test(text)) return [];
    const excludeYouTube = Boolean(opts.excludeYouTube);
    const seen = new Set();
    const out = [];

    const matches = text.match(URL_TOKEN_RE) || [];
    for (const token of matches) {
        if (excludeYouTube && normalizeYouTubeUrl(token)) continue;
        const norm = normalizeWebUrl(token);
        if (norm && !seen.has(norm.url)) {
            seen.add(norm.url);
            out.push(norm);
        }
    }
    return out;
}
