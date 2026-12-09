/**
 * Web Search Sources sanitizer (WS-01, docs/design/WEB_SEARCH_DESIGN.md)
 *
 * Sanitizes persisted / rendered web search payloads before writing to
 * `messages.sources` or emitting over SSE:
 *   - Only `http:` and `https:` URLs are allowed (rejects `javascript:`, `data:`, etc.).
 *   - Deduplicates sources by normalized URL, bounds array lengths and string sizes.
 *   - Returns `null` when nothing meaningful remains so empty payloads are never stored.
 */

const MAX_QUERIES = 16;
const MAX_QUERY_CHARS = 300;
const MAX_SOURCES = 40;
const MAX_TITLE_CHARS = 300;
const MAX_URL_CHARS = 2000;
const MAX_ENTRY_POINT_CHARS = 20000;

/**
 * Validate and normalize an HTTP(S) URL. Returns null for any non-http(s) scheme
 * or unparseable input.
 * @param {unknown} rawUrl
 * @returns {string|null}
 */
function sanitizeHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_URL_CHARS) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return parsed.href;
}

/**
 * Normalize a web search sources payload into `{ queries, sources, searchEntryPointHtml }`
 * or `null` when empty/invalid.
 * @param {unknown} raw
 * @returns {{ queries: string[], sources: Array<{ title: string, url: string }>, searchEntryPointHtml: string|null }|null}
 */
function sanitizeWebSources(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const queries = [];
  const seenQueries = new Set();
  if (Array.isArray(raw.queries)) {
    for (const q of raw.queries) {
      if (typeof q !== 'string') continue;
      const clean = q.replace(/\s+/g, ' ').trim().slice(0, MAX_QUERY_CHARS);
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (seenQueries.has(key)) continue;
      seenQueries.add(key);
      queries.push(clean);
      if (queries.length >= MAX_QUERIES) break;
    }
  }

  const sources = [];
  const seenUrls = new Set();
  if (Array.isArray(raw.sources)) {
    for (const s of raw.sources) {
      if (!s || typeof s !== 'object') continue;
      const url = sanitizeHttpUrl(s.url);
      if (!url || seenUrls.has(url)) continue;
      seenUrls.add(url);
      let title = typeof s.title === 'string'
        ? s.title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_CHARS)
        : '';
      if (!title) {
        try {
          title = new URL(url).hostname.replace(/^www\./, '');
        } catch {
          title = url;
        }
      }
      sources.push({ title, url });
      if (sources.length >= MAX_SOURCES) break;
    }
  }

  const searchEntryPointHtml = (typeof raw.searchEntryPointHtml === 'string' && raw.searchEntryPointHtml.trim())
    ? raw.searchEntryPointHtml.trim().slice(0, MAX_ENTRY_POINT_CHARS)
    : null;

  if (queries.length === 0 && sources.length === 0 && !searchEntryPointHtml) {
    return null;
  }

  return { queries, sources, searchEntryPointHtml };
}

/**
 * Merge multiple web-sources payloads across rounds of a turn, deduplicating
 * queries and URLs and keeping the latest non-empty searchEntryPointHtml.
 * @param {Array<Object|null|undefined>} items
 * @returns {{ queries: string[], sources: Array<{ title: string, url: string }>, searchEntryPointHtml: string|null }|null}
 */
function mergeWebSources(items) {
  if (!Array.isArray(items) || items.length === 0) return null;
  const queries = [];
  const sources = [];
  let searchEntryPointHtml = null;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (Array.isArray(item.queries)) queries.push(...item.queries);
    if (Array.isArray(item.sources)) sources.push(...item.sources);
    if (typeof item.searchEntryPointHtml === 'string' && item.searchEntryPointHtml.trim()) {
      searchEntryPointHtml = item.searchEntryPointHtml;
    }
  }
  return sanitizeWebSources({ queries, sources, searchEntryPointHtml });
}

module.exports = {
  sanitizeHttpUrl,
  sanitizeWebSources,
  mergeWebSources,
};
