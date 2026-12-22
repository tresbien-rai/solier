/**
 * Cross-provider Image Generation Dispatcher (MM-05).
 *
 * Supports three upstream image-generation transports behind one uniform
 * `{ bytes: Buffer, mimeType: string, revisedPrompt?: string }` contract:
 *   1. Google Imagen (`imagen-*`): `:predict`
 *   2. Google Gemini native image models (`gemini-*-image*`, `nano-banana*`):
 *      `:generateContent` with `responseModalities: ['IMAGE', 'TEXT']`
 *      (supports optional `referenceImage` for image-to-image editing)
 *   3. OpenAI Image (`gpt-image-*`, `dall-e-*`):
 *      - `/v1/images/generations` (text-to-image)
 *      - `/v1/images/edits` (multipart with `referenceImage` on `gpt-image-*`)
 */

const AppError = require('../utils/AppError');
const { logger } = require('../utils/logger');
const { getModelCapabilities } = require('./capabilities');
const gemini = require('./gemini');

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const OPENAI_IMAGES_GEN_URL = 'https://api.openai.com/v1/images/generations';
const OPENAI_IMAGES_EDIT_URL = 'https://api.openai.com/v1/images/edits';

const VALID_ASPECT_RATIOS = new Set(['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3']);

/** Map standard aspect ratio to OpenAI `size` values. */
function mapAspectRatioToOpenAISize(aspectRatio, model) {
  const isDalle3 = /^dall-e-3/i.test(String(model || ''));
  if (!aspectRatio || aspectRatio === '1:1') return '1024x1024';
  if (aspectRatio === '16:9' || aspectRatio === '3:2' || aspectRatio === '4:3') {
    return isDalle3 ? '1792x1024' : '1536x1024';
  }
  if (aspectRatio === '9:16' || aspectRatio === '2:3' || aspectRatio === '3:4') {
    return isDalle3 ? '1024x1792' : '1024x1536';
  }
  return '1024x1024';
}

async function generateWithGoogleImagen({ model, apiKey, prompt, aspectRatio, signal }) {
  const url = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:predict`;
  const parameters = {
    sampleCount: 1,
    outputOptions: { mimeType: 'image/png' },
  };
  if (aspectRatio && VALID_ASPECT_RATIOS.has(aspectRatio)) {
    parameters.aspectRatio = aspectRatio;
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      instances: [{ prompt }],
      parameters,
    }),
    signal,
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    const msg = errBody?.error?.message || `Imagen request failed (${res.status})`;
    throw AppError.provider(msg, { provider: 'google', status: res.status });
  }

  const data = await res.json();
  const pred = data?.predictions?.[0];
  const b64 = pred?.bytesBase64Encoded;
  if (!b64) {
    throw AppError.provider('Imagen returned no image data (prompt may have been filtered).', { provider: 'google' });
  }
  return {
    bytes: Buffer.from(b64, 'base64'),
    mimeType: pred.mimeType || 'image/png',
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheRead: 0,
      cacheWrite: 0,
      thinkingTokens: null,
      imageInputTokens: 0,
      imageOutputTokens: 0,
      imagesGenerated: 1,
      raw: data?.usageMetadata || { sampleCount: 1 },
    },
  };
}

async function generateWithGeminiNative({ model, apiKey, prompt, aspectRatio, referenceImage, signal }) {
  const url = `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`;
  const parts = [];
  if (referenceImage?.bytes) {
    parts.push({
      inline_data: {
        mime_type: referenceImage.mimeType || 'image/png',
        data: referenceImage.bytes.toString('base64'),
      },
    });
  }
  parts.push({ text: prompt });

  const generationConfig = {
    responseModalities: ['IMAGE', 'TEXT'],
  };
  if (aspectRatio && VALID_ASPECT_RATIOS.has(aspectRatio)) {
    generationConfig.imageConfig = { aspectRatio };
  }

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig,
    }),
    signal,
  });

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    const msg = errBody?.error?.message || `Gemini image generation failed (${res.status})`;
    throw AppError.provider(msg, { provider: 'google', status: res.status });
  }

  const data = await res.json();
  const outParts = data?.candidates?.[0]?.content?.parts || [];
  let imagePart = null;
  const textBits = [];
  for (const p of outParts) {
    const inline = p.inlineData || p.inline_data;
    if (inline?.data && !imagePart) {
      imagePart = {
        bytes: Buffer.from(inline.data, 'base64'),
        mimeType: inline.mimeType || inline.mime_type || 'image/png',
      };
    } else if (typeof p.text === 'string' && p.text.trim()) {
      textBits.push(p.text.trim());
    }
  }

  if (!imagePart) {
    const reason = textBits.join(' ') || 'Gemini returned no image in its response.';
    throw AppError.provider(reason, { provider: 'google' });
  }

  const extracted = gemini.extractUsage(data);
  const usage = extracted
    ? {
        ...extracted,
        imagesGenerated: Math.max(1, extracted.imagesGenerated || 1),
      }
    : {
        inputTokens: 0,
        outputTokens: 0,
        cacheRead: 0,
        cacheWrite: 0,
        thinkingTokens: null,
        imageInputTokens: 0,
        imageOutputTokens: 0,
        imagesGenerated: 1,
        raw: null,
      };

  return {
    ...imagePart,
    ...(textBits.length > 0 ? { revisedPrompt: textBits.join(' ') } : {}),
    usage,
  };
}

/**
 * Normalise OpenAI `/v1/images/*` usage (`gpt-image-*` token-metered payloads
 * vs. `dall-e-*` flat per-image responses without `usage`) into Solier's
 * uncached-input usage contract (U-06).
 *
 * @param {Object} data
 * @returns {Object}
 */
function extractOpenAIImageUsage(data) {
  const u = data?.usage;
  if (!u || typeof u !== 'object') {
    return {
      inputTokens: 0,
      outputTokens: 0,
      cacheRead: 0,
      cacheWrite: 0,
      thinkingTokens: null,
      imageInputTokens: 0,
      imageOutputTokens: 0,
      imagesGenerated: 1,
      raw: null,
    };
  }
  const cached = u.input_tokens_details?.cached_tokens || 0;
  const cachedImage = u.input_tokens_details?.cached_tokens_details?.image_tokens || 0;
  const rawImageIn = u.input_tokens_details?.image_tokens || 0;
  const imageOut = u.output_tokens_details?.image_tokens != null
    ? u.output_tokens_details.image_tokens
    : (u.output_tokens || 0);

  return {
    inputTokens: Math.max(0, (u.input_tokens || 0) - cached),
    outputTokens: u.output_tokens || 0,
    cacheRead: cached,
    cacheWrite: 0,
    thinkingTokens: null,
    imageInputTokens: Math.max(0, rawImageIn - cachedImage),
    imageOutputTokens: Math.max(0, imageOut),
    imagesGenerated: 1,
    raw: u,
  };
}

async function generateWithOpenAI({ model, apiKey, prompt, aspectRatio, referenceImage, signal }) {
  const isGptImage = /^gpt-image(?:-|$)/i.test(String(model || ''));
  const size = mapAspectRatioToOpenAISize(aspectRatio, model);

  let res;
  if (referenceImage?.bytes && isGptImage) {
    const form = new FormData();
    form.append('model', model);
    form.append('prompt', prompt);
    form.append('size', size);
    form.append('output_format', 'png');
    const blob = new Blob([referenceImage.bytes], { type: referenceImage.mimeType || 'image/png' });
    form.append('image', blob, referenceImage.filename || 'reference.png');

    res = await fetch(OPENAI_IMAGES_EDIT_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal,
    });
  } else {
    const body = {
      model,
      prompt,
      n: 1,
      size,
      ...(isGptImage ? { output_format: 'png' } : { response_format: 'b64_json' }),
    };
    res = await fetch(OPENAI_IMAGES_GEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal,
    });
  }

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    const msg = errBody?.error?.message || `OpenAI image generation failed (${res.status})`;
    throw AppError.provider(msg, { provider: 'openai', status: res.status });
  }

  const data = await res.json();
  const item = data?.data?.[0];
  if (!item?.b64_json) {
    throw AppError.provider('OpenAI returned no image data.', { provider: 'openai' });
  }

  return {
    bytes: Buffer.from(item.b64_json, 'base64'),
    mimeType: 'image/png',
    ...(item.revised_prompt ? { revisedPrompt: item.revised_prompt } : {}),
    usage: extractOpenAIImageUsage(data),
  };
}

/**
 * Generate (or edit with a reference image) an image using the user's
 * configured Image model.
 *
 * @param {Object} opts
 * @param {string} opts.provider - 'google' | 'openai'
 * @param {string} opts.model
 * @param {string} opts.apiKey
 * @param {string} opts.prompt
 * @param {string} [opts.aspectRatio]
 * @param {{ bytes: Buffer, mimeType: string, filename?: string } | null} [opts.referenceImage]
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<{ bytes: Buffer, mimeType: string, revisedPrompt?: string }>}
 */
async function generateImage(opts) {
  const { provider, model, apiKey, prompt, aspectRatio, referenceImage, signal } = opts;
  const caps = getModelCapabilities(provider, model);
  if (!caps.imageGen) {
    throw AppError.validation(`Model "${model}" does not support image generation.`)
      .withI18n('errors.server.modelNoImageGen', { model });
  }
  if (!apiKey) {
    throw AppError.validation(`No API key saved for image provider "${provider}".`)
      .withI18n('errors.server.imageProviderKeyMissing', { provider });
  }

  logger.info(
    { provider, model, aspectRatio: aspectRatio || 'default', hasReference: Boolean(referenceImage) },
    'Generating image'
  );

  if (provider === 'google') {
    if (/^imagen(?:-|$)/i.test(model)) {
      return generateWithGoogleImagen({ model, apiKey, prompt, aspectRatio, signal });
    }
    return generateWithGeminiNative({ model, apiKey, prompt, aspectRatio, referenceImage, signal });
  }

  if (provider === 'openai') {
    return generateWithOpenAI({ model, apiKey, prompt, aspectRatio, referenceImage, signal });
  }

  throw AppError.validation(`Image generation is not supported for provider "${provider}".`)
    .withI18n('errors.server.providerNoImageGen', { provider });
}

module.exports = {
  generateImage,
  extractOpenAIImageUsage,
  VALID_ASPECT_RATIOS,
  mapAspectRatioToOpenAISize,
};
