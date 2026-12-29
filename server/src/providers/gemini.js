/**
 * Gemini Provider Module
 *
 * Handles communication with Google's Gemini API for chat completions.
 * Supports both streaming and non-streaming responses.
 */

const AppError = require('../utils/AppError');
const { logger } = require('../utils/logger');
const { geminiUsageWatcher } = require('./usageWatcher');
const { sanitizeWebSources } = require('../utils/webSources');
const { isNativeImageChatModel } = require('./capabilities');

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

/**
 * Build request headers for Gemini API
 * @param {string} apiKey - The user's Google API key
 * @returns {Object} Headers object
 */
function buildHeaders(apiKey) {
  return {
    'Content-Type': 'application/json',
    'x-goog-api-key': apiKey,
  };
}

/**
 * Whether a model id names a current-generation Gemini model: Gemini 3.5 or
 * later (3.6 Flash, 3.5 Flash-Lite, 3.8 Flash, 4 Argon; 3.5 Flash is routed to
 * 3.6). Those ignore temperature/topP/topK, reject prefill with a 400, and
 * take thinkingLevel rather than thinkingBudget. Ids are
 * `gemini-<major>[.<minor>]-<name>`; anything that doesn't parse (an alias like
 * `gemini-flash-latest`, a custom id) is treated as older.
 * The model view mirrors this in js/util/model-rules.js; test-modelparams.js
 * checks the copies agree, so change both together.
 * @param {string} model
 * @returns {boolean}
 */
function isCurrentGenerationModel(model) {
  const m = /^gemini-(\d+)(?:\.(\d+))?-/.exec(String(model || ''));
  if (!m) return false;
  const major = Number(m[1]);
  const minor = m[2] === undefined ? 0 : Number(m[2]);
  return major > 3 || (major === 3 && minor >= 5);
}

/**
 * Build the request body for Gemini API
 * @param {Object} params - Chat parameters
 * @returns {Object} Request body
 */
function buildRequestBody(params) {
  const { model, messages, systemPrompt, modelParams, prefill, tools, webSearch } = params;

  // Convert messages to Google format: 'assistant' -> 'model', 'user' -> 'user'
  const contents = messages.map(msg => {
    // Already-native message (raw model reply or functionResponse turn from
    // the tool loop): pass its parts through VERBATIM so functionCall parts
    // keep their thoughtSignature (raw-message discipline, Track A).
    if (Array.isArray(msg.parts)) {
      return {
        role: msg.role === 'assistant' || msg.role === 'model' ? 'model' : 'user',
        parts: msg.parts,
      };
    }
    // If content is an array (with attachments), convert to parts format
    if (Array.isArray(msg.content)) {
      const parts = msg.content.map(item => {
        if (item.type === 'text') {
          return { text: item.text };
        } else if (item.type === 'image') {
          // Convert Anthropic-flavored image block to Gemini's inline_data.
          return {
            inline_data: {
              mime_type: item.source?.media_type || 'image/png',
              data: item.source?.data || '',
            },
          };
        } else if (item.type === 'document') {
          // PDFs (Anthropic-flavored 'document' block) go inline for Gemini.
          // Previously fell through to String(item) → '[object Object]'.
          return {
            inline_data: {
              mime_type: item.source?.media_type || 'application/pdf',
              data: item.source?.data || '',
            },
          };
        } else if (item.type === 'audio') {
          // Gemini supports audio via inline_data; Anthropic doesn't, so this
          // block only reaches here when the frontend emits it for Gemini.
          if (item.fileUri) {
            return {
              file_data: {
                file_uri: item.fileUri,
                ...(item.mimeType ? { mime_type: item.mimeType } : {}),
              },
            };
          }
          return {
            inline_data: {
              mime_type: item.source?.media_type || 'audio/wav',
              data: item.source?.data || '',
            },
          };
        } else if (item.type === 'video') {
          // Gemini supports video via inline_data (small clips) or file_data
          // (YouTube URLs & Gemini Files API URIs — MM-02 / MM-04).
          if (item.fileUri) {
            return {
              file_data: {
                file_uri: item.fileUri,
                ...(item.mimeType ? { mime_type: item.mimeType } : {}),
              },
            };
          }
          return {
            inline_data: {
              mime_type: item.source?.media_type || 'video/mp4',
              data: item.source?.data || '',
            },
          };
        } else if (item.type === 'web_link') {
          return { text: `[Attached link: ${item.url || ''}]` };
        }
        return { text: String(item) };
      });
      return {
        role: msg.role === 'assistant' ? 'model' : 'user',
        parts,
      };
    }

    // Simple text content
    return {
      role: msg.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: msg.content }],
    };
  });

  // Current-generation models (Gemini 3.5 and later — see
  // isCurrentGenerationModel) reject a trailing model turn with a 400, ignore
  // temperature/topP/topK (a 400 in future generations, per Google), and
  // deprecate thinkingBudget in favour of thinkingLevel. None of those is sent
  // to them; the model view hides the matching controls.
  const current = isCurrentGenerationModel(model);

  // Add prefill as model message if provided
  if (prefill && prefill.trim() && !current) {
    contents.push({ role: 'model', parts: [{ text: prefill.trim() }] });
  }

  // Build generationConfig with only enabled parameters
  const generationConfig = {
    maxOutputTokens: modelParams?.maxTokens || 4096,
  };
  // MM-05: conversational Gemini image-output models (e.g. gemini-*-image*)
  // need explicit responseModalities so they return inline generated images.
  if (isNativeImageChatModel('google', model)) {
    generationConfig.responseModalities = ['TEXT', 'IMAGE'];
  }

  if (!current && modelParams?.temperatureEnabled !== false && modelParams?.temperature !== undefined) {
    generationConfig.temperature = modelParams.temperature;
  }
  if (!current && modelParams?.topPEnabled !== false && modelParams?.topP !== undefined) {
    generationConfig.topP = modelParams.topP;
  }
  if (!current && modelParams?.topKEnabled !== false && modelParams?.topK !== undefined) {
    generationConfig.topK = modelParams.topK;
  }
  if (modelParams?.stopSequences && modelParams.stopSequences.length > 0) {
    generationConfig.stopSequences = modelParams.stopSequences;
  }

  // Add thinkingConfig based on the model's thinking mode. thinkingLevel
  // (Gemini 3+) and thinkingBudget (Gemini 2.5) are mutually exclusive — the API
  // rejects both. Legacy profiles predate `thinkingApi`: infer 'level' from a
  // set thinkingLevel so they keep working.
  const g = modelParams?.google || {};
  const thinkingApi = g.thinkingApi
    || ((g.thinkingLevel && g.thinkingLevel !== 'off') ? 'level' : 'off');
  if (thinkingApi === 'level' && g.thinkingLevel && g.thinkingLevel !== 'off') {
    generationConfig.thinkingConfig = { thinkingLevel: g.thinkingLevel };
  } else if (thinkingApi === 'budget' && !current
    && typeof g.thinkingBudget === 'number' && g.thinkingBudget >= -1) {
    // A budget left on a profile from before the switch to a current model is
    // dropped: the model then thinks at its default level ("Model default").
    generationConfig.thinkingConfig = { thinkingBudget: g.thinkingBudget };
  }

  // Additional Gemini generationConfig controls (mediaResolution, seed,
  // presencePenalty, frequencyPenalty). Each is omitted when unset/disabled.
  const VALID_MEDIA_RES = ['MEDIA_RESOLUTION_LOW', 'MEDIA_RESOLUTION_MEDIUM', 'MEDIA_RESOLUTION_HIGH'];
  if (VALID_MEDIA_RES.includes(g.mediaResolution)) {
    generationConfig.mediaResolution = g.mediaResolution;
  }
  if (g.seedEnabled === true && g.seed !== undefined && g.seed !== '' && Number.isInteger(Number(g.seed))) {
    generationConfig.seed = Number(g.seed);
  }
  if (g.presencePenaltyEnabled === true && typeof g.presencePenalty === 'number' && Number.isFinite(g.presencePenalty)) {
    generationConfig.presencePenalty = g.presencePenalty;
  }
  if (g.frequencyPenaltyEnabled === true && typeof g.frequencyPenalty === 'number' && Number.isFinite(g.frequencyPenalty)) {
    generationConfig.frequencyPenalty = g.frequencyPenalty;
  }

  const body = {
    contents,
    generationConfig,
  };

  // Add system instruction if provided
  if (systemPrompt) {
    body.systemInstruction = {
      parts: [{ text: systemPrompt }],
    };
  }

  // Advertise tools (Track A) or native Google Search grounding (WS-03).
  // Legacy Gemini (< 3.5) rejects combining `functionDeclarations` and
  // `google_search` in one call, so those keep custom tools only when bridged.
  // Current-gen Gemini (3.5+/4.x) supports combining them natively via
  // `toolConfig.includeServerSideToolInvocations: true`.
  if (Array.isArray(tools) && tools.length > 0) {
    if (webSearch === true && current) {
      body.tools = [{ google_search: {} }, ...formatTools(tools)];
      body.toolConfig = { includeServerSideToolInvocations: true };
    } else {
      body.tools = formatTools(tools);
    }
  } else if (webSearch === true) {
    body.tools = [{ google_search: {} }];
  }

  // Add safety settings if configured
  if (modelParams?.google) {
    const safetySettings = [];
    if (modelParams.google.safetyHarassment) {
      safetySettings.push({
        category: 'HARM_CATEGORY_HARASSMENT',
        threshold: modelParams.google.safetyHarassment,
      });
    }
    if (modelParams.google.safetyHate) {
      safetySettings.push({
        category: 'HARM_CATEGORY_HATE_SPEECH',
        threshold: modelParams.google.safetyHate,
      });
    }
    if (modelParams.google.safetySexual) {
      safetySettings.push({
        category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT',
        threshold: modelParams.google.safetySexual,
      });
    }
    if (modelParams.google.safetyDangerous) {
      safetySettings.push({
        category: 'HARM_CATEGORY_DANGEROUS_CONTENT',
        threshold: modelParams.google.safetyDangerous,
      });
    }
    if (safetySettings.length > 0) {
      body.safetySettings = safetySettings;
    }
  }

  return body;
}

// =============================================================================
// Tool contract (Track A, P2-01) — formatTools / extractToolCalls /
// buildToolResultMessage. Mirrors providers/anthropic.js so the chat loop
// stays provider-agnostic. See "Decisions" in docs/design/PHASE2_TASKS.md.
// =============================================================================

/**
 * Convert a JSON Schema fragment to Gemini's Schema shape. Gemini's `type`
 * field is a proto enum (STRING / OBJECT / ...), so JSON Schema's lowercase
 * types are uppercased recursively; other fields pass through.
 * @param {Object} schema
 * @returns {Object}
 */
function toGeminiSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'type' && typeof value === 'string') {
      out.type = value.toUpperCase();
    } else if (key === 'properties' && value && typeof value === 'object') {
      out.properties = {};
      for (const [prop, sub] of Object.entries(value)) {
        out.properties[prop] = toGeminiSchema(sub);
      }
    } else if (key === 'items') {
      out.items = toGeminiSchema(value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Translate provider-neutral tool definitions into Gemini's `tools` param
 * (a single functionDeclarations group). A no-argument tool omits
 * `parameters` entirely — Gemini rejects an OBJECT schema with no properties.
 * @param {Array} defs - tools/definitions.js TOOL_DEFINITIONS
 * @returns {Array} Gemini tools array
 */
function formatTools(defs) {
  return [{
    functionDeclarations: defs.map((d) => {
      const decl = { name: d.name, description: d.description };
      if (d.input_schema && Object.keys(d.input_schema.properties || {}).length > 0) {
        decl.parameters = toGeminiSchema(d.input_schema);
      }
      return decl;
    }),
  }];
}

/**
 * Extract function calls from a non-streaming generateContent response.
 *
 * Gemini has no per-call ids, so stable synthetic ids (`name_index`) are
 * minted for dispatch. The raw candidate parts are returned as
 * `rawAssistantMessage` and must be replayed VERBATIM in the continuation
 * request — Gemini 2.5's functionCall parts carry a `thoughtSignature` that
 * the API requires back (raw-message discipline).
 *
 * @param {Object} data - Parsed generateContent response JSON
 * @returns {{ calls: Array<{id: string, name: string, input: Object}>,
 *             rawAssistantMessage: {role: 'model', parts: Array} } | null}
 *          null when the response contains no function calls (final answer).
 */
function extractToolCalls(data) {
  const parts = data.candidates?.[0]?.content?.parts || [];
  const calls = [];
  parts.forEach((part, i) => {
    if (part.functionCall) {
      calls.push({
        id: `${part.functionCall.name}_${i}`,
        name: part.functionCall.name,
        input: part.functionCall.args || {},
      });
    }
  });
  if (calls.length === 0) return null;
  return { calls, rawAssistantMessage: { role: 'model', parts } };
}

/**
 * Build the user-role continuation message carrying function responses.
 * Handles parallel calls: all results return in ONE message, ordered like
 * `calls`. Gemini matches responses by function NAME (it has no call ids) —
 * so when the SAME function is called twice in one turn, pairing relies
 * entirely on order. The loop must keep results[i] answering calls[i]; this
 * function preserves that order into the parts array.
 * @param {Array<{id, name, input}>} calls - From extractToolCalls
 * @param {Array<{content: string, isError?: boolean}>} results - results[i] answers calls[i]
 * @returns {{role: 'user', parts: Array}} Message for the continuation request
 */
function buildToolResultMessage(calls, results) {
  if (results.length !== calls.length) {
    // A mismatch is a tool-loop programming error; fail loudly with a clear
    // message instead of a TypeError deep in the map below.
    throw new Error(`buildToolResultMessage: ${calls.length} calls but ${results.length} results`);
  }
  const parts = [];
  calls.forEach((call, i) => {
    const res = results[i];
    parts.push({
      functionResponse: {
        name: call.name,
        response: res.isError
          ? { error: res.content }
          : { output: res.content },
      },
    });
    // MM-05: attach vision QC preview image alongside the functionResponse so
    // Gemini literally sees the generated image before replying.
    if (res.image?.base64Data) {
      parts.push({
        inline_data: {
          mime_type: res.image.mimeType || 'image/png',
          data: res.image.base64Data,
        },
      });
    }
  });
  return {
    role: 'user',
    parts,
  };
}

/**
 * Shape the tool loop's final answer as ONE synthetic provider-native SSE
 * payload (P2-02, decision 3): the client's existing Gemini stream parser
 * consumes it with zero changes (text + any generated images as parts).
 * Part of the tool contract so chat.js never needs provider-shape knowledge.
 * @param {{text: string, generatedImages?: Array}} result - formatChatResult output
 * @returns {{event: string|null, data: Object}}
 */
function formatFinalSseEvent(result) {
  const parts = [
    { text: result.text },
    ...(result.generatedImages || []).map((img) => ({
      inlineData: { mimeType: img.mimeType, data: img.base64Data },
    })),
  ];
  return { event: null, data: { candidates: [{ content: { parts } }] } };
}

/**
 * Map Gemini API errors to AppError
 * @param {Response} response - Fetch response
 * @param {Object} errorData - Parsed error response
 * @returns {AppError}
 */
function mapApiError(response, errorData) {
  const status = response.status;
  const errorMessage = errorData?.error?.message || `Gemini API error (${status})`;
  const errorStatus = errorData?.error?.status;

  switch (errorStatus) {
    case 'INVALID_ARGUMENT':
      if (errorMessage.includes('API key')) {
        return AppError.provider('Invalid Google API key. Please check your key in Settings.', { provider: 'google', status: errorStatus });
      }
      return AppError.validation(errorMessage, { provider: 'google', status: errorStatus });
    case 'PERMISSION_DENIED':
      return AppError.provider('API key does not have permission. Enable the Generative Language API in Google Cloud Console.', { provider: 'google', status: errorStatus });
    case 'RESOURCE_EXHAUSTED': {
      const retryAfter = parseInt(response.headers.get('retry-after'), 10) || 60;
      const rateLimitError = AppError.rateLimited(retryAfter);
      rateLimitError.message = 'Rate limit exceeded. Please wait and try again.';
      return rateLimitError;
    }
    case 'NOT_FOUND':
      return AppError.validation(`Model not found. ${errorMessage}`, { provider: 'google', status: errorStatus });
    default:
      break;
  }

  // HTTP status code fallback
  switch (status) {
    case 400:
      return AppError.validation(errorMessage, { provider: 'google' });
    case 401:
    case 403:
      return AppError.provider('Invalid or unauthorized Google API key.', { provider: 'google' });
    case 429: {
      const retryAfter = parseInt(response.headers.get('retry-after'), 10) || 60;
      const rateLimitErr = AppError.rateLimited(retryAfter);
      rateLimitErr.message = errorMessage;
      return rateLimitErr;
    }
    case 500:
    case 502:
    case 503:
      return AppError.provider('Gemini API is temporarily unavailable. Please try again later.', { provider: 'google' });
    default:
      return AppError.provider(errorMessage, { provider: 'google', status });
  }
}

/**
 * Parse multimodal response from Gemini (text + generated images)
 * @param {Object} candidate - The response candidate from Gemini API
 * @returns {Object} { text: string, generatedImages: Array }
 */
function parseMultimodalResponse(candidate) {
  const result = {
    text: '',
    generatedImages: [],
  };

  if (!candidate?.content?.parts) {
    logger.debug({ finishReason: candidate?.finishReason }, 'Gemini response has no content parts');
    return result;
  }

  const textParts = [];

  for (const part of candidate.content.parts) {
    if (part.text) {
      textParts.push(part.text);
    } else if (part.inlineData) {
      result.generatedImages.push({
        mimeType: part.inlineData.mimeType,
        base64Data: part.inlineData.data,
      });
    }
  }

  result.text = textParts.join('');
  return result;
}

/**
 * Normalise Gemini's usageMetadata into the shape usage_events stores (U-01,
 * docs/design/USAGE_MEASUREMENT_DESIGN.md).
 *
 * THE TRAP, and the reason this function exists rather than a shared mapper:
 * Anthropic's `output_tokens` already INCLUDES thinking, while Gemini's
 * `candidatesTokenCount` EXCLUDES it and reports `thoughtsTokenCount` apart.
 * Summing the two is what makes `outputTokens` mean the same thing on both
 * sides. Without the sum, every Gemini turn with thinking on under-reports —
 * and the error grows with thinking level, so it would look like a rounding
 * discrepancy right up until someone ran level=high.
 *
 * `thinkingTokens` keeps the split visible, since Gemini does report it.
 *
 * @param {Object} data - a generateContent response (or anything with usageMetadata)
 * @returns {Object|null} normalised usage, or null when the response carries none
 */
function sumGeminiModalityTokens(details, modality) {
  if (!Array.isArray(details)) return 0;
  const target = String(modality || '').toUpperCase();
  let sum = 0;
  for (const entry of details) {
    if (entry && String(entry.modality || '').toUpperCase() === target) {
      const n = Number(entry.tokenCount);
      if (Number.isFinite(n) && n > 0) sum += Math.floor(n);
    }
  }
  return sum;
}

function countGeminiGeneratedImages(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  let count = 0;
  if (Array.isArray(parts)) {
    for (const p of parts) {
      if (p?.thought === true) continue;
      const inline = p?.inlineData || p?.inline_data;
      const mime = String(inline?.mimeType || inline?.mime_type || '').toLowerCase();
      if (inline?.data && (!mime || mime.startsWith('image/'))) {
        count += 1;
      }
    }
  }
  if (count > 0) return count;
  return Number.isInteger(data?.imagesGenerated) && data.imagesGenerated > 0 ? data.imagesGenerated : 0;
}

function extractUsage(data) {
  const u = data?.usageMetadata;
  if (!u) return null;
  const thoughts = u.thoughtsTokenCount || 0;
  const cached = u.cachedContentTokenCount || 0;
  const gm = data?.candidates?.[0]?.groundingMetadata;
  const wsQueries = Array.isArray(gm?.webSearchQueries)
    ? gm.webSearchQueries.filter(q => typeof q === 'string' && q.trim()).length
    : 0;
  const wsChunks = Array.isArray(gm?.groundingChunks) ? gm.groundingChunks.length : 0;
  const webSearchRequests = wsQueries > 0 ? wsQueries : (wsChunks > 0 ? 1 : 0);

  // U-06: separate image-modality tokens (e.g. Gemini native image / Nano Banana,
  // where IMAGE output tokens are priced separately from text output tokens).
  // Subtract any cached IMAGE tokens so `imageInputTokens` upholds the same
  // uncached-input contract as `inputTokens`.
  const promptImageTokens = sumGeminiModalityTokens(u.promptTokensDetails, 'IMAGE');
  const cachedImageTokens = sumGeminiModalityTokens(u.cacheTokensDetails, 'IMAGE');
  const imageInputTokens = Math.max(0, promptImageTokens - cachedImageTokens);
  const imageOutputTokens = sumGeminiModalityTokens(u.candidatesTokensDetails, 'IMAGE');
  const imagesGenerated = countGeminiGeneratedImages(data);

  return {
    // THE SAME TRAP ON THE INPUT SIDE. Anthropic's `input_tokens` is the
    // UNCACHED remainder — the full prompt is input + cache_read + cache_write
    // — while Gemini's `promptTokenCount` is the whole prompt, cached part
    // included. Storing both unadjusted would make `inputTokens + cacheRead`
    // double-count on Gemini and not on Anthropic: a 2,005-token prompt with
    // 2,000 cached reads as 2,005 one side and 4,005 the other, for the
    // identical request. Subtracting keeps the column meaning "uncached input"
    // on both, so the classes stay addable — which is the whole point of
    // storing them separately (design doc §6).
    //
    // Inert until prompt caching ships, since `cachedContentTokenCount` is
    // absent today; `raw` keeps the provider's own figure either way.
    inputTokens: Math.max(0, (u.promptTokenCount || 0) - cached),
    outputTokens: (u.candidatesTokenCount || 0) + thoughts,
    cacheRead: cached,
    cacheWrite: 0,                       // Gemini has no cache-write equivalent
    thinkingTokens: thoughts,
    ...(webSearchRequests > 0 ? { webSearchRequests } : {}),
    ...(imageInputTokens > 0 ? { imageInputTokens } : {}),
    ...(imageOutputTokens > 0 ? { imageOutputTokens } : {}),
    ...(imagesGenerated > 0 ? { imagesGenerated } : {}),
    raw: u,
  };
}

/**
 * Merge a streaming chunk's `groundingMetadata` into an accumulated object so
 * queries, chunks, and Google's searchEntryPoint survive across split SSE frames.
 */
function mergeGroundingMetadata(target, incoming) {
  if (!incoming || typeof incoming !== 'object') return target;
  const acc = target || { webSearchQueries: [], groundingChunks: [], searchEntryPoint: null };
  if (Array.isArray(incoming.webSearchQueries)) {
    const seen = new Set(acc.webSearchQueries);
    for (const q of incoming.webSearchQueries) {
      if (typeof q === 'string' && q.trim() && !seen.has(q)) {
        seen.add(q);
        acc.webSearchQueries.push(q);
      }
    }
  }
  if (Array.isArray(incoming.groundingChunks)) {
    for (const chunk of incoming.groundingChunks) {
      if (chunk && typeof chunk === 'object') acc.groundingChunks.push(chunk);
    }
  }
  if (incoming.searchEntryPoint && typeof incoming.searchEntryPoint.renderedContent === 'string' && incoming.searchEntryPoint.renderedContent.trim()) {
    acc.searchEntryPoint = incoming.searchEntryPoint;
  }
  return acc;
}

/**
 * Extract sanitized web sources + Google's searchEntryPoint HTML from a Gemini
 * generateContent response (`candidates[0].groundingMetadata`). (WS-03)
 *
 * @param {Object} data - Raw generateContent response
 * @returns {Object|null} Sanitized { queries, sources, searchEntryPointHtml? } or null
 */
function extractWebSources(data) {
  const gm = data?.candidates?.[0]?.groundingMetadata;
  if (!gm || typeof gm !== 'object') return null;

  const queries = Array.isArray(gm.webSearchQueries) ? gm.webSearchQueries : [];
  const sources = (Array.isArray(gm.groundingChunks) ? gm.groundingChunks : [])
    .map(c => ({
      title: c?.web?.title || '',
      url: c?.web?.uri || '',
    }))
    .filter(s => s.url);
  const searchEntryPointHtml = typeof gm.searchEntryPoint?.renderedContent === 'string'
    ? gm.searchEntryPoint.renderedContent
    : null;

  return sanitizeWebSources({ queries, sources, searchEntryPointHtml });
}

/**
 * Extract compact `web_search` tool-activity events from Gemini's native
 * `groundingMetadata` (WS-03). Consumed by `runToolLoop` at round end so the
 * live progress thread and persisted `<tool_trail>` record Gemini searches in
 * the same shape as Anthropic and OpenAI.
 *
 * @param {Object} data - Raw generateContent response
 * @returns {Array<Object>}
 */
function extractServerToolEvents(data) {
  const gm = data?.candidates?.[0]?.groundingMetadata;
  if (!gm || typeof gm !== 'object') return [];

  const queries = (Array.isArray(gm.webSearchQueries) ? gm.webSearchQueries : [])
    .map(q => (typeof q === 'string' ? q.trim() : ''))
    .filter(Boolean);
  const parsed = extractWebSources(data);
  const resultCount = parsed?.sources?.length || 0;

  if (queries.length > 0) {
    return queries.map((query, i) => ({
      callId: `gemini_ws_${i}`,
      tool: 'web_search',
      query,
      ok: true,
      ...(i === queries.length - 1 && resultCount > 0 ? { resultCount } : {}),
    }));
  }
  if (resultCount > 0) {
    return [{
      callId: 'gemini_ws_0',
      tool: 'web_search',
      ok: true,
      resultCount,
    }];
  }
  return [];
}

/**
 * Non-streaming request returning the RAW parsed generateContent response.
 * The tool loop (P2-02) needs the native shape for extractToolCalls; chat()
 * wraps this for the plain no-tools path.
 * @param {string} apiKey - User's Google API key
 * @param {Object} params - Chat parameters (may include tools + raw parts messages)
 * @param {AbortSignal} [signal] - Optional abort signal for cancellation
 * @returns {Promise<Object>} Parsed response JSON
 */
async function chatRaw(apiKey, params, signal) {
  const headers = buildHeaders(apiKey);
  const body = buildRequestBody(params);
  const { model } = params;

  const endpoint = `${GEMINI_API_BASE}/${model}:generateContent`;

  logger.debug({ model, messageCount: body.contents.length }, 'Gemini chat request');

  const response = await fetch(endpoint, {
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
 * Reduce a raw generateContent response to the app's chat-result shape.
 * @param {Object} data - Parsed generateContent response JSON
 * @param {string} model - The model the request was made with (Gemini doesn't echo it)
 * @returns {{text: string, model: string, generatedImages: Array, stopReason?: string, usage?: Object}}
 */
function formatChatResult(data, model) {
  // Extract content from Gemini response format
  const candidate = data.candidates?.[0];
  if (!candidate) {
    throw AppError.provider('No response candidates received from Gemini', { provider: 'google' });
  }

  // Parse multimodal response (text + generated images)
  const parsed = parseMultimodalResponse(candidate);

  // Handle responses with no content at all
  if (!parsed.text && parsed.generatedImages.length === 0) {
    throw AppError.provider('No content received from Gemini', { provider: 'google' });
  }

  return {
    text: parsed.text,
    model,
    generatedImages: parsed.generatedImages,
    stopReason: candidate.finishReason,
    usage: data.usageMetadata ? {
      promptTokens: data.usageMetadata.promptTokenCount,
      completionTokens: data.usageMetadata.candidatesTokenCount,
      totalTokens: data.usageMetadata.totalTokenCount,
    } : undefined,
  };
}

async function chat(apiKey, params) {
  return formatChatResult(await chatRaw(apiKey, params), params.model);
}

/**
 * Streaming request that returns the SAME raw generateContent shape as chatRaw,
 * while forwarding renderable chunks to `onDelta` as they arrive.
 *
 * The counterpart to anthropic.streamRaw, and what lets the tool loop stream
 * every round for Gemini too. The loop needs the assembled native message (to
 * extract function calls and replay it verbatim); the client needs the text as
 * it is produced.
 *
 * Gemini is EASIER than Anthropic here, in one specific way: each SSE payload is
 * a complete GenerateContentResponse whose `parts` are the increment, and a
 * `functionCall` part arrives WHOLE. There is no equivalent of Anthropic's
 * input_json_delta, so no JSON fragment reassembly — the hard part of the
 * Anthropic implementation simply does not exist.
 *
 * What does need care:
 *  - Adjacent plain-text parts are merged, so the reassembled message has one
 *    text part rather than hundreds of one-token ones. ONLY parts that are
 *    nothing but `{text}` merge — anything carrying `thoughtSignature` (or any
 *    other key) is kept intact, because that signature must survive into the
 *    continuation request exactly as sent.
 *  - `finishReason` and `usageMetadata` arrive on later chunks and are latched.
 *
 * @param {string} apiKey
 * @param {Object} params - Chat parameters (may include tools + raw parts messages)
 * @param {{onDelta?: (payload: Object) => void}} [handlers]
 * @param {AbortSignal} [signal]
 * @returns {Promise<Object>} generateContent response shape
 */
async function streamRaw(apiKey, params, { onDelta, onToolStart, onServerToolEvent } = {}, signal) {
  const headers = buildHeaders(apiKey);
  const body = buildRequestBody(params);
  const { model } = params;
  const endpoint = `${GEMINI_API_BASE}/${model}:streamGenerateContent?alt=sse`;

  logger.debug({ model, messageCount: body.contents.length }, 'Gemini streaming tool-loop request');

  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw mapApiError(response, errorData);
  }

  const parts = [];
  let finishReason;
  let usageMetadata;
  let groundingMetadata = null;
  const serverQueries = new Map();
  let lastSearchCallId = null;
  const finishedSearchIds = new Set();

  /** A part that is ONLY text can be merged with the previous one; anything else cannot. */
  const isPlainText = (p) => p && typeof p.text === 'string' && Object.keys(p).length === 1;

  const extractGoogleSearchQuery = (args) => {
    if (!args || typeof args !== 'object') return '';
    if (Array.isArray(args.queries)) {
      const first = args.queries.find((q) => typeof q === 'string' && q.trim());
      if (first) return first.trim();
    }
    return typeof args.query === 'string' ? args.query.trim() : '';
  };

  const handleEvent = (payload) => {
    if (payload.error) {
      throw AppError.provider(
        payload.error.message || 'Gemini reported an error mid-stream',
        { provider: 'google', status: payload.error.code }
      );
    }
    const candidate = payload.candidates?.[0];
    if (payload.usageMetadata) usageMetadata = payload.usageMetadata;
    if (!candidate) return;
    if (candidate.finishReason) finishReason = candidate.finishReason;
    if (candidate.groundingMetadata) {
      groundingMetadata = mergeGroundingMetadata(groundingMetadata, candidate.groundingMetadata);
    }

    const incoming = candidate.content?.parts || [];
    let renderable = false;
    for (const part of incoming) {
      const last = parts[parts.length - 1];
      if (isPlainText(part) && isPlainText(last)) last.text += part.text;
      else parts.push({ ...part });
      if (part.text || part.inlineData || part.inline_data) renderable = true;

      if (part.toolCall?.toolType === 'GOOGLE_SEARCH_WEB') {
        const callId = part.toolCall.id || `gemini_ws_${serverQueries.size}`;
        const query = extractGoogleSearchQuery(part.toolCall.args);
        serverQueries.set(callId, query);
        lastSearchCallId = callId;
        if (onToolStart) {
          onToolStart({
            callId,
            tool: 'web_search',
            ...(query ? { query } : {}),
          });
        }
      } else if (part.toolResponse?.toolType === 'GOOGLE_SEARCH_WEB') {
        const callId = part.toolResponse.id || lastSearchCallId || `gemini_ws_${serverQueries.size}`;
        const query = serverQueries.get(callId) || '';
        lastSearchCallId = callId;
        finishedSearchIds.add(callId);
        if (onServerToolEvent) {
          onServerToolEvent({
            callId,
            tool: 'web_search',
            ...(query ? { query } : {}),
            ok: true,
          });
        }
      }
    }

    // Forwarded verbatim: the client's Gemini branch already walks
    // candidates[0].content.parts for text and inline image data. Chunks with
    // nothing renderable (a bare functionCall, a trailing usage-only frame) are
    // not forwarded — they would be ignored anyway, and this keeps the wire
    // free of writes that paint nothing.
    if (renderable && onDelta) onDelta(payload);
  };

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    // Google terminates SSE lines with CRLF, so frames arrive separated by
    // `\r\n\r\n` — which contains no `\n\n` substring. Without this strip the
    // separator below never matches, no frame is ever parsed, and streamRaw
    // returns an EMPTY parts array: HTTP 200, no error, nothing rendered.
    // Stripping CR outright (rather than folding CRLF) is safe because a raw
    // CR cannot appear inside a JSON data line, and it cannot be defeated by a
    // chunk boundary landing between the CR and the LF.
    buffer += decoder.decode(value, { stream: true }).replace(/\r/g, '');

    let sep;
    while ((sep = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      for (const line of frame.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data) continue;
        let payload;
        try { payload = JSON.parse(data); } catch { continue; }
        handleEvent(payload);
      }
    }
  }

  if (lastSearchCallId && onServerToolEvent && groundingMetadata) {
    const resultCount = extractWebSources({ candidates: [{ groundingMetadata }] })?.sources?.length || 0;
    if (resultCount > 0 || !finishedSearchIds.has(lastSearchCallId)) {
      const query = serverQueries.get(lastSearchCallId) || '';
      onServerToolEvent({
        callId: lastSearchCallId,
        tool: 'web_search',
        ...(query ? { query } : {}),
        ok: true,
        ...(resultCount > 0 ? { resultCount } : {}),
      });
    }
  }

  return {
    candidates: [{
      content: { parts, role: 'model' },
      ...(finishReason ? { finishReason } : {}),
      ...(groundingMetadata ? { groundingMetadata } : {}),
    }],
    ...(usageMetadata ? { usageMetadata } : {}),
  };
  } catch (err) {
    // See the matching note in anthropic.js: a stopped turn still spent tokens,
    // so hand the caller whatever had been latched rather than dropping the
    // interrupted round entirely.
    if (err && err.name === 'AbortError') {
      try { err.partialUsage = extractUsage({ usageMetadata }); } catch { /* never mask the abort */ }
    }
    throw err;
  }
}

/**
 * Streaming chat completion
 * Pipes SSE events to the Express response
 * @param {string} apiKey - User's Google API key
 * @param {Object} params - Chat parameters
 * @param {Response} res - Express response object
 * @param {AbortSignal} [signal] - Optional abort signal for cancellation
 */
async function stream(apiKey, params, res, signal) {
  const headers = buildHeaders(apiKey);
  const body = buildRequestBody(params);
  const { model } = params;

  const endpoint = `${GEMINI_API_BASE}/${model}:streamGenerateContent?alt=sse`;

  logger.debug({ model, messageCount: body.contents.length }, 'Gemini stream request');

  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    // Handle abort during fetch
    if (err.name === 'AbortError') {
      logger.debug('Gemini stream fetch aborted by client');
      if (!res.headersSent) {
        res.end();
      }
      return;
    }
    throw err;
  }

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw mapApiError(response, errorData);
  }

  // Set SSE headers
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  // U-02: see the matching note in anthropic.js. The watcher strips CR, which
  // matters here and not there — Google delimits frames with CRLF (#170).
  const watcher = geminiUsageWatcher();

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      // Forward raw SSE chunks to client
      const chunk = decoder.decode(value, { stream: true });
      watcher.push(chunk);
      res.write(chunk);
    }
  } catch (err) {
    // Check if it's an abort error
    if (err.name === 'AbortError') {
      logger.debug('Gemini stream aborted by client');
    } else {
      logger.error({ err }, 'Error reading Gemini stream');
      // See the matching note in anthropic.js.
      const partial = watcher.usage();
      if (partial) {
        try {
          err.partialUsage = extractUsage({
            usageMetadata: partial,
            imagesGenerated: watcher.imagesGenerated(),
          });
        } catch { /* never mask */ }
      }
      throw err;
    }
  } finally {
    res.end();
  }

  const usageMetadata = watcher.usage();
  return usageMetadata
    ? extractUsage({ usageMetadata, imagesGenerated: watcher.imagesGenerated() })
    : null;
}

/**
 * Whether a raw Google `/v1beta/models` entry should be exposed in Solier's
 * model picker: chat models (`generateContent`) and pure Imagen models
 * (`imagen-*` with `predict` or `generateImages`).
 * @param {Object} m
 * @returns {boolean}
 */
function isSelectableModel(m) {
  if (!m || typeof m.name !== 'string') return false;
  const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
  if (methods.includes('generateContent')) return true;
  const id = m.name.replace(/^models\//, '');
  if (/^imagen(?:-|$)/i.test(id) && (methods.includes('predict') || methods.includes('generateImages'))) {
    return true;
  }
  return false;
}

/**
 * Fetch available models from Google (chat + Imagen image-generation models)
 * @param {string} apiKey - User's Google API key
 * @returns {Promise<Array>} List of available models
 */
async function listModels(apiKey) {
  const endpoint = GEMINI_API_BASE;

  const response = await fetch(endpoint, {
    method: 'GET',
    headers: buildHeaders(apiKey),
  });

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    throw mapApiError(response, errorData);
  }

  const data = await response.json();

  // Include generateContent models (chat + native image-output Gemini) and
  // pure Imagen image-generation models (MM-01).
  const models = (data.models || [])
    .filter(isSelectableModel)
    .map(m => {
      const id = m.name.replace(/^models\//, '');
      return {
        id,
        name: m.displayName || id,
        role: /^imagen(?:-|$)/i.test(id) ? 'image' : 'chat',
        description: m.description,
        inputTokenLimit: m.inputTokenLimit,
        outputTokenLimit: m.outputTokenLimit,
        supportedGenerationMethods: m.supportedGenerationMethods,
      };
    });

  return models;
}

/**
 * Build minimal-reasoning model parameters for short, deterministic background
 * jobs (chat auto-naming, aux expressions) so reasoning models don't burn
 * the output budget on internal thoughts before emitting a label.
 *
 * @param {string} model
 * @param {{ maxTokens?: number, temperature?: number }} [opts]
 * @returns {Object}
 */
function buildAuxModelParams(model, { maxTokens = 512, temperature = 0 } = {}) {
  const base = { maxTokens, temperature, temperatureEnabled: true };
  const id = String(model || '');
  if (isCurrentGenerationModel(id) || /^gemini-3(?:\.|$|-)/i.test(id)) {
    return { ...base, google: { thinkingApi: 'level', thinkingLevel: 'low' } };
  }
  if (/^gemini-2\.5-flash/i.test(id)) {
    return { ...base, google: { thinkingApi: 'budget', thinkingBudget: 0 } };
  }
  if (/^gemini-2\.5-pro/i.test(id)) {
    return { ...base, google: { thinkingApi: 'budget', thinkingBudget: 128 } };
  }
  return base;
}

module.exports = {
  chat,
  chatRaw,
  streamRaw,
  extractUsage,
  formatChatResult,
  stream,
  listModels,
  isSelectableModel,
  // Exposed for the request inspector (P2-U4): builds the exact provider body
  // without sending it. The API key is never part of the body (it's a header).
  buildRequestBody,
  buildAuxModelParams,
  isCurrentGenerationModel,
  // Tool contract (Track A, P2-01) — consumed by the chat tool loop.
  formatTools,
  extractToolCalls,
  buildToolResultMessage,
  formatFinalSseEvent,
  // Web Search grounding (WS-03)
  extractWebSources,
  extractServerToolEvents,
};
