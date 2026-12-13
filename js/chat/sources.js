/**
 * Web Search Sources disclosure — Variant S2 (WS-04, docs/design/WEB_SEARCH_DESIGN.md).
 *
 * Renders a quiet, divider-separated inline `<details>` beneath an assistant
 * reply (`▸ N sources`) that expands into a single-column numbered link list
 * (`1`, truncated title, right-aligned muted hostname). Links open in a new tab
 * with `rel="noopener noreferrer"` and are validated to `http:` / `https:` on
 * the client as defense-in-depth alongside server sanitization.
 *
 * When Gemini native grounding provides `searchEntryPointHtml`, Google's ToS
 * requires displaying it visibly; it is mounted inside a scriptless, opaque-
 * origin `<iframe sandbox="allow-popups allow-popups-to-escape-sandbox">` so
 * Google's chip styling stays intact without ever executing scripts or leaking
 * CSS into Solier.
 */

import { t, tp } from '../i18n.js';

const MAX_GOOGLE_ENTRY_CHARS = 20000;
const DARK_THEMES = new Set(['espresso', 'nocturne', 'verdant', 'abyssal']);

/**
 * Determine whether Solier's active theme is light or dark.
 * @returns {'light'|'dark'}
 */
export function getActiveColorScheme() {
    if (typeof document === 'undefined' || !document.documentElement) return 'light';
    const explicit = document.documentElement.dataset?.colorScheme;
    if (explicit === 'dark' || explicit === 'light') return explicit;
    const theme = document.documentElement.getAttribute('data-theme');
    return theme && DARK_THEMES.has(theme) ? 'dark' : 'light';
}

/**
 * Validate an HTTP(S) source URL. Returns normalized href or null.
 * @param {unknown} rawUrl
 * @returns {string|null}
 */
export function sanitizeSourceUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return null;
    const trimmed = rawUrl.trim();
    if (!trimmed) return null;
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
 * Extract a clean display hostname (stripping leading `www.`) from a URL.
 * @param {string} url
 * @returns {string}
 */
export function sourceHostname(url) {
    try {
        return new URL(url).hostname.replace(/^www\./i, '');
    } catch {
        return '';
    }
}

/**
 * Normalize a message's `sources` payload for rendering. Returns null when no
 * valid HTTP(S) sources and no Google searchEntryPointHtml exist.
 * @param {unknown} raw
 * @returns {{ queries: string[], sources: Array<{ title: string, url: string, host: string }>, searchEntryPointHtml: string|null }|null}
 */
export function normalizeWebSources(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

    const queries = Array.isArray(raw.queries)
        ? raw.queries.map(q => (typeof q === 'string' ? q.trim() : '')).filter(Boolean)
        : [];

    const sources = [];
    const seen = new Set();
    if (Array.isArray(raw.sources)) {
        for (const item of raw.sources) {
            if (!item || typeof item !== 'object') continue;
            const url = sanitizeSourceUrl(item.url);
            if (!url || seen.has(url)) continue;
            seen.add(url);
            const host = sourceHostname(url);
            const title = (typeof item.title === 'string' ? item.title.replace(/\s+/g, ' ').trim() : '') || host || url;
            sources.push({ title, url, host });
        }
    }

    const searchEntryPointHtml = (typeof raw.searchEntryPointHtml === 'string' && raw.searchEntryPointHtml.trim())
        ? raw.searchEntryPointHtml.trim().slice(0, MAX_GOOGLE_ENTRY_CHARS)
        : null;

    if (sources.length === 0 && !searchEntryPointHtml) return null;
    return { queries, sources, searchEntryPointHtml };
}

/**
 * Defense-in-depth wrapper for Google's `searchEntryPoint.renderedContent`.
 * Mounted inside a scriptless sandboxed iframe (no `allow-scripts`, no
 * `allow-same-origin`), stripped of active tags before building `srcdoc`,
 * and synced to Solier's active Light/Dark theme (so OS Dark Mode doesn't
 * clash inside Light Solier themes, including in Safari).
 * @param {string} rawHtml
 * @param {'light'|'dark'} [colorScheme='light']
 * @returns {string}
 */
export function buildGoogleEntryPointSrcdoc(rawHtml, colorScheme = 'light') {
    const scheme = colorScheme === 'dark' ? 'dark' : 'light';
    const cleaned = String(rawHtml || '')
        .replace(/<\s*(script|iframe|object|embed|applet|base|meta)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
        .replace(/<\s*(script|iframe|object|embed|applet|base|meta)\b[^>]*\/?>/gi, '')
        .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');

    const themed = cleaned
        .replace(/@media\s*\(\s*prefers-color-scheme\s*:\s*light\s*\)/gi, scheme === 'light' ? '@media all' : '@media not all')
        .replace(/@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)/gi, scheme === 'dark' ? '@media all' : '@media not all');

    return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="${scheme}">
<base target="_blank" rel="noopener noreferrer">
<style>
  html, body { color-scheme: ${scheme}; margin: 0; padding: 2px 1px; background: transparent; overflow-x: auto; overflow-y: hidden; white-space: nowrap; scrollbar-width: thin; font-family: system-ui, -apple-system, sans-serif; }
</style>
</head>
<body>${themed}</body>
</html>`;
}

/**
 * Build the Variant S2 collapsible Sources DOM node for an assistant message.
 * Uses imperative DOM creation + `textContent` so source titles/URLs can never
 * inject markup.
 *
 * @param {Object|null} rawSources
 * @returns {HTMLElement|null}
 */
export function buildSourcesDisclosure(rawSources) {
    const data = normalizeWebSources(rawSources);
    if (!data) return null;

    const wrap = document.createElement('div');
    wrap.className = 'message-sources';

    if (data.sources.length > 0) {
        const details = document.createElement('details');
        details.className = 'sources-disclosure';

        const summary = document.createElement('summary');
        summary.className = 'sources-summary';

        const count = data.sources.length;
        const label = document.createElement('span');
        label.className = 'sources-label';
        label.textContent = tp('sources.count', count, {}, { one: '{count} source', other: '{count} sources' });
        summary.appendChild(label);

        details.appendChild(summary);

        const list = document.createElement('ol');
        list.className = 'sources-list';

        data.sources.forEach((src, i) => {
            const li = document.createElement('li');
            li.className = 'sources-li';

            const a = document.createElement('a');
            a.className = 'sources-link';
            a.href = src.url;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            a.title = `${src.title} — ${src.url}`;

            const idx = document.createElement('span');
            idx.className = 'sources-idx';
            idx.textContent = String(i + 1);

            const title = document.createElement('span');
            title.className = 'sources-title';
            title.textContent = src.title;

            const host = document.createElement('span');
            host.className = 'sources-host';
            host.textContent = src.host;

            a.append(idx, title, host);
            li.appendChild(a);
            list.appendChild(li);
        });

        details.appendChild(list);
        wrap.appendChild(details);
    }

    if (data.searchEntryPointHtml) {
        const entryWrap = document.createElement('div');
        entryWrap.className = 'sources-google-entry-wrap';

        const scheme = getActiveColorScheme();
        const iframe = document.createElement('iframe');
        iframe.className = 'sources-google-entry';
        iframe.setAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
        iframe.setAttribute('referrerpolicy', 'no-referrer');
        iframe.setAttribute('title', t('sources.googleIframeTitle', {}, 'Google Search suggestions'));
        iframe.setAttribute('loading', 'lazy');
        iframe.dataset.googleEntryHtml = data.searchEntryPointHtml;
        iframe.dataset.colorScheme = scheme;
        iframe.style.colorScheme = scheme;
        iframe.srcdoc = buildGoogleEntryPointSrcdoc(data.searchEntryPointHtml, scheme);

        entryWrap.appendChild(iframe);
        wrap.appendChild(entryWrap);
    }

    return wrap;
}

/**
 * Update already-rendered Google Search suggestion iframes when the user
 * switches between Light and Dark Solier themes.
 * @param {'light'|'dark'} [colorScheme]
 */
export function syncGoogleEntryPointThemes(colorScheme = getActiveColorScheme()) {
    if (typeof document === 'undefined') return;
    const scheme = colorScheme === 'dark' ? 'dark' : 'light';
    document.querySelectorAll('iframe.sources-google-entry[data-google-entry-html]').forEach((iframe) => {
        if (iframe.dataset.colorScheme === scheme) return;
        iframe.dataset.colorScheme = scheme;
        iframe.style.colorScheme = scheme;
        iframe.srcdoc = buildGoogleEntryPointSrcdoc(iframe.dataset.googleEntryHtml, scheme);
    });
}
