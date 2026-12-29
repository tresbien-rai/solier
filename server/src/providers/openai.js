/**
 * OpenAI Provider Module (OA-01, docs/design/OPENAI_PROVIDER_DESIGN.md)
 *
 * Handles communication with OpenAI's Responses API (`POST /v1/responses`).
 * Supports streaming and non-streaming responses, stateless operation
 * (`store: false`), image + PDF attachments, usage normalisation, and
 * model-aware parameter rules.
 */

const AppError = require('../utils/AppError');
const { logger } = require('../utils/logger');
const { openaiUsageWatcher } = require('./usageWatcher');
const { sanitizeWebSources } = require('../utils/webSources');

const OPENAI_API_URL = 'https://api.openai.com/v1/responses';
const OPENAI_MODELS_URL = 'https://api.openai.com/v1/models';

/**
 * Build request headers for OpenAI API.
 * @param {string} apiKey - The user's OpenAI API key
 * @returns {Object} Headers object
 */
function buildHeaders(apiKey) {
  return {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${apiKey}`,
  };
}

// =============================================================================
// Model classification rules
//
// Mirrored in `js/util/model-rules.js` so the Models tab hides and explains
// controls the server will omit. `test-modelparams.js` verifies both copies
// agree on every known id.
// =============================================================================

const O_SERIES_ID = /^o[134](?:-|$)/i;
const GPT5_PLUS_ID = /^gpt-([5-9]|\d{2,})(?:\.(\d+))?(?:-|$)/i;
const GPT6_PLUS_ID = /^gpt-([6-9]|\d{2,})(?:\.(\d+))?(?:-|$)/i;
const GPT41_ID = /^gpt-4\.1(?:-|$)/i;
const CHAT_ALIAS_SUFFIX = /-chat(?:-|$)/i;

/**
 * Whether an OpenAI model id is a reasoning-capable model (o-series or
 * GPT-5+ excluding `-chat` non-reasoning aliases like `gpt-5-chat-latest`).
 * @param {string} model
 * @returns {boolean}
 */
function isReasoningModel(model) {
  const id = String(model || '');
  if (O_SERIES_ID.test(id)) return true;
  if (GPT5_PLUS_ID.test(id) && !CHAT_ALIAS_SUFFIX.test(id)) return true;
  return false;
}

/**
 * Whether an OpenAI model id is in the GPT-5+ family (excluding `-chat`
 * aliases), which supports `text.verbosity`.
 * @param {string} model
 * @returns {boolean}
 */
function isGpt5PlusModel(model) {
  const id = String(model || '');
  return GPT5_PLUS_ID.test(id) && !CHAT_ALIAS_SUFFIX.test(id);
}

/**
 * Whether an OpenAI model id is in the GPT-6+ family (e.g. `gpt-6.2-sol`,
 * `gpt-6-luna`), which supports `low` / `medium` / `high` / `xhigh` / `max`
 * reasoning effort and rejects `none` and `minimal`.
 * @param {string} model
 * @returns {boolean}
 */
function isGpt6PlusModel(model) {
  const id = String(model || '');
  return GPT6_PLUS_ID.test(id) && !CHAT_ALIAS_SUFFIX.test(id);
}

/**
 * Whether an OpenAI model supports `reasoning.effort: 'none'` (GPT-5.1 / 5.2),
 * which unlocks sampling parameters (`temperature`/`top_p`).
 * Base `gpt-5` and GPT-6+ (e.g. `gpt-6.2-sol`) reject `effort: 'none'`.
 * @param {string} model
 * @returns {boolean}
 */
function supportsNoneEffort(model) {
  const id = String(model || '');
  if (CHAT_ALIAS_SUFFIX.test(id)) return false;
  const m = GPT5_PLUS_ID.exec(id);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = m[2] === undefined ? 0 : Number(m[2]);
  return major === 5 && minor >= 1;
}

/**
 * Supported `reasoning.effort` values for a reasoning model id.
 * Used to drop stale/incompatible effort values carried over from another
 * model profile rather than sending them and tripping a 400.
 * @param {string} model
 * @returns {Set<string>}
 */
function allowedReasoningEfforts(model) {
  if (isGpt6PlusModel(model)) {
    return new Set(['low', 'medium', 'high', 'xhigh', 'max']);
  }
  if (supportsNoneEffort(model)) {
    return new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);
  }
  if (isGpt5PlusModel(model)) {
    return new Set(['minimal', 'low', 'medium', 'high']);
  }
  return new Set(['low', 'medium', 'high']);
}

/**
 * Whether OpenAI accepts `temperature` / `top_p` for this model + effort.
 * - Non-reasoning models (gpt-4o, gpt-4.1, gpt-5-chat-latest, custom ids): yes.
 * - o-series and base gpt-5: never (OpenAI returns 400).
 * - GPT-5.1+ / GPT-6+: only when `reasoningEffort === 'none'`.
 * @param {string} model
 * @param {string} [reasoningEffort]
 * @returns {boolean}
 */
function supportsSampling(model, reasoningEffort) {
  if (!isReasoningModel(model)) return true;
  if (supportsNoneEffort(model) && reasoningEffort === 'none') return true;
  return false;
}

/**
 * Whether OpenAI supports `prompt_cache_retention: '24h'` for this model
 * (GPT-4.1 and GPT-5+ families).
 * @param {string} model
 * @returns {boolean}
 */
function supportsCacheRetention(model) {
  const id = String(model || '');
  return GPT41_ID.test(id) || GPT5_PLUS_ID.test(id);
}

// =============================================================================
// Request body construction
// =============================================================================

/**
 * Convert Solier's normalised messages array into Responses API `input` items.
 * @param {Array} messages
 * @returns {Array}
 */
function buildInputItems(messages) {
  const input = [];

  for (const msg of (messages || [])) {
    // Raw tool-loop items (reasoning + function_call + function_call_output):
    // spread verbatim to preserve encrypted reasoning state across rounds.
    if (Array.isArray(msg?._openaiItems)) {
      input.push(...msg._openaiItems);
      continue;
    }

    const role = msg.role === 'assistant' ? 'assistant' : 'user';

    if (Array.isArray(msg.content)) {
      const content = [];
      for (const item of msg.content) {
        if (role === 'assistant') {
          if (item.type === 'text') {
            content.push({ type: 'output_text', text: item.text });
          } else {
            content.push({ type: 'output_text', text: String(item) });
          }
          continue;
        }

        if (item.type === 'text') {
          content.push({ type: 'input_text', text: item.text });
        } else if (item.type === 'image') {
          const mime = item.source?.media_type || 'image/png';
          const data = item.source?.data || '';
          content.push({
            type: 'input_image',
            image_url: `data:${mime};base64,${data}`,
          });
        } else if (item.type === 'document') {
          const mime = item.source?.media_type || 'application/pdf';
          const data = item.source?.data || '';
          content.push({
            type: 'input_file',
            filename: item.filename || 'attachment.pdf',
            file_data: `data:${mime};base64,${data}`,
          });
        } else if (item.type === 'audio') {
          // OpenAI Responses API does not accept Anthropic-shaped inline audio blocks.
          continue;
        } else if (item.type === 'web_link') {
          content.push({ type: 'input_text', text: `[Attached link: ${item.url || ''}]` });
        } else {
          content.push({ type: 'input_text', text: String(item) });
        }
      }
      input.push({ role, content });
    } else {
      input.push({
        role,
        content: msg.content,
      });
    }
  }

  return input;
}

/**
 * Build the request body for OpenAI's Responses API (`POST /v1/responses`).
 * Prefill, topK, and stopSequences are intentionally omitted — the Responses
 * API does not support them.
 *
 * @param {Object} params - Chat parameters
 * @returns {Object} Request body
 */
function buildRequestBody(params) {
  const { model, messages, systemPrompt, modelParams, tools, webSearch = false, stream = false } = params;

  const body = {
    model,
    input: buildInputItems(messages),
    // Solier owns conversation persistence in SQLite; never persist on OpenAI.
    store: false,
    max_output_tokens: modelParams?.maxTokens || 4096,
  };

  if (systemPrompt && systemPrompt.trim()) {
    body.instructions = systemPrompt;
  }

  const o = modelParams?.openai || {};
  const reasoningEffort = o.reasoningEffort;

  // Reasoning effort (reasoning-capable models only; drop stale values that
  // the selected model rejects so switching models never triggers a 400).
  if (
    isReasoningModel(model)
    && reasoningEffort
    && reasoningEffort !== 'default'
    && allowedReasoningEfforts(model).has(reasoningEffort)
  ) {
    body.reasoning = { effort: reasoningEffort };
  }

  // Sampling parameters (only when model + effort allow them)
  if (supportsSampling(model, reasoningEffort)) {
    if (modelParams?.temperatureEnabled !== false && modelParams?.temperature !== undefined) {
      body.temperature = modelParams.temperature;
    }
    if (modelParams?.topPEnabled !== false && modelParams?.topP !== undefined) {
      body.top_p = modelParams.topP;
    }
  }

  // Output verbosity (GPT-5+ models only)
  if (isGpt5PlusModel(model) && o.verbosity && o.verbosity !== 'default') {
    body.text = { verbosity: o.verbosity };
  }

  // Service tier ('auto' omits so OpenAI uses the account/model default)
  if (o.serviceTier && o.serviceTier !== 'auto') {
    body.service_tier = o.serviceTier;
  }

  // Context truncation ('disabled' is the API default — only send 'auto')
  if (o.truncation === 'auto') {
    body.truncation = 'auto';
  }

  // Prompt cache retention (GPT-4.1 / GPT-5+ models)
  if (supportsCacheRetention(model) && o.promptCacheRetention && o.promptCacheRetention !== 'default') {
    body.prompt_cache_retention = o.promptCacheRetention;
  }

  const toolList = [];
  const includeList = [];
  if (Array.isArray(tools) && tools.length > 0) {
    toolList.push(...formatTools(tools));
    // With `store: false`, requesting encrypted_content lets the tool loop
    // replay reasoning items statelessly on continuation rounds.
    if (isReasoningModel(model)) {
      includeList.push('reasoning.encrypted_content');
    }
  }
  if (webSearch) {
    toolList.push({ type: 'web_search' });
    includeList.push('web_search_call.action.sources');
  }
  if (toolList.length > 0) {
    body.tools = toolList;
  }
  if (includeList.length > 0) {
    body.include = includeList;
  }

  if (stream) {
    body.stream = true;
  }

  return body;
}

// =============================================================================
// Tool contract (OA-02) — mirrors providers/anthropic.js and providers/gemini.js
// so routes/chat.js's tool loop stays 100% provider-agnostic.
// =============================================================================

/**
 * Translate Solier's tool definitions into Responses API function tools.
 * @param {Array<{name: string, description: string, input_schema: Object}>} toolDefinitions
 * @returns {Array<Object>}
 */
function formatTools(toolDefinitions) {
  return (toolDefinitions || []).map((t) => ({
    type: 'function',
    name: t.name,
    description: t.description,
    parameters: t.input_schema,
  }));
}

/**
 * Extract tool calls from a raw Responses API response, or null when the
 * model finished without calling any tools.
 *
 * Strips server-side `id` / `status` fields on replayed items because Solier
 * runs statelessly (`store: false`), where referencing unstored item IDs
 * triggers a 400 on the continuation round. Preserves `reasoning` items that
 * carry `encrypted_content`.
 *
 * @param {Object} data - Raw Responses API JSON
 * @returns {{ calls: Array<{id: string, name: string, input: Object}>, rawAssistantMessage: Object } | null}
 */
function extractToolCalls(data) {
  const output = Array.isArray(data?.output) ? data.output : [];
  const fnCalls = output.filter((item) => item && item.type === 'function_call');
  if (fnCalls.length === 0) return null;

  const calls = fnCalls.map((item) => {
    const rawArgs = typeof item.arguments === 'string' ? item.arguments : '';
    let input;
    try {
      input = rawArgs.trim() === '' ? {} : JSON.parse(rawArgs);
    } catch {
      throw AppError.provider(
        `OpenAI sent an unparsable tool input for ${item.name}`,
        { provider: 'openai' }
      );
    }
    return {
      id: item.call_id,
      name: item.name,
      input,
    };
  });

  const replayItems = [];
  for (const item of output) {
    if (!item) continue;
    if (item.type === 'reasoning') {
      // Only replay reasoning items that carry encrypted_content; stateless
      // replay of an id-only reasoning stub is rejected when store=false.
      if (item.encrypted_content) {
        replayItems.push({
          type: 'reasoning',
          summary: Array.isArray(item.summary) ? item.summary : [],
          encrypted_content: item.encrypted_content,
        });
      }
    } else if (item.type === 'message') {
      replayItems.push({
        type: 'message',
        role: item.role || 'assistant',
        content: item.content,
      });
    } else if (item.type === 'function_call') {
      replayItems.push({
        type: 'function_call',
        call_id: item.call_id,
        name: item.name,
        arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments || {}),
      });
    }
  }

  return {
    calls,
    rawAssistantMessage: { role: 'assistant', _openaiItems: replayItems },
  };
}

/**
 * Build the continuation input items carrying tool execution results.
 * @param {Array<{id: string, name: string}>} calls
 * @param {Array<{content: string, isError?: boolean}>} results
 * @returns {{ role: 'user', _openaiItems: Array<Object> }}
 */
function buildToolResultMessage(calls, results) {
  if (calls.length !== results.length) {
    throw new Error(`Tool result count (${results.length}) does not match call count (${calls.length})`);
  }
  return {
    role: 'user',
    _openaiItems: calls.map((call, i) => {
      const res = results[i];
      // MM-05: OpenAI Responses API accepts multimodal [input_text, input_image]
      // arrays inside function_call_output.output for native vision QC.
      const output = res?.image?.base64Data
        ? [
            { type: 'input_text', text: String(res.content ?? '') },
            {
              type: 'input_image',
              image_url: `data:${res.image.mimeType || 'image/png'};base64,${res.image.base64Data}`,
            },
          ]
        : String(res?.content ?? '');
      return {
        type: 'function_call_output',
        call_id: call.id,
        output,
      };
    }),
  };
}

/**
 * Format a text string as an OpenAI Responses API SSE delta event. Used both
 * for the non-streaming fallback and for inserting a `\n\n` separator between
 * streamed tool-loop rounds.
 * @param {{ text?: string }} result
 * @returns {{ event: string, data: Object }}
 */
function formatFinalSseEvent(result) {
  return {
    event: 'response.output_text.delta',
    data: {
      type: 'response.output_text.delta',
      delta: result?.text || '',
    },
  };
}

// =============================================================================
// Error mapping & usage normalisation
// =============================================================================

/**
 * Map OpenAI API HTTP errors to structured AppError instances.
 * @param {Response} response - Fetch response object
 * @param {Object} errorData - Parsed error JSON (if available)
 * @returns {AppError}
 */
function mapApiError(response, errorData) {
  const status = response.status;
  const errObj = errorData?.error || {};
  const message = errObj.message || response.statusText || 'OpenAI API error';
  const type = errObj.type;
  const code = errObj.code;

  if (status === 401) {
    // Never return AppError.auth (HTTP 401) for an upstream provider key error:
    // the client's global 401 handler treats HTTP 401 as Solier session expiry
    // and bounces the user back to the login screen. Matches anthropic.js & gemini.js.
    return AppError.provider('Invalid OpenAI API key. Please check your API key in Models.', {
      provider: 'openai',
      status: 401,
      type,
      code,
    });
  }

  if (status === 400) {
    return AppError.validation(message, { provider: 'openai', type, code });
  }

  if (status === 429) {
    const retryAfter = parseInt(response.headers.get('retry-after'), 10) || 60;
    return AppError.rateLimited(retryAfter, `OpenAI rate limit exceeded: ${message}`);
  }

  if (status === 403 || status === 404) {
    return AppError.provider(message, { provider: 'openai', status, type, code });
  }

  if (status >= 500) {
    return AppError.provider('OpenAI API is temporarily unavailable. Please try again.', {
      provider: 'openai',
      status,
      type,
      code,
    });
  }

  return AppError.provider(message, { provider: 'openai', status, type, code });
}

/**
 * Normalise a Responses API response's `usage` block into Solier's common
 * usage shape (U-01, docs/design/USAGE_MEASUREMENT_DESIGN.md).
 *
 * OpenAI's `input_tokens` INCLUDES `input_tokens_details.cached_tokens`, and
 * `output_tokens` INCLUDES `output_tokens_details.reasoning_tokens`. Subtracting
 * `cached_tokens` keeps `inputTokens` meaning "uncached input" across all three
 * providers so `inputTokens + cacheRead` equals total input without double-counting.
 *
 * @param {Object} data - Responses API response (or `{ usage }`)
 * @returns {{inputTokens: number, outputTokens: number, cacheRead: number, cacheWrite: number, thinkingTokens: number, raw: Object}|null}
 */
function extractUsage(data) {
  const u = data?.usage;
  if (!u) return null;
  const cached = u.input_tokens_details?.cached_tokens || 0;
  const reasoning = u.output_tokens_details?.reasoning_tokens || 0;
  const webSearchRequests = Array.isArray(data?.output)
    ? data.output.filter((i) => i && i.type === 'web_search_call' && i.status !== 'failed').length
    : 0;
  return {
    inputTokens: Math.max(0, (u.input_tokens || 0) - cached),
    outputTokens: u.output_tokens || 0,
    cacheRead: cached,
    cacheWrite: 0,
    thinkingTokens: reasoning,
    ...(webSearchRequests > 0 ? { webSearchRequests } : {}),
    raw: u,
  };
}

/**
 * Extract sanitised web search queries and clickable sources from a Responses
 * API payload (`web_search_call.action` + `url_citation` annotations on text).
 * @param {Object} data
 * @returns {{ queries: string[], sources: Array<{ title: string, url: string }>, searchEntryPointHtml: string|null }|null}
 */
function extractWebSources(data) {
  const output = Array.isArray(data?.output) ? data.output : [];
  const queries = [];
  const sources = [];

  for (const item of output) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'web_search_call') {
      const action = item.action || {};
      if (typeof action.query === 'string' && action.query.trim()) {
        queries.push(action.query);
      }
      if (Array.isArray(action.queries)) {
        for (const q of action.queries) {
          if (typeof q === 'string' && q.trim()) queries.push(q);
        }
      }
      if (Array.isArray(action.sources)) {
        for (const s of action.sources) {
          if (s && typeof s.url === 'string') {
            sources.push({ title: s.title || '', url: s.url });
          }
        }
      }
    } else if (item.type === 'message' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (!part || !Array.isArray(part.annotations)) continue;
        for (const ann of part.annotations) {
          if (ann && ann.type === 'url_citation' && typeof ann.url === 'string') {
            sources.push({ title: ann.title || '', url: ann.url });
          }
        }
      }
    }
  }

  return sanitizeWebSources({ queries, sources, searchEntryPointHtml: null });
}

/**
 * Extract completed `web_search_call` items as Solier server tool events
 * (used on the non-streaming path).
 * @param {Object} data
 * @returns {Array<Object>}
 */
function extractServerToolEvents(data) {
  const output = Array.isArray(data?.output) ? data.output : [];
  const events = [];
  for (const item of output) {
    if (!item || item.type !== 'web_search_call') continue;
    const action = item.action || {};
    const query = typeof action.query === 'string'
      ? action.query
      : (Array.isArray(action.queries) && typeof action.queries[0] === 'string' ? action.queries[0] : '');
    const resultCount = Array.isArray(action.sources) ? action.sources.length : 0;
    events.push({
      callId: item.id || `ws_${events.length}`,
      tool: 'web_search',
      ...(query ? { query } : {}),
      ok: item.status !== 'failed',
      ...(resultCount > 0 ? { resultCount } : {}),
    });
  }
  return events;
}

/**
 * Reduce a raw Responses API response to Solier's chat-result shape.
 * Joins all `output_text` parts across all `message` output items.
 *
 * @param {Object} data - Parsed Responses API JSON
 * @param {string} [model] - Fallback model id if absent in response
 * @returns {{text: string, model: string, usage?: Object, stopReason?: string}}
 */
function formatChatResult(data, model) {
  const parts = [];
  for (const item of (data?.output || [])) {
    if (item?.type !== 'message') continue;
    for (const part of (item.content || [])) {
      if (part?.type === 'output_text' && typeof part.text === 'string') {
        parts.push(part.text);
      }
    }
  }

  let text = parts.join('');
  if (!text && typeof data?.output_text === 'string') {
    text = data.output_text;
  }

  if (!text) {
    throw AppError.provider('No text response received from OpenAI', { provider: 'openai' });
  }

  return {
    text,
    model: data.model || model,
    usage: data.usage,
    stopReason: data.status,
  };
}

// =============================================================================
// Transport: chatRaw, chat, stream, listModels
// =============================================================================

/**
 * Non-streaming request returning the RAW parsed Responses API JSON.
 * @param {string} apiKey
 * @param {Object} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<Object>}
 */
async function chatRaw(apiKey, params, signal) {
  const headers = buildHeaders(apiKey);
  const body = buildRequestBody({ ...params, stream: false });

  logger.debug({ model: body.model, inputCount: body.input.length }, 'OpenAI chat request');

  const response = await fetch(OPENAI_API_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw mapApiError(response, errorData);
  }

  return response.json();
}

/**
 * Non-streaming chat completion.
 * @param {string} apiKey
 * @param {Object} params
 * @param {AbortSignal} [signal]
 * @returns {Promise<{text: string, model: string, usage?: Object, stopReason?: string}>}
 */
async function chat(apiKey, params, signal) {
  return formatChatResult(await chatRaw(apiKey, params, signal), params.model);
}

/**
 * Streaming request that returns the SAME raw Responses API shape as chatRaw,
 * while forwarding text deltas to `onDelta` as they arrive (for the tool loop).
 *
 * `onDelta` receives OpenAI's own `response.output_text.delta` payload
 * unchanged so the client parser handles streamed tool turns identically to
 * plain streamed turns.
 *
 * @param {string} apiKey
 * @param {Object} params
 * @param {{onDelta?: (payload: Object) => void}} [handlers]
 * @param {AbortSignal} [signal]
 * @returns {Promise<Object>} Responses API response shape (output/model/usage/status)
 */
async function streamRaw(apiKey, params, { onDelta, onToolStart, onServerToolEvent } = {}, signal) {
  const headers = buildHeaders(apiKey);
  const body = buildRequestBody({ ...params, stream: true });

  logger.debug({ model: body.model, inputCount: body.input.length }, 'OpenAI streaming tool-loop request');

  const response = await fetch(OPENAI_API_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw mapApiError(response, errorData);
  }

  const outputItems = [];
  const startedSearches = new Set();
  const completedSearches = new Set();
  const assembled = {
    model: body.model,
    status: undefined,
    output: outputItems,
    usage: undefined,
  };

  const emitSearchStart = (callId, query) => {
    if (!onToolStart || !callId) return;
    if (startedSearches.has(callId) && !query) return;
    startedSearches.add(callId);
    onToolStart({
      callId,
      tool: 'web_search',
      ...(query ? { query } : {}),
    });
  };

  const handleEvent = (payload) => {
    switch (payload?.type) {
      case 'response.created':
        if (payload.response?.model) assembled.model = payload.response.model;
        if (payload.response?.id) assembled.id = payload.response.id;
        break;
      case 'response.output_text.delta':
        if (typeof payload.delta === 'string' && onDelta) {
          onDelta(payload);
        }
        break;
      case 'response.output_item.added': {
        const item = payload.item;
        if (item?.type === 'web_search_call') {
          const callId = item.id || `ws_${payload.output_index ?? startedSearches.size}`;
          const query = typeof item.action?.query === 'string' ? item.action.query : '';
          emitSearchStart(callId, query);
        }
        break;
      }
      case 'response.web_search_call.in_progress':
      case 'response.web_search_call.searching': {
        const callId = payload.item_id || `ws_${payload.output_index ?? startedSearches.size}`;
        emitSearchStart(callId, '');
        break;
      }
      case 'response.output_item.done':
        if (payload.item) {
          if (typeof payload.output_index === 'number') {
            outputItems[payload.output_index] = payload.item;
          } else {
            outputItems.push(payload.item);
          }
          if (payload.item.type === 'web_search_call' && onServerToolEvent) {
            const callId = payload.item.id || `ws_${payload.output_index ?? completedSearches.size}`;
            if (!completedSearches.has(callId)) {
              completedSearches.add(callId);
              const action = payload.item.action || {};
              const query = typeof action.query === 'string'
                ? action.query
                : (Array.isArray(action.queries) && typeof action.queries[0] === 'string' ? action.queries[0] : '');
              const resultCount = Array.isArray(action.sources) ? action.sources.length : 0;
              onServerToolEvent({
                callId,
                tool: 'web_search',
                ...(query ? { query } : {}),
                ok: payload.item.status !== 'failed',
                ...(resultCount > 0 ? { resultCount } : {}),
              });
            }
          }
        }
        break;
      case 'response.completed':
      case 'response.incomplete':
        if (payload.response) {
          assembled.id = payload.response.id || assembled.id;
          assembled.model = payload.response.model || assembled.model;
          assembled.status = payload.response.status || assembled.status;
          if (payload.response.usage) assembled.usage = payload.response.usage;
          if (Array.isArray(payload.response.output) && payload.response.output.length > 0) {
            assembled.output = payload.response.output;
          }
        }
        break;
      case 'response.failed': {
        const err = payload.response?.error || {};
        throw AppError.provider(
          err.message || 'OpenAI reported an error mid-stream',
          { provider: 'openai', code: err.code }
        );
      }
      case 'error':
        throw AppError.provider(
          payload.error?.message || payload.message || 'OpenAI reported an error mid-stream',
          { provider: 'openai', code: payload.error?.code || payload.code }
        );
      default:
        break;
    }
  };

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true }).replace(/\r/g, '');

      let sep;
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          let payload;
          try { payload = JSON.parse(data); } catch { continue; }
          handleEvent(payload);
        }
      }
    }

    if (assembled.output === outputItems) {
      assembled.output = outputItems.filter(Boolean);
    }
    return assembled;
  } catch (err) {
    if (err && err.name === 'AbortError') {
      try { err.partialUsage = extractUsage(assembled); } catch { /* never mask the abort */ }
    }
    throw err;
  }
}

/**
 * Streaming chat completion — pipes raw OpenAI SSE straight to Express `res`
 * while latching usage via `openaiUsageWatcher` without modifying bytes.
 *
 * @param {string} apiKey
 * @param {Object} params
 * @param {import('express').Response} res
 * @param {AbortSignal} [signal]
 * @returns {Promise<Object|null>} Normalised usage, or null if none arrived
 */
async function stream(apiKey, params, res, signal) {
  const headers = buildHeaders(apiKey);
  const body = buildRequestBody({ ...params, stream: true });

  logger.debug({ model: body.model, inputCount: body.input.length }, 'OpenAI stream request');

  let response;
  try {
    response = await fetch(OPENAI_API_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    if (err.name === 'AbortError') {
      logger.debug('OpenAI stream fetch aborted by client');
      if (!res.headersSent) res.end();
      return null;
    }
    throw err;
  }

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw mapApiError(response, errorData);
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const watcher = openaiUsageWatcher();

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      const chunk = decoder.decode(value, { stream: true });
      watcher.push(chunk);
      res.write(chunk);
    }
  } catch (err) {
    if (err.name === 'AbortError') {
      logger.debug('OpenAI stream aborted by client');
    } else {
      logger.error({ err }, 'Error reading OpenAI stream');
      const partial = watcher.usage();
      if (partial) {
        try { err.partialUsage = extractUsage({ usage: partial }); } catch { /* never mask */ }
      }
      throw err;
    }
  } finally {
    res.end();
  }

  const usage = watcher.usage();
  return usage ? extractUsage({ usage }) : null;
}

// Non-chat / non-Responses model families to filter out of GET /v1/models.
const CHAT_MODEL_PREFIX = /^(?:gpt-|o[134](?:-|$)|chatgpt-)/i;
const EXCLUDED_MODEL_PATTERN = /(?:realtime|audio|transcribe|tts|instruct|image|search|deep-research|sora|whisper|embedding|moderation|dall-e|babbage|davinci)/i;
const IMAGE_MODEL_PATTERN = /^(?:gpt-image|dall-e)(?:-|$)/i;

/**
 * Whether an OpenAI model id from `/v1/models` is a chat/reasoning model
 * suitable for Solier's chat model picker.
 * @param {string} id
 * @returns {boolean}
 */
function isChatModelId(id) {
  if (!id || typeof id !== 'string') return false;
  if (id.startsWith('ft:')) return false;
  if (!CHAT_MODEL_PREFIX.test(id)) return false;
  if (EXCLUDED_MODEL_PATTERN.test(id)) return false;
  return true;
}

/**
 * Whether an OpenAI model id from `/v1/models` is a pure image-generation model
 * (`gpt-image-*`, `dall-e-*`) eligible for Solier's Dedicated Image Model slot (MM-01).
 * @param {string} id
 * @returns {boolean}
 */
function isImageModelId(id) {
  if (!id || typeof id !== 'string') return false;
  if (id.startsWith('ft:')) return false;
  return IMAGE_MODEL_PATTERN.test(id);
}

/**
 * Format an OpenAI model id into a readable display name matching Anthropic
 * and Gemini's catalog polish (OpenAI's `/v1/models` omits display names).
 * Examples: `gpt-6.2-sol` → `GPT-6.2 Sol`, `gpt-5.1-mini` → `GPT-5.1 Mini`,
 * `gpt-image-1.5` → `GPT Image 1.5`, `dall-e-3` → `DALL-E 3`,
 * `o4-mini-2025-04-16` → `o4 Mini (2025-04-16)`.
 * @param {string} id
 * @returns {string}
 */
function formatModelDisplayName(id) {
  if (!id || typeof id !== 'string') return '';
  let rest = id.trim();
  let dateSuffix = '';
  const dateMatch = /-(\d{4}-\d{2}-\d{2})$/.exec(rest);
  if (dateMatch) {
    dateSuffix = ` (${dateMatch[1]})`;
    rest = rest.slice(0, dateMatch.index);
  }

  let head = '';
  let tail = rest;
  const chatGptMatch = /^chatgpt-([0-9][^-]*)(?:-(.*))?$/i.exec(rest);
  const gptImageMatch = /^gpt-image(?:-(.*))?$/i.exec(rest);
  const dalleMatch = /^dall-e(?:-(.*))?$/i.exec(rest);
  const gptMatch = /^gpt-([0-9][^-]*)(?:-(.*))?$/i.exec(rest);
  const oMatch = /^(o[134])(?:-(.*))?$/i.exec(rest);

  if (chatGptMatch) {
    head = `ChatGPT-${chatGptMatch[1]}`;
    tail = chatGptMatch[2] || '';
  } else if (gptImageMatch) {
    head = 'GPT Image';
    tail = gptImageMatch[1] || '';
  } else if (dalleMatch) {
    head = 'DALL-E';
    tail = dalleMatch[1] || '';
  } else if (gptMatch) {
    head = `GPT-${gptMatch[1]}`;
    tail = gptMatch[2] || '';
  } else if (oMatch) {
    head = oMatch[1].toLowerCase();
    tail = oMatch[2] || '';
  }

  const formatWord = (w) => {
    if (!w) return '';
    if (/^[0-9]+(?:\.[0-9]+)?$/.test(w)) return w;
    return w.charAt(0).toUpperCase() + w.slice(1);
  };

  const parts = [];
  if (head) parts.push(head);
  if (tail) {
    for (const token of tail.split('-').filter(Boolean)) {
      parts.push(formatWord(token));
    }
  }
  return (parts.join(' ') || id) + dateSuffix;
}

/**
 * Fetch available chat/reasoning and image-generation models from OpenAI.
 * @param {string} apiKey - User's OpenAI API key
 * @returns {Promise<Array<{id: string, name: string, role: 'chat'|'image', created?: number}>>}
 */
async function listModels(apiKey) {
  const response = await fetch(OPENAI_MODELS_URL, {
    method: 'GET',
    headers: buildHeaders(apiKey),
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw mapApiError(response, errorData);
  }

  const data = await response.json();
  return (data.data || [])
    .filter((m) => isChatModelId(m.id) || isImageModelId(m.id))
    .sort((a, b) => (b.created || 0) - (a.created || 0))
    .map((m) => ({
      id: m.id,
      name: formatModelDisplayName(m.id),
      role: isImageModelId(m.id) ? 'image' : 'chat',
      created: m.created,
    }));
}

/**
 * Build minimal-reasoning model parameters for short, deterministic background
 * jobs (chat auto-naming, aux expressions) using the lowest effort supported
 * by the model family so reasoning models don't exhaust `max_output_tokens`.
 *
 * @param {string} model
 * @param {{ maxTokens?: number, temperature?: number }} [opts]
 * @returns {Object}
 */
function buildAuxModelParams(model, { maxTokens = 512, temperature = 0 } = {}) {
  const base = { maxTokens, temperature, temperatureEnabled: true };
  if (!isReasoningModel(model)) return base;
  const allowed = allowedReasoningEfforts(model);
  const effort = ['none', 'minimal', 'low'].find((e) => allowed.has(e));
  return effort ? { ...base, openai: { reasoningEffort: effort } } : base;
}

module.exports = {
  chat,
  chatRaw,
  streamRaw,
  stream,
  listModels,
  extractUsage,
  formatChatResult,
  buildRequestBody,
  buildAuxModelParams,
  mapApiError,
  // Tool contract (OA-02)
  formatTools,
  extractToolCalls,
  buildToolResultMessage,
  formatFinalSseEvent,
  // Web Search (WS-02b)
  extractWebSources,
  extractServerToolEvents,
  // Model classification rules (mirrored in js/util/model-rules.js)
  isReasoningModel,
  isGpt5PlusModel,
  isGpt6PlusModel,
  supportsNoneEffort,
  supportsSampling,
  supportsCacheRetention,
  isChatModelId,
  isImageModelId,
  formatModelDisplayName,
};
