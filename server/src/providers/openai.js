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
 * Whether a GPT-5+ model supports `reasoning.effort: 'none'` (GPT-5.1 and
 * later, or GPT-6+), which unlocks sampling parameters (`temperature`/`top_p`).
 * Base `gpt-5` / `gpt-5-mini` / `gpt-5-nano` do not accept `effort: 'none'`.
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
  return major > 5 || (major === 5 && minor >= 1);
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
  const { model, messages, systemPrompt, modelParams, stream = false } = params;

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

  // Reasoning effort (reasoning-capable models only)
  if (isReasoningModel(model) && reasoningEffort && reasoningEffort !== 'default') {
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

  if (stream) {
    body.stream = true;
  }

  return body;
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
    return AppError.auth('Invalid OpenAI API key. Please check your API key in Settings.');
  }

  if (status === 429) {
    const retryAfter = parseInt(response.headers.get('retry-after'), 10) || 60;
    return AppError.rateLimited(retryAfter, `OpenAI rate limit exceeded: ${message}`);
  }

  if (status === 400 || status === 403 || status === 404) {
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
  return {
    inputTokens: Math.max(0, (u.input_tokens || 0) - cached),
    outputTokens: u.output_tokens || 0,
    cacheRead: cached,
    cacheWrite: 0,
    thinkingTokens: reasoning,
    raw: u,
  };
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

/**
 * Whether an OpenAI model id from `/v1/models` is a chat/reasoning model
 * suitable for Solier's model picker.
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
 * Fetch available chat/reasoning models from OpenAI.
 * @param {string} apiKey - User's OpenAI API key
 * @returns {Promise<Array<{id: string, name: string, created?: number}>>}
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
    .filter((m) => isChatModelId(m.id))
    .sort((a, b) => (b.created || 0) - (a.created || 0))
    .map((m) => ({
      id: m.id,
      name: m.id,
      created: m.created,
    }));
}

module.exports = {
  chat,
  chatRaw,
  stream,
  listModels,
  extractUsage,
  formatChatResult,
  buildRequestBody,
  mapApiError,
  // Model classification rules (mirrored in js/util/model-rules.js)
  isReasoningModel,
  isGpt5PlusModel,
  supportsNoneEffort,
  supportsSampling,
  supportsCacheRetention,
  isChatModelId,
};
