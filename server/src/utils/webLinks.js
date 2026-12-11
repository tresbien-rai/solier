/**
 * Server-side Pasted-Link Pre-Fetcher (WS-06b, Option A)
 *
 * Pre-fetches up to MAX_PREFETCH_LINKS attached `web_link` URLs on the latest
 * user message turn in parallel so the model sees page content on turn 1
 * without an extra tool round. Historical user turns and `/api/chat/preview`
 * (`previewOnly: true`) convert `web_link` blocks deterministically without
 * network calls so prompt caching stays intact.
 */

const { fetchUrlContent } = require('../tools/fetchUrl');

const MAX_PREFETCH_LINKS = 3;
const PREFETCH_MAX_CHARS = 12000;

function sanitizeXmlAttr(str) {
  return String(str || '').replace(/["<>&\r\n]/g, ' ').trim();
}

function formatDeterministicLink(url) {
  return { type: 'text', text: `[Attached link: ${url || ''}]` };
}

/**
 * Resolve `web_link` blocks inside `messages` into plain `text` blocks.
 * @param {Array<Object>} messages
 * @param {{ signal?: AbortSignal, previewOnly?: boolean, _fetchUrl?: Function, _lookup?: Function }} [opts]
 * @returns {Promise<{ messages: Array<Object>, warnings: string[], fetchedCount: number }>}
 */
async function resolveWebLinksInMessages(messages, opts = {}) {
  const list = Array.isArray(messages) ? messages : [];
  if (!list.some((m) => m && Array.isArray(m.content) && m.content.some((b) => b && b.type === 'web_link'))) {
    return { messages: list, warnings: [], fetchedCount: 0 };
  }

  let lastUserIdx = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i] && list[i].role === 'user') {
      lastUserIdx = i;
      break;
    }
  }

  const previewOnly = Boolean(opts.previewOnly);
  const fetchFn = opts._fetchUrl || fetchUrlContent;
  const warnings = [];
  let fetchedCount = 0;

  const fetchedByUrl = new Map();
  if (!previewOnly && lastUserIdx !== -1 && Array.isArray(list[lastUserIdx]?.content)) {
    const latestUrls = [];
    for (const block of list[lastUserIdx].content) {
      if (block && block.type === 'web_link' && typeof block.url === 'string' && block.url.trim()) {
        const u = block.url.trim();
        if (!latestUrls.includes(u) && latestUrls.length < MAX_PREFETCH_LINKS) {
          latestUrls.push(u);
        }
      }
    }

    await Promise.all(latestUrls.map(async (url) => {
      try {
        const res = await fetchFn(url, {
          signal: opts.signal,
          maxChars: PREFETCH_MAX_CHARS,
          ...(opts._lookup ? { _lookup: opts._lookup } : {}),
        });
        fetchedCount++;
        const titleAttr = res.title ? ` title="${sanitizeXmlAttr(res.title)}"` : '';
        const text = `<attached_url url="${sanitizeXmlAttr(res.url || url)}"${titleAttr}>\n${res.text}\n</attached_url>`;
        fetchedByUrl.set(url, { type: 'text', text });
      } catch (err) {
        if (err?.name === 'AbortError' && opts.signal?.aborted) throw err;
        const reason = err?.message || 'fetch failed';
        warnings.push(`Attached link ${url} could not be fetched (${reason}).`);
        fetchedByUrl.set(url, {
          type: 'text',
          text: `[Attached link: ${url} — could not be fetched automatically (${reason})]`,
        });
      }
    }));
  }

  const outMessages = list.map((msg, idx) => {
    if (!msg || !Array.isArray(msg.content)) return msg;
    const hasLink = msg.content.some((b) => b && b.type === 'web_link');
    if (!hasLink) return msg;

    const isLatestUser = idx === lastUserIdx && !previewOnly;
    const newContent = msg.content.map((block) => {
      if (!block || block.type !== 'web_link') return block;
      const url = typeof block.url === 'string' ? block.url.trim() : '';
      if (!url) return formatDeterministicLink('');
      if (isLatestUser && fetchedByUrl.has(url)) {
        return fetchedByUrl.get(url);
      }
      return formatDeterministicLink(url);
    });

    return { ...msg, content: newContent };
  });

  return { messages: outMessages, warnings, fetchedCount };
}

module.exports = {
  resolveWebLinksInMessages,
  MAX_PREFETCH_LINKS,
  PREFETCH_MAX_CHARS,
};
