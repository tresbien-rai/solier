/**
 * YouTube URL detection & normalization helpers (MM-04).
 *
 * Pure, dependency-free browser module matching the strict validation rules in
 * `server/src/providers/geminiFiles.js`. Only canonical watch/shorts/live/
 * youtu.be URLs with valid 11-character video IDs are accepted.
 */

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const ALLOWED_YT_HOSTS = new Set([
    'youtube.com',
    'www.youtube.com',
    'm.youtube.com',
    'youtu.be',
    'www.youtu.be',
]);

const URL_TOKEN_RE = /https?:\/\/[^\s<>"')]+/gi;

/**
 * Normalize a single YouTube URL into `{ videoId, url, thumbnailUrl }`, or null.
 * @param {string} raw
 * @returns {{ videoId: string, url: string, thumbnailUrl: string } | null}
 */
export function normalizeYouTubeUrl(raw) {
    if (typeof raw !== 'string') return null;
    const cleaned = raw.trim().replace(/[.,;:!?]+$/, '');
    if (!cleaned) return null;
    let parsed;
    try {
        parsed = new URL(cleaned);
    } catch {
        return null;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    const host = parsed.hostname.toLowerCase();
    if (!ALLOWED_YT_HOSTS.has(host)) return null;

    let videoId = null;
    if (host === 'youtu.be' || host === 'www.youtu.be') {
        const seg = parsed.pathname.split('/').filter(Boolean)[0];
        if (seg) videoId = seg;
    } else if (parsed.pathname === '/watch') {
        videoId = parsed.searchParams.get('v');
    } else if (parsed.pathname.startsWith('/shorts/') || parsed.pathname.startsWith('/live/')) {
        const seg = parsed.pathname.split('/').filter(Boolean)[1];
        if (seg) videoId = seg;
    }

    if (!videoId || !YOUTUBE_ID_RE.test(videoId)) return null;
    return {
        videoId,
        url: `https://www.youtube.com/watch?v=${videoId}`,
        thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    };
}

/**
 * Extract unique normalized YouTube videos referenced in free text.
 * @param {string} text
 * @returns {Array<{ videoId: string, url: string, thumbnailUrl: string }>}
 */
export function extractYouTubeUrls(text) {
    if (typeof text !== 'string' || !text.includes('youtu')) return [];
    const seen = new Set();
    const out = [];
    const matches = text.match(URL_TOKEN_RE) || [];
    for (const token of matches) {
        const yt = normalizeYouTubeUrl(token);
        if (yt && !seen.has(yt.videoId)) {
            seen.add(yt.videoId);
            out.push({ ...yt, raw: token });
        }
    }
    return out;
}
