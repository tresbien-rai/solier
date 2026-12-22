/**
 * Gemini Search Bridge Tool Executor (WS-03, docs/design/WEB_SEARCH_DESIGN.md D1)
 *
 * Gemini forbids combining `{ google_search: {} }` with custom
 * `functionDeclarations` in the same request. When a Gemini chat has Web Search
 * enabled AND custom tools active (File Tools and/or Scratchpad), chat.js
 * advertises a custom `web_search` function declaration instead of native
 * grounding. When the outer Gemini model calls `web_search({ query })`, this
 * executor runs a fast, bounded inner Gemini `chatRaw` call with
 * `{ google_search: {} }` using the user's same Google API key, records its
 * usage, and returns concise grounded findings + sanitized sources to the outer
 * tool loop.
 */

const gemini = require('../providers/gemini');
const dal = require('../db/dal');
const { getDecryptedApiKey } = require('../routes/apiKeys');
const { logger } = require('../utils/logger');

const MAX_QUERY_LEN = 400;
// Gemini's maxOutputTokens covers thinking + visible output combined, and
// current-gen models (3.5+/4.x) default to deep thinking if omitted — 1024
// caused MAX_TOKENS starvation with empty content and zero groundingMetadata.
const BRIDGE_MAX_TOKENS = 4096;
const DEFAULT_BRIDGE_MODEL = 'gemini-2.5-flash';

const BRIDGE_SYSTEM_PROMPT =
  'You are a web research helper. Use Google Search to answer the query with concise, factual, up-to-date findings. Cite key details clearly and avoid filler.';

/**
 * Execute the Gemini Search Bridge tool.
 *
 * @param {{ query?: string }} input
 * @param {Object} ctx - ToolContext (+ apiKey?, bridgeModel?, round?, signal?, _geminiProvider?)
 * @returns {Promise<{ content: string, isError?: boolean, display?: Object, sources?: Object }>}
 */
async function executeWebSearchBridge(input, ctx = {}) {
  const rawQuery = typeof input?.query === 'string' ? input.query.trim() : '';
  if (!rawQuery) {
    return {
      content: 'web_search requires a non-empty "query" string.',
      isError: true,
    };
  }
  const query = rawQuery.slice(0, MAX_QUERY_LEN);

  let apiKey = ctx.apiKey;
  if (!apiKey && ctx.userId) {
    try {
      apiKey = getDecryptedApiKey(ctx.userId, 'google');
    } catch (err) {
      return {
        content: `Web search unavailable: ${err.message}`,
        isError: true,
        display: { query },
      };
    }
  }
  if (!apiKey) {
    return {
      content: 'Web search unavailable: no Google API key configured.',
      isError: true,
      display: { query },
    };
  }

  const providerMod = ctx._geminiProvider || gemini;
  const model = (typeof ctx.bridgeModel === 'string' && ctx.bridgeModel.trim())
    ? ctx.bridgeModel.trim()
    : DEFAULT_BRIDGE_MODEL;

  const isCurrentGen = typeof providerMod.isCurrentGenerationModel === 'function'
    ? providerMod.isCurrentGenerationModel(model)
    : gemini.isCurrentGenerationModel(model);
  const bridgeModelParams = {
    maxTokens: BRIDGE_MAX_TOKENS,
    ...(isCurrentGen ? { google: { thinkingApi: 'level', thinkingLevel: 'low' } } : {}),
  };

  const data = await providerMod.chatRaw(
    apiKey,
    {
      model,
      messages: [{ role: 'user', content: query }],
      systemPrompt: BRIDGE_SYSTEM_PROMPT,
      modelParams: bridgeModelParams,
      webSearch: true,
    },
    ctx.signal
  );

  // Record inner bridge usage best-effort so tokens and webSearchRequests are
  // never lost from the conversation's or account's usage breakdown (WS-03, U-06).
  try {
    const usage = typeof providerMod.extractUsage === 'function' ? providerMod.extractUsage(data) : null;
    if (usage && (ctx.userId || ctx.conversationId)) {
      dal.addUsageEvent({
        userId: ctx.userId || null,
        conversationId: ctx.conversationId || null,
        personaId: ctx.personaId || null,
        kind: 'web_search_bridge',
        turn: ctx.turnOrdinal ?? null,
        round: Number.isInteger(ctx.round) ? ctx.round : 0,
        provider: 'google',
        model,
        ...usage,
      });
    }
  } catch (err) {
    logger.warn({ reason: err.message }, 'Gemini search bridge usage capture failed');
  }

  const sources = typeof providerMod.extractWebSources === 'function'
    ? providerMod.extractWebSources(data)
    : null;

  const finishReason = data?.candidates?.[0]?.finishReason;
  let text = '';
  try {
    text = providerMod.formatChatResult(data, model)?.text || '';
  } catch (err) {
    // Grounding chunks may exist even if the inner model produced no text,
    // though MAX_TOKENS or empty candidates should be visible in server logs.
    logger.warn({
      model,
      finishReason,
      thoughtsTokenCount: data?.usageMetadata?.thoughtsTokenCount,
      candidatesTokenCount: data?.usageMetadata?.candidatesTokenCount,
      reason: err?.message,
    }, 'Gemini search bridge returned incomplete or empty content');
    text = '';
  }
  if (finishReason === 'MAX_TOKENS' && text) {
    logger.warn({
      model,
      finishReason,
      thoughtsTokenCount: data?.usageMetadata?.thoughtsTokenCount,
      candidatesTokenCount: data?.usageMetadata?.candidatesTokenCount,
    }, 'Gemini search bridge truncated at MAX_TOKENS');
  }

  const sourceList = sources?.sources || [];
  const lines = [];
  if (text.trim()) {
    lines.push(text.trim());
  } else if (sourceList.length > 0) {
    lines.push(`Found ${sourceList.length} web source(s) for "${query}".`);
  } else {
    lines.push(`No grounded web results returned for "${query}".`);
  }

  if (sourceList.length > 0) {
    lines.push('');
    lines.push('Sources:');
    for (const s of sourceList) {
      lines.push(`- ${s.title ? `${s.title} — ` : ''}${s.url}`);
    }
  }

  return {
    content: lines.join('\n'),
    display: {
      query,
      resultCount: sourceList.length,
    },
    ...(sources ? { sources } : {}),
  };
}

module.exports = { executeWebSearchBridge };
