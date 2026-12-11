/**
 * URL Fetch Tool Executor (WS-06a, docs/design/WEB_SEARCH_DESIGN.md)
 *
 * Fetches public HTTP(S) pages safely for the model (`fetch_url`) and for
 * Option A pasted-link pre-fetching (`webLinks.js`), with strict SSRF checks
 * across redirects, timeouts, byte caps, and HTML-to-readable-text extraction.
 */

const dns = require('node:dns');
const net = require('node:net');

const MAX_URL_LEN = 2048;
const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 10000;
const MAX_RAW_BYTES = 2 * 1024 * 1024; // 2 MB cap on streamed response body
const MAX_EXTRACTED_CHARS = 16000;
const MAX_FETCHES_PER_TURN = 5;

const USER_AGENT = 'Solier/1.0 (+https://solier.app)';

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal'];
const BINARY_MIME_PREFIXES = ['image/', 'video/', 'audio/', 'font/'];
const BINARY_MIME_EXACT = new Set([
  'application/pdf',
  'application/zip',
  'application/gzip',
  'application/x-gzip',
  'application/x-tar',
  'application/octet-stream',
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
]);

function isBlockedIpv4(ip) {
  const parts = ip.split('.').map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 private
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 private
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved
  return false;
}

/**
 * Determine whether a literal IPv4 or IPv6 address belongs to loopback,
 * link-local, private, multicast, or reserved space.
 * @param {string} rawIp
 * @returns {boolean}
 */
function isBlockedIp(rawIp) {
  const ip = String(rawIp || '').trim().split('%')[0].toLowerCase();
  if (!ip) return true;
  if (net.isIPv4(ip)) return isBlockedIpv4(ip);
  if (!net.isIPv6(ip)) return true;

  if (ip === '::' || ip === '::1') return true;
  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice(7);
    if (net.isIPv4(tail)) return isBlockedIpv4(tail);
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(tail);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      return isBlockedIpv4(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
    }
    return true;
  }

  // Unique local (fc00::/7), link-local (fe80::/10), multicast (ff00::/8)
  const firstGroup = ip.split(':')[0] || '';
  if (firstGroup) {
    const val = parseInt(firstGroup, 16);
    if (Number.isFinite(val)) {
      if ((val & 0xfe00) === 0xfc00) return true; // fc00::/7
      if ((val & 0xffc0) === 0xfe80) return true; // fe80::/10
      if ((val & 0xff00) === 0xff00) return true; // ff00::/8
    }
  }
  return false;
}

/**
 * Validate a URL string and verify its host & resolved DNS records do not
 * point to loopback, private, link-local, or internal addresses.
 * @param {string} rawUrl
 * @param {{ _lookup?: Function }} [opts]
 * @returns {Promise<URL>}
 */
async function assertSafePublicUrl(rawUrl, opts = {}) {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) throw new Error('A non-empty URL is required.');
  if (trimmed.length > MAX_URL_LEN) throw new Error('URL exceeds maximum length.');

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid URL format.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are supported.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs containing embedded credentials are not allowed.');
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (!host) throw new Error('URL has an empty hostname.');
  if (host === 'localhost' || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new Error('Local or internal hostnames are not allowed.');
  }

  if (net.isIP(host)) {
    if (isBlockedIp(host)) {
      throw new Error('Private or reserved IP addresses are not allowed.');
    }
    return parsed;
  }

  const lookupFn = opts._lookup || ((h) => dns.promises.lookup(h, { all: true }));
  let records;
  try {
    records = await lookupFn(host);
  } catch (err) {
    throw new Error(`Could not resolve hostname "${host}": ${err.message}`);
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`Could not resolve hostname "${host}".`);
  }
  for (const rec of records) {
    const addr = typeof rec === 'string' ? rec : rec?.address;
    if (isBlockedIp(addr)) {
      throw new Error(`Blocked non-public address resolved for "${host}".`);
    }
  }

  return parsed;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

function htmlFragmentToText(fragment) {
  let out = String(fragment || '');
  out = out
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\s*(script|style|noscript|svg|iframe|template|nav|aside|footer)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '\n')
    .replace(/<\s*(h[1-6])\b[^>]*>/gi, (_, tag) => `\n\n${'#'.repeat(Number(tag[1]))} `)
    .replace(/<\s*\/\s*h[1-6]\s*>/gi, '\n')
    .replace(/<\s*li\b[^>]*>/gi, '\n- ')
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\s*\/?\s*(p|div|section|article|main|header|blockquote|pre|tr|table|ul|ol|hr)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  out = decodeHtmlEntities(out);
  out = out
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return out;
}

/**
 * Extract page title + clean readable text/markdown from raw HTML.
 * Prefers `<main>` or `<article>` when substantial, falling back to `<body>`.
 * @param {string} html
 * @returns {{ title: string, text: string }}
 */
function extractReadableHtml(html) {
  const raw = String(html || '');
  const titleMatch = /<\s*title\b[^>]*>([\s\S]*?)<\s*\/\s*title\s*>/i.exec(raw);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : '';

  const mainMatch = /<\s*main\b[^>]*>([\s\S]*?)<\s*\/\s*main\s*>/i.exec(raw);
  const articleMatch = /<\s*article\b[^>]*>([\s\S]*?)<\s*\/\s*article\s*>/i.exec(raw);
  const bodyMatch = /<\s*body\b[^>]*>([\s\S]*?)<\s*\/\s*body\s*>/i.exec(raw);

  let text = '';
  const focused = (mainMatch && mainMatch[1]) || (articleMatch && articleMatch[1]);
  if (focused) {
    const focusedText = htmlFragmentToText(focused);
    if (focusedText.length >= 200) text = focusedText;
  }
  if (!text) {
    text = htmlFragmentToText(bodyMatch ? bodyMatch[1] : raw);
  }
  return { title, text };
}

function isUnsupportedMime(contentType) {
  const mime = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (!mime) return false;
  if (BINARY_MIME_PREFIXES.some((p) => mime.startsWith(p))) return true;
  if (BINARY_MIME_EXACT.has(mime)) return true;
  if (mime.startsWith('application/vnd.openxmlformats-')) return true;
  return false;
}

async function readResponseUpToLimit(response, maxBytes) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const txt = await response.text();
    const buf = Buffer.from(txt, 'utf8');
    const clipped = buf.subarray(0, maxBytes);
    return { buffer: clipped, bytes: clipped.length, clipped: buf.length > maxBytes };
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  let clipped = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      if (total + chunk.length > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(chunk.subarray(0, remaining));
          total += remaining;
        }
        clipped = true;
        try { await reader.cancel(); } catch { /* ignore */ }
        break;
      }
      chunks.push(chunk);
      total += chunk.length;
    }
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    if (chunks.length === 0) throw err;
  }

  return { buffer: Buffer.concat(chunks, total), bytes: total, clipped };
}

function combineSignals(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([a, b]);
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  a.addEventListener('abort', onAbort, { once: true });
  b.addEventListener('abort', onAbort, { once: true });
  return ctrl.signal;
}

/**
 * Safely fetch and extract text content from an HTTP(S) URL.
 * @param {string} rawUrl
 * @param {{ signal?: AbortSignal, maxChars?: number, maxBytes?: number, timeoutMs?: number, _fetch?: Function, _lookup?: Function }} [opts]
 * @returns {Promise<{ url: string, host: string, title: string, contentType: string, text: string, bytes: number, truncated: boolean }>}
 */
async function fetchUrlContent(rawUrl, opts = {}) {
  const maxChars = Number.isInteger(opts.maxChars) ? opts.maxChars : MAX_EXTRACTED_CHARS;
  const maxBytes = Number.isInteger(opts.maxBytes) ? opts.maxBytes : MAX_RAW_BYTES;
  const timeoutMs = Number.isInteger(opts.timeoutMs) ? opts.timeoutMs : FETCH_TIMEOUT_MS;
  const fetchFn = opts._fetch || global.fetch;

  let currentUrl = await assertSafePublicUrl(rawUrl, opts);
  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), timeoutMs);
  const signal = combineSignals(opts.signal, timeoutController.signal);

  try {
    let response = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      response = await fetchFn(currentUrl.href, {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers: {
          'User-Agent': USER_AGENT,
          'Accept': 'text/html, text/markdown, text/plain, application/json;q=0.9, */*;q=0.1',
        },
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers?.get?.('location');
        if (!location) {
          throw new Error(`Redirect (${response.status}) missing Location header.`);
        }
        if (hop === MAX_REDIRECTS) {
          throw new Error(`Exceeded maximum redirects (${MAX_REDIRECTS}).`);
        }
        const resolvedNext = new URL(location, currentUrl);
        currentUrl = await assertSafePublicUrl(resolvedNext.href, opts);
        continue;
      }
      break;
    }

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`);
    }

    const contentType = response.headers?.get?.('content-type') || '';
    if (isUnsupportedMime(contentType)) {
      throw new Error(`Unsupported binary content type (${contentType.split(';')[0].trim()}).`);
    }

    const { buffer, bytes, clipped } = await readResponseUpToLimit(response, maxBytes);
    const rawBody = buffer.toString('utf8');
    const mime = contentType.split(';')[0].trim().toLowerCase();

    let title = '';
    let text = '';
    if (mime === 'text/html' || mime === 'application/xhtml+xml' || (!mime && /^\s*</.test(rawBody))) {
      const extracted = extractReadableHtml(rawBody);
      title = extracted.title;
      text = extracted.text;
    } else {
      text = rawBody.replace(/\r/g, '').trim();
    }

    if (!text) {
      throw new Error('Page returned no readable text content.');
    }

    let truncated = clipped;
    if (text.length > maxChars) {
      const totalChars = text.length;
      text = `${text.slice(0, maxChars)}\n\n[Truncated — showing first ${maxChars.toLocaleString()} of ${totalChars.toLocaleString()} characters]`;
      truncated = true;
    } else if (clipped) {
      text = `${text}\n\n[Truncated — response exceeded ${(maxBytes / (1024 * 1024)).toFixed(0)} MB raw limit]`;
    }

    return {
      url: currentUrl.href,
      host: currentUrl.hostname.replace(/^www\./i, ''),
      title,
      contentType: mime || 'text/plain',
      text,
      bytes,
      truncated,
    };
  } catch (err) {
    if (err?.name === 'AbortError' && timeoutController.signal.aborted && !opts.signal?.aborted) {
      throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Execute the `fetch_url` model tool.
 * @param {{ url?: string }} input
 * @param {Object} [ctx]
 * @returns {Promise<{ content: string, isError?: boolean, display?: Object, sources?: Object }>}
 */
async function executeFetchUrl(input, ctx = {}) {
  const rawUrl = typeof input?.url === 'string' ? input.url.trim() : '';
  if (!rawUrl) {
    return {
      content: 'fetch_url requires a non-empty "url" string.',
      isError: true,
    };
  }

  ctx._fetchUrlCount = (ctx._fetchUrlCount || 0) + 1;
  if (ctx._fetchUrlCount > MAX_FETCHES_PER_TURN) {
    return {
      content: `Reached the per-turn limit of ${MAX_FETCHES_PER_TURN} fetch_url calls. Summarize what you already retrieved or ask the user before fetching more pages.`,
      isError: true,
      display: { pageUrl: rawUrl },
    };
  }

  try {
    const res = await fetchUrlContent(rawUrl, {
      signal: ctx.signal,
      _fetch: ctx._fetch,
      _lookup: ctx._lookup,
    });
    const header = [
      `URL: ${res.url}`,
      ...(res.title ? [`Title: ${res.title}`] : []),
    ].join('\n');
    return {
      content: `${header}\n\n${res.text}`,
      display: {
        pageUrl: res.url,
        title: res.title,
        sizeBytes: res.bytes,
      },
      sources: {
        queries: [],
        sources: [{ title: res.title || res.host, url: res.url }],
      },
    };
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    return {
      content: `Could not fetch ${rawUrl}: ${err.message}`,
      isError: true,
      display: { pageUrl: rawUrl },
    };
  }
}

module.exports = {
  fetchUrlContent,
  executeFetchUrl,
  assertSafePublicUrl,
  isBlockedIp,
  extractReadableHtml,
  MAX_FETCHES_PER_TURN,
  MAX_EXTRACTED_CHARS,
};
